import { after, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import {
  buildProject,
  createRegistry,
  defineCommand,
  startMcpHttpServer,
  type AuditConfig,
  type AuditEvent,
  type McpHttpServer,
  type Principal,
  type ToolExposure,
} from "@obov/mext"
import { createClient } from "@obov/mext/client"
import { DEV_AUDIT_PATH } from "../packages/mext/src/cli/dev-audit.ts"
import { tapAudit } from "../packages/mext/src/cli/dev-tap.ts"

// mext dev 의 감사 tap (spec §10 감사 tap): 자식의 tap (프로젝트 동작 불변) · 감독 프로세스의 endpoint · 잠금 파일의 토큰 · 격리

const repo = join(import.meta.dirname, "..")
const bin = join(repo, "packages/mext/src/cli/bin.ts")

/* ---------------------------------------------------------------- 1. tap: 프로젝트가 관찰하는 동작은 그대로 */

function registry() {
  return createRegistry({
    commands: Object.entries({
      "notes.get": defineCommand({
        description: "Get a note",
        input: z.object({ id: z.string() }),
        readOnly: true,
        audit: {
          target: (input) => {
            if (input.id === "boom") throw new Error("get target failed")
            return { type: "note", id: input.id }
          },
          summary: (input) => `Read ${input.id}`,
        },
        execute: ({ id }) => ({ id, text: "hello" }),
      }),
      "notes.set": defineCommand({
        description: "Write a note",
        input: z.object({ id: z.string(), text: z.string(), pin: z.string().optional() }),
        audit: {
          target: (input) => {
            if (input.id === "boom") throw new Error("set target failed")
            return { type: "note", id: input.id }
          },
          input: (input) => ({ ...input, ...(input.pin !== undefined ? { pin: "[masked]" } : {}) }),
        },
        execute: ({ id }) => {
          if (id === "fail") throw new Error("disk full")
          return { id, saved: true }
        },
      }),
      "notes.purge": defineCommand({
        description: "Hidden from the mcp surface",
        input: z.object({}),
        expose: { mcp: false },
        execute: () => ({ purged: true }),
      }),
    }).map(([id, command]) => ({ id, command })),
  })
}

const PRINCIPAL: Principal = { id: "u1", kind: "token", scopes: ["*"], claims: { email: "u1@example.com" } }

interface Observed {
  responses: unknown[]
  /** 프로젝트 sink 가 받은 이벤트 (at · durationMs 제외) */
  sink: unknown[]
  onerror: string[]
  /** 기본 onerror 의 stderr 줄 수 ("mext: audit threw") */
  stderr: number
  tap: AuditEvent[]
}

const stable = (event: AuditEvent): Record<string, unknown> => {
  const { at: _at, durationMs: _durationMs, ...rest } = event
  return rest
}

/** 같은 호출 순서를 서버에 보낸다. tap = 감사 설정을 tap 으로 감쌀지 */
async function observe(tools: ToolExposure, project: ((o: Observed) => AuditConfig) | undefined, tap: false | ((event: AuditEvent, o: Observed) => void)): Promise<Observed> {
  const o: Observed = { responses: [], sink: [], onerror: [], stderr: 0, tap: [] }
  const config = project?.(o)
  const tapped = tap ? tapAudit(registry(), config, (event) => tap(event, o)) : { registry: registry(), audit: config }
  const write = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (typeof chunk === "string" && chunk.startsWith("mext: audit threw")) {
      o.stderr++
      return true
    }
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest)
  }) as typeof process.stderr.write
  let server: McpHttpServer | undefined
  try {
    server = await startMcpHttpServer({
      registry: tapped.registry,
      tools,
      auth: () => PRINCIPAL,
      ...(tapped.audit ? { audit: tapped.audit } : {}),
      server: { port: 0 },
    })
    const client = createClient({ url: server.url, tools })
    const calls: [string, Record<string, unknown>][] = [
      ["notes.get", { id: "a" }],
      ["notes.get", { id: "boom" }],
      ["notes.set", { id: "a", text: "x", pin: "1234" }],
      ["notes.set", { id: "boom", text: "x" }],
      ["notes.set", { id: "fail", text: "x" }],
      ["notes.set", { id: 1 }],
      ["notes.purge", {}],
    ]
    for (const [id, input] of calls) {
      const r = await client.safeCall(id, input)
      o.responses.push(r.ok ? r.value : r.error.body)
    }
    // 숨긴 명령어의 기록은 응답 뒤 (기다리지 않는다)
    await new Promise((resolve) => setTimeout(resolve, 30))
  } finally {
    process.stderr.write = write
    await server?.close()
  }
  return o
}

const PROJECT_CONFIGS: Record<string, ((o: Observed) => AuditConfig) | undefined> = {
  "audit 설정 없음": undefined,
  "기본 (sink 만)": (o) => ({ sink: (e) => void o.sink.push(stable(e)) }),
  includeReadOnly: (o) => ({ sink: (e) => void o.sink.push(stable(e)), includeReadOnly: true, onerror: (e) => void o.onerror.push(String((e as Error).message)) }),
  includeHidden: (o) => ({ sink: (e) => void o.sink.push(stable(e)), includeHidden: true, onerror: (e) => void o.onerror.push(String((e as Error).message)) }),
  "input: false": (o) => ({ sink: (e) => void o.sink.push(stable(e)), input: false }),
  "sink 가 던진다": (o) => ({
    sink: async (e) => {
      o.sink.push(stable(e))
      await new Promise((resolve) => setTimeout(resolve, 5))
      throw new Error("sink failed")
    },
    onerror: (e) => void o.onerror.push(String((e as Error).message)),
  }),
}

for (const tools of ["execute", "command"] as const satisfies readonly ToolExposure[]) {
  describe(`감사 tap (자식): tools ${tools}`, () => {
    for (const [name, project] of Object.entries(PROJECT_CONFIGS)) {
      test(`프로젝트 ${name}: 응답 · 프로젝트 sink 인자 · onerror 호출이 tap 이 없을 때와 같다. tap 은 모든 호출을 받는다`, async () => {
        const without = await observe(tools, project, false)
        const withTap = await observe(tools, project, (event, o) => void o.tap.push(event))
        assert.deepEqual(withTap.responses, without.responses)
        assert.deepEqual(withTap.sink, without.sink)
        assert.deepEqual(withTap.onerror, without.onerror)
        assert.equal(withTap.stderr, without.stderr)

        // tap = readOnly · 숨긴 명령어 호출 시도까지. 입력 검증 실패 (notes.set { id: 1 }) 는 기록 없음 (§11.1)
        // tools: "command" 의 숨긴 명령어 = HTTP 어댑터가 기록 (응답 뒤)
        assert.deepEqual(
          withTap.tap.map((e) => `${e.command} ${e.outcome} ${e.error?.code ?? ""}`.trim()).sort((a, b) => a.localeCompare(b)),
          ["notes.get success", "notes.get success", "notes.purge hidden", "notes.set error EXECUTION_ERROR", "notes.set success", "notes.set success"],
        )
        // 입력: 프로젝트 설정 그대로 (input: false = 없음). 명령어 가림 함수는 항상 적용. 토큰 · scopes · claims 는 없다
        const set = withTap.tap.find((e) => e.command === "notes.set" && e.outcome === "success")!
        assert.deepEqual(set.input, name === "input: false" ? undefined : { id: "a", text: "x", pin: "[masked]" })
        assert.deepEqual(set.principal, { id: "u1", kind: "token" })
        assert.ok(!JSON.stringify(withTap.tap).includes("u1@example.com"))
        assert.ok(!JSON.stringify(withTap.tap).includes("1234"))
        // audit 함수가 던진 호출 = 그 필드 없이 기록
        const boom = withTap.tap.find((e) => e.command === "notes.get" && (e.input as { id?: string } | undefined)?.id === "boom")
        if (name !== "input: false") assert.deepEqual([boom?.target, boom?.summary], [undefined, "Read boom"])
      })
    }

    test("tap 전달이 던지거나 끝나지 않아도 응답 · 프로젝트 sink 는 그대로", async () => {
      const project = PROJECT_CONFIGS.includeReadOnly!
      const without = await observe(tools, project, false)
      const throwing = await observe(tools, project, () => {
        throw new Error("ipc closed")
      })
      const hanging = await observe(tools, project, (() => new Promise(() => {})) as never)
      for (const o of [throwing, hanging]) {
        assert.deepEqual(o.responses, without.responses)
        assert.deepEqual(o.sink, without.sink)
        assert.deepEqual(o.onerror, without.onerror)
      }
    })
  })
}

test("tap: 프로젝트 sink 가 이벤트를 바꿔도 tap 은 바꾸기 전 값. 직렬화할 수 없는 입력 = 입력 없이", async () => {
  const seen: AuditEvent[] = []
  const { audit } = tapAudit(registry(), { sink: (e) => void (e.command = "changed") }, (e) => void seen.push(e))
  const event: AuditEvent = {
    command: "notes.set",
    readOnly: false,
    at: "2026-01-01T00:00:00.000Z",
    durationMs: 1,
    surface: "mcp",
    transport: "http",
    principal: { id: "u1", kind: "token" },
    outcome: "success",
  }
  await audit.sink(event)
  const circular: Record<string, unknown> = {}
  circular.self = circular
  await audit.sink({ ...event, command: "notes.set", input: circular })
  assert.deepEqual(seen.map((e) => [e.command, "input" in e]), [["notes.set", false], ["notes.set", false]])
})

/* ---------------------------------------------------------------- 2. 실제 mext dev: endpoint · 잠금 */

class Dev {
  readonly proc: ChildProcessWithoutNullStreams
  stderr = ""
  stdout = ""
  readonly exited: Promise<number | null>
  constructor(cwd: string, args: string[]) {
    this.proc = spawn(process.execPath, [...process.execArgv.filter((a) => !a.startsWith("--test")), bin, ...args], { cwd })
    this.proc.stdout.setEncoding("utf8").on("data", (chunk: string) => (this.stdout += chunk))
    this.proc.stderr.setEncoding("utf8").on("data", (chunk: string) => (this.stderr += chunk))
    this.exited = new Promise((resolve) => this.proc.on("exit", (code) => resolve(code)))
  }
  async until<T>(check: () => T | undefined | null | false, what: string, ms = 15_000): Promise<T> {
    const deadline = Date.now() + ms
    for (;;) {
      const value = check()
      if (value) return value
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}\nstderr:\n${this.stderr}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  async kill(): Promise<void> {
    if (this.proc.exitCode === null && this.proc.signalCode === null) this.proc.kill("SIGKILL")
    await this.exited
  }
}

const tmpRoots: string[] = []
after(async () => {
  for (const dir of tmpRoots) await rm(dir, { recursive: true, force: true })
})

const command = (options: string, body: string): string =>
  ['import { z } from "zod"', 'import { defineCommand } from "@obov/mext"', "", `export default defineCommand({ description: "test", ${options}, execute: ${body} })`, ""].join("\n")

/** audit 설정이 없는 작은 프로젝트 */
async function project(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mext-dev-audit-"))
  tmpRoots.push(dir)
  symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "dir")
  writeFileSync(
    join(dir, "mext.config.ts"),
    'import { defineConfig } from "@obov/mext"\n\nexport default defineConfig({ auth: () => ({ id: "dev", kind: "token", scopes: ["*"], claims: { email: "dev@example.com" } }) })\n',
  )
  mkdirSync(join(dir, "commands"))
  writeFileSync(join(dir, "commands/ping.ts"), command("input: z.object({}), readOnly: true", '() => ({ pong: "v1" })'))
  writeFileSync(join(dir, "commands/save.ts"), command("input: z.object({ id: z.string() })", "({ id }) => ({ id, saved: true })"))
  // routes/ 는 `_` 접두 폴더를 건너뛴다: 이 파일은 route 가 되지 않는다 (endpoint 와 충돌 없음)
  mkdirSync(join(dir, "routes/__mext/dev"), { recursive: true })
  writeFileSync(join(dir, "routes/__mext/dev/audit.ts"), 'export const GET = () => new Response("project route")\n')
  return dir
}

/** endpoint 에서 줄을 n 개 읽고 연결을 닫는다 */
async function readLines(url: string, token: string, n: number): Promise<{ seq: number; event: AuditEvent }[]> {
  const controller = new AbortController()
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("content-type"), "application/x-ndjson")
  const lines: { seq: number; event: AuditEvent }[] = []
  let buffer = ""
  const decoder = new TextDecoder()
  const timer = setTimeout(() => controller.abort(), 10_000)
  try {
    for await (const chunk of response.body!) {
      buffer += decoder.decode(chunk as Uint8Array, { stream: true })
      let i: number
      while ((i = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, i)
        buffer = buffer.slice(i + 1)
        if (line !== "") lines.push(JSON.parse(line) as { seq: number; event: AuditEvent })
      }
      if (lines.length >= n) break
    }
  } catch (error) {
    if (lines.length < n) throw new Error(`endpoint gave ${lines.length} of ${n} lines (${String(error)})`)
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
  return lines
}

describe("감사 tap (mext dev): endpoint · 잠금 파일", () => {
  test("호출 → endpoint 스트림. 토큰 · Origin · 메서드 검사. 재시작 뒤에도 유지. 잠금 = 0600 · 종료 시 삭제 · 토큰 미출력", async () => {
    const dir = await project()
    const dev = new Dev(dir, ["dev", "--port", "0"])
    try {
      const url = await dev.until(() => /listening on (\S+)/.exec(dev.stderr)?.[1], "HTTP url")
      await dev.until(() => dev.stderr.includes("mext dev: ready"), "ready")
      const lockPath = join(dir, ".mext/dev/lock")
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number; url: string; startedAt: string; auditToken: string }
      assert.equal(statSync(lockPath).mode & 0o777, 0o600)
      assert.deepEqual([lock.pid, lock.url], [dev.proc.pid, url])
      assert.match(lock.auditToken, /^[A-Za-z0-9_-]{32}$/)
      const endpoint = new URL(DEV_AUDIT_PATH, url).href

      // 접근 검사: 토큰 없음 · 다름 = 403, 다른 출처 = 403, GET 외 = 405. routes/__mext/dev/audit.ts 는 route 가 아니다
      const status = async (init: RequestInit): Promise<[number, string]> => {
        const r = await fetch(endpoint, init)
        return [r.status, await r.text()]
      }
      assert.deepEqual(await status({}), [403, '{"error":"Forbidden."}\n'])
      assert.equal((await status({ headers: { Authorization: "Bearer wrong" } }))[0], 403)
      assert.equal((await status({ headers: { Authorization: `Bearer ${lock.auditToken}`, Origin: "https://evil.example" } }))[0], 403)
      assert.equal((await status({ method: "POST", headers: { Authorization: `Bearer ${lock.auditToken}` } }))[0], 405)

      // audit 설정이 없는 프로젝트의 호출 (readOnly 포함) 이 스트림에 나온다
      const client = createClient({ url, clientInfo: { name: "tap-test", version: "1" } })
      assert.deepEqual(await client.call("ping"), { pong: "v1" })
      assert.deepEqual(await client.call("save", { id: "n1" }), { id: "n1", saved: true })
      const first = await readLines(endpoint, lock.auditToken, 2)
      assert.deepEqual(
        first.map((l) => [l.seq, l.event.command, l.event.readOnly, l.event.outcome, l.event.input, l.event.client?.name, l.event.transport]),
        [
          [1, "ping", true, "success", {}, "tap-test", "http"],
          [2, "save", false, "success", { id: "n1" }, "tap-test", "http"],
        ],
      )
      assert.deepEqual(first[0]!.event.principal, { id: "dev", kind: "token" })
      assert.ok(!JSON.stringify(first).includes("dev@example.com"))
      // loopback Origin (inspector 웹 UI 가 아니라 inspector 프로세스가 읽지만, 브라우저 도구도 허용 범위)
      assert.equal((await fetch(endpoint, { headers: { Authorization: `Bearer ${lock.auditToken}`, Origin: "http://localhost:4747" }, signal: AbortSignal.timeout(200) }).then((r) => r.status)), 200)

      // 자식 교체 (파일 변경) 뒤에도 앞 이벤트가 남고 seq 가 이어진다. ?after = 그 뒤부터
      writeFileSync(join(dir, "commands/ping.ts"), command("input: z.object({}), readOnly: true", '() => ({ pong: "v2" })'))
      await dev.until(() => dev.stderr.includes("mext dev: reloaded"), "reload")
      assert.deepEqual(await client.call("ping"), { pong: "v2" })
      assert.deepEqual((await readLines(endpoint, lock.auditToken, 3)).map((l) => [l.seq, l.event.command]), [[1, "ping"], [2, "save"], [3, "ping"]])
      assert.deepEqual((await readLines(`${endpoint}?after=2`, lock.auditToken, 1)).map((l) => l.seq), [3])

      // 두 번째 mext dev = 기존 안내 그대로 (토큰 없음)
      const second = new Dev(dir, ["dev", "--port", "0"])
      assert.equal(await second.exited, 1)
      assert.ok(second.stderr.includes(`already running at ${url} (PID ${dev.proc.pid})`), second.stderr)
      assert.ok(!second.stderr.includes(lock.auditToken))

      dev.proc.kill("SIGINT")
      assert.equal(await dev.exited, 0)
      assert.equal(existsSync(lockPath), false)
      assert.ok(!(dev.stderr + dev.stdout).includes(lock.auditToken), "token printed")
    } finally {
      await dev.kill()
    }
  })
})

/* ---------------------------------------------------------------- 3. 격리: dev 밖에는 tap 이 없다 */

describe("감사 tap: mext dev 밖에는 없다", () => {
  test("운영 처리기 (mext start · handler.js 와 같은 처리기) 의 GET /__mext/dev/audit = 404", async () => {
    const events: AuditEvent[] = []
    const server = await startMcpHttpServer({ registry: registry(), audit: { sink: (e) => void events.push(e) }, server: { port: 0 } })
    try {
      const response = await fetch(new URL(DEV_AUDIT_PATH, server.url), { headers: { Authorization: "Bearer anything" } })
      assert.equal(response.status, 404)
      await response.body?.cancel()
    } finally {
      await server.close()
    }
  })

  test("mext build 산출물 (.mext/**: server.js · handler.js · 로컬 bin · 고객 CLI) 에 tap 코드 · endpoint 경로가 없다", async () => {
    const out = await mkdtemp(join(tmpdir(), "mext-dev-audit-build-"))
    tmpRoots.push(out)
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
    for (const [name, cwd] of [
      ["03", join(repo, "examples/03-auth-confirm")],
      ["05", join(repo, "examples/05-local-bin")],
      ["07", join(repo, "examples/07-stateful")],
    ] as const) {
      const outDir = join(out, name, ".mext")
      await buildProject({ cwd, outDir })
      const files = walk(outDir).filter((f) => /\.(js|json)$/.test(f))
      assert.ok(files.length > 3, name)
      for (const file of files) {
        const text = readFileSync(file, "utf8")
        assert.ok(!text.includes("__mext/dev") && !text.includes("auditToken") && !text.includes("tapAudit"), file)
      }
    }
  })

  test("소스: dev-tap 을 import 하는 파일은 cli/dev-server.ts 뿐 (mext dev 의 서버 자식)", () => {
    const src = join(repo, "packages/mext/src")
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
    const importers = walk(src)
      .filter((f) => f.endsWith(".ts") && /from "[^"]*dev-tap\.ts"/.test(readFileSync(f, "utf8")))
      .map((f) => f.slice(src.length + 1))
    assert.deepEqual(importers, ["cli/dev-server.ts"])
    // dev-server.ts 는 fork 로만 실행된다 (다른 모듈이 값으로 import 하지 않는다)
    const valueImporters = walk(src)
      .filter((f) => f.endsWith(".ts") && /^import (?!type )[^\n]*from "[^"]*dev-server\.ts"/m.test(readFileSync(f, "utf8")))
      .map((f) => f.slice(src.length + 1))
    assert.deepEqual(valueImporters, [])
  })
})
