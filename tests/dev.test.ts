import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCli } from "@obov/mext"

const VERSION = "2026-07-28"
const repo = join(import.meta.dirname, "..")
const bin = join(repo, "packages/mext/src/cli/bin.ts")
const META = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
}

interface CallResult {
  content: { type: string; text: string }[]
  structuredContent?: any
  isError?: boolean
}

/** mext 자식 프로세스: stdout 줄 · stderr 텍스트 수집 */
class Child {
  readonly proc: ChildProcessWithoutNullStreams
  readonly lines: string[] = []
  stderr = ""
  readonly exited: Promise<number | null>
  private buffer = ""
  private waiters: (() => void)[] = []

  constructor(cwd: string, args: string[]) {
    this.proc = spawn(process.execPath, [...process.execArgv.filter((a) => !a.startsWith("--test")), bin, ...args], { cwd })
    this.proc.stdout.setEncoding("utf8")
    this.proc.stderr.setEncoding("utf8")
    this.proc.stdout.on("data", (chunk: string) => {
      this.buffer += chunk
      let i: number
      while ((i = this.buffer.indexOf("\n")) >= 0) {
        this.lines.push(this.buffer.slice(0, i))
        this.buffer = this.buffer.slice(i + 1)
      }
      this.notify()
    })
    this.proc.stderr.on("data", (chunk: string) => {
      this.stderr += chunk
      this.notify()
    })
    this.exited = new Promise((resolve) => this.proc.on("exit", (code) => resolve(code)))
  }

  private notify(): void {
    for (const w of this.waiters.splice(0)) w()
  }

  async until<T>(check: () => T | undefined, what: string, ms = 15_000): Promise<T> {
    const deadline = Date.now() + ms
    for (;;) {
      const value = check()
      if (value !== undefined) return value
      const left = deadline - Date.now()
      if (left <= 0) throw new Error(`timeout waiting for ${what}\nstdout:\n${this.lines.join("\n")}\nstderr:\n${this.stderr}`)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left)
        this.waiters.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
  }

  /** stderr 에 text 가 n 번째로 나타날 때까지 */
  untilCount(text: string, n: number): Promise<true> {
    return this.until(() => (this.stderr.split(text).length - 1 >= n ? true : undefined), `${n}× "${text}"`)
  }

  count(text: string): number {
    return this.stderr.split(text).length - 1
  }

  send(message: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
  }

  async kill(): Promise<void> {
    if (this.proc.exitCode === null && this.proc.signalCode === null) this.proc.kill("SIGKILL")
    await this.exited
  }
}

/* ---------------------------------------------------------------- 프로젝트 (임시 폴더) */

const tmpRoots: string[] = []
after(async () => {
  for (const dir of tmpRoots) await rm(dir, { recursive: true, force: true })
})

function command(body: string, input = "z.object({})"): string {
  return [
    'import { z } from "zod"',
    'import { defineCommand } from "@obov/mext"',
    "",
    "export default defineCommand({",
    '  description: "test",',
    `  input: ${input},`,
    "  readOnly: true,",
    `  execute: ${body},`,
    "})",
    "",
  ].join("\n")
}

/** 임시 폴더에 작은 프로젝트: commands/ping.ts · slow.ts. node_modules = 저장소 것을 symlink (@obov/mext · zod) */
async function project(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mext-dev-"))
  tmpRoots.push(dir)
  symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "dir")
  mkdirSync(join(dir, "commands"))
  writeFileSync(join(dir, "commands/ping.ts"), command('() => ({ version: "v1" })'))
  writeFileSync(
    join(dir, "commands/slow.ts"),
    command(
      'async ({ ms }) => { await new Promise((r) => setTimeout(r, ms)); return { slept: ms } }',
      "z.object({ ms: z.number().int() })",
    ),
  )
  return dir
}

async function startDev(cwd: string): Promise<{ child: Child; url: string }> {
  const child = new Child(cwd, ["dev", "--port", "0"])
  const url = await child.until(() => /listening on (\S+)/.exec(child.stderr)?.[1], "HTTP url")
  await child.untilCount("mext dev: ready", 1)
  return { child, url }
}

let rpcId = 0

/** POST /mcp tools/call. HTTP 200 이 아니면 실패 (fetch 거부 = ECONNREFUSED 등도 실패) */
async function call(url: string, cmd: string, args: Record<string, unknown> = {}): Promise<CallResult> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "execute",
      "Mcp-Param-Command": cmd,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpcId,
      method: "tools/call",
      params: { name: "execute", arguments: { command: cmd, args }, _meta: META },
    }),
  })
  const text = await res.text()
  assert.equal(res.status, 200, text)
  return (JSON.parse(text) as { result: CallResult }).result
}

/* ---------------------------------------------------------------- HTTP · 감시 */

describe("mext dev (HTTP)", () => {
  let dir: string
  let dev: { child: Child; url: string }
  before(async () => {
    dir = await project()
    dev = await startDev(dir)
  })
  after(() => dev.child.kill())

  test("잠금 = .mext/dev/lock { pid, url, startedAt }", () => {
    const lock = JSON.parse(readFileSync(join(dir, ".mext/dev/lock"), "utf8")) as Record<string, unknown>
    assert.equal(lock.pid, dev.child.proc.pid)
    assert.equal(lock.url, dev.url)
    assert.ok(!Number.isNaN(Date.parse(String(lock.startedAt))))
  })

  test("명령어 파일 추가 → 같은 URL 로 새 명령어 tools/call 성공", async () => {
    assert.deepEqual((await call(dev.url, "ping")).structuredContent, { version: "v1" })
    const unknown = await call(dev.url, "added")
    assert.equal(unknown.structuredContent.error.code, "UNKNOWN_COMMAND")

    const reloads = dev.child.count("mext dev: reloaded")
    writeFileSync(join(dir, "commands/added.ts"), command('() => ({ added: true })'))
    await dev.child.untilCount("mext dev: reloaded", reloads + 1)
    assert.deepEqual((await call(dev.url, "added")).structuredContent, { added: true })
  })

  test("파일 수정 → 새 결과. 재시작 중 요청 · 진행 중 요청 모두 성공", async () => {
    // 진행 중 요청 (이전 자식) 은 끝날 때까지 이전 자식이 처리
    const inflight = call(dev.url, "slow", { ms: 800 })
    await new Promise((r) => setTimeout(r, 100))
    const reloads = dev.child.count("mext dev: reloaded")
    const changes = dev.child.count("change detected")
    writeFileSync(join(dir, "commands/ping.ts"), command('() => ({ version: "v2" })'))
    // 재시작 시작 직후 (새 자식 준비 전) 요청 = 대기 후 성공 (연결 거부 없음)
    await dev.child.untilCount("change detected", changes + 1)
    const during = call(dev.url, "ping")
    const burst = Array.from({ length: 5 }, () => call(dev.url, "ping"))
    await dev.child.untilCount("mext dev: reloaded", reloads + 1)
    assert.deepEqual((await during).structuredContent, { version: "v2" })
    for (const r of await Promise.all(burst)) assert.deepEqual(r.structuredContent, { version: "v2" })
    assert.deepEqual((await inflight).structuredContent, { slept: 800 })
    assert.deepEqual((await call(dev.url, "ping")).structuredContent, { version: "v2" })
  })

  test("로드 오류 = 감독 프로세스 유지 · 이전 버전 계속 처리 · 다음 변경에 복구", async () => {
    const failures = dev.child.count("reload failed")
    writeFileSync(join(dir, "commands/ping.ts"), "export default {{{ syntax error\n")
    await dev.child.untilCount("reload failed", failures + 1)
    assert.deepEqual((await call(dev.url, "ping")).structuredContent, { version: "v2" })

    const reloads = dev.child.count("mext dev: reloaded")
    writeFileSync(join(dir, "commands/ping.ts"), command('() => ({ version: "v3" })'))
    await dev.child.untilCount("mext dev: reloaded", reloads + 1)
    assert.deepEqual((await call(dev.url, "ping")).structuredContent, { version: "v3" })
  })

  test("폴더 정책 (_policy.ts) 추가 · 오류 · 수정 → 다시 로드 (spec §4 폴더 정책)", async () => {
    mkdirSync(join(dir, "commands/guarded"), { recursive: true })
    let reloads = dev.child.count("mext dev: reloaded")
    writeFileSync(join(dir, "commands/guarded/item.ts"), command("() => ({ item: true })"))
    await dev.child.untilCount("mext dev: reloaded", reloads + 1)
    assert.deepEqual((await call(dev.url, "guarded.item")).structuredContent, { item: true })

    // mcp 표면에서 숨긴다 = 없는 명령어
    reloads = dev.child.count("mext dev: reloaded")
    writeFileSync(join(dir, "commands/guarded/_policy.ts"), 'import { definePolicy } from "@obov/mext"\nexport default definePolicy({ expose: { mcp: false } })\n')
    await dev.child.untilCount("mext dev: reloaded", reloads + 1)
    assert.equal((await call(dev.url, "guarded.item")).structuredContent.error.code, "UNKNOWN_COMMAND")

    // definePolicy 아님 = 로드 오류 (이전 버전 유지)
    const failures = dev.child.count("reload failed")
    writeFileSync(join(dir, "commands/guarded/_policy.ts"), "export default { expose: { mcp: true } }\n")
    await dev.child.untilCount("reload failed", failures + 1)
    assert.ok(dev.child.stderr.includes("INVALID_POLICY"), dev.child.stderr)
    assert.equal((await call(dev.url, "guarded.item")).structuredContent.error.code, "UNKNOWN_COMMAND")

    reloads = dev.child.count("mext dev: reloaded")
    writeFileSync(join(dir, "commands/guarded/_policy.ts"), 'import { definePolicy } from "@obov/mext"\nexport default definePolicy({})\n')
    await dev.child.untilCount("mext dev: reloaded", reloads + 1)
    assert.deepEqual((await call(dev.url, "guarded.item")).structuredContent, { item: true })
  })

  test("mext.config.ts 변경 → 재시작 (app 반영)", async () => {
    writeFileSync(join(dir, "commands/app.ts"), command("(_input, ctx) => ctx.app"))
    const reloads = dev.child.count("mext dev: reloaded")
    writeFileSync(
      join(dir, "mext.config.ts"),
      'import { defineConfig } from "@obov/mext"\nexport default defineConfig({ app: () => ({ from: "config" }) })\n',
    )
    await dev.child.untilCount("mext dev: reloaded", reloads + 1)
    // commands/app.ts · mext.config.ts 가 debounce 하나로 합쳐지지 않았을 수 있다
    await dev.child.until(() => (dev.child.stderr.includes("mext.config.ts") ? true : undefined), "config change")
    let result = await call(dev.url, "app")
    for (let i = 0; i < 50 && result.structuredContent?.from !== "config"; i++) {
      await new Promise((r) => setTimeout(r, 100))
      result = await call(dev.url, "app")
    }
    assert.deepEqual(result.structuredContent, { from: "config" })
  })

  test("두 번째 mext dev = 오류 + 실행 중인 URL · PID", async () => {
    const second = new Child(dir, ["dev", "--port", "0"])
    assert.equal(await second.exited, 1)
    assert.ok(second.stderr.includes(`already running at ${dev.url} (PID ${dev.child.proc.pid})`), second.stderr)
    // 첫 번째는 계속 동작
    assert.deepEqual((await call(dev.url, "ping")).structuredContent, { version: "v3" })
  })
})

describe("mext dev 잠금 · 종료", () => {
  test("오래된 잠금 (죽은 pid) 은 교체, SIGINT 종료 시 잠금 삭제", async () => {
    const dir = await project()
    const dead = spawn(process.execPath, ["-e", ""])
    await new Promise((r) => dead.on("exit", r))
    mkdirSync(join(dir, ".mext/dev"), { recursive: true })
    writeFileSync(join(dir, ".mext/dev/lock"), JSON.stringify({ pid: dead.pid, url: "http://127.0.0.1:1/mcp", startedAt: "" }))

    const dev = await startDev(dir)
    try {
      const lock = JSON.parse(readFileSync(join(dir, ".mext/dev/lock"), "utf8")) as { pid: number; url: string }
      assert.equal(lock.pid, dev.child.proc.pid)
      assert.equal(lock.url, dev.url)
      dev.child.proc.kill("SIGINT")
      assert.equal(await dev.child.exited, 0)
      assert.equal(existsSync(join(dir, ".mext/dev/lock")), false)
      await assert.rejects(fetch(dev.url, { method: "POST" }))
    } finally {
      await dev.child.kill()
    }
  })

  test("첫 로드 실패 = 감독 프로세스 유지 · 503 구조화 오류 · 수정 후 복구", async () => {
    const dir = await project()
    writeFileSync(join(dir, "commands/ping.ts"), "export default {{{ syntax error\n")
    const child = new Child(dir, ["dev", "--port", "0"])
    try {
      const url = await child.until(() => /listening on (\S+)/.exec(child.stderr)?.[1], "HTTP url")
      await child.untilCount("load failed", 1)
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: { _meta: META } }),
      })
      assert.equal(res.status, 503)
      const body = (await res.json()) as { id: number; error: { message: string; data: { loadError: string } } }
      assert.equal(body.id, 9)
      assert.match(body.error.data.loadError, /LOAD_FAILED ping\.ts/)

      writeFileSync(join(dir, "commands/ping.ts"), command('() => ({ version: "fixed" })'))
      await child.untilCount("mext dev: ready", 1)
      assert.deepEqual((await call(url, "ping")).structuredContent, { version: "fixed" })
    } finally {
      await child.kill()
    }
  })
})

/* ---------------------------------------------------------------- stdio */

describe("mext dev --stdio", () => {
  test("tools/call · 잠금 없음", async () => {
    const dir = await project()
    const child = new Child(dir, ["dev", "--stdio"])
    try {
      child.send({ id: 1, method: "tools/call", params: { name: "execute", arguments: { command: "ping" }, _meta: META } })
      const line = await child.until(() => child.lines.find((l) => (JSON.parse(l) as { id?: number }).id === 1), "response")
      const message = JSON.parse(line) as { result: CallResult }
      assert.deepEqual(message.result.structuredContent, { version: "v1" })
      assert.equal(existsSync(join(dir, ".mext/dev/lock")), false)
      child.proc.stdin.end()
      assert.equal(await child.exited, 0)
    } finally {
      await child.kill()
    }
  })
})

/* ---------------------------------------------------------------- CLI */

function capture(cwd: string) {
  const out = { stdout: "", stderr: "" }
  const io = {
    stdout: { write: (s: string) => (out.stdout += s) },
    stderr: { write: (s: string) => (out.stderr += s) },
    cwd,
    isTTY: false,
    env: {},
  }
  return { out, io }
}

describe("mext dev CLI", () => {
  test("help · 사용법 오류", async () => {
    const root = capture(repo)
    assert.equal(await runCli(["help"], root.io), 0)
    assert.match(root.out.stdout, /^ {2}dev {2,}/m)

    const help = capture(repo)
    assert.equal(await runCli(["dev", "--help"], help.io), 0)
    assert.match(help.out.stdout, /mext dev --stdio/)
    assert.match(help.out.stdout, /\.mext\/dev\/lock/)

    for (const argv of [["dev", "--stdio", "--port", "1"], ["dev", "--bogus"], ["dev", "--port", "x"], ["dev", "extra"]]) {
      const bad = capture(repo)
      assert.equal(await runCli(argv, bad.io), 2, argv.join(" "))
      assert.match(bad.out.stderr, /^error: /)
    }
  })

  test("mext mcp · mext mcp --stdio (서버) 제거 = mext dev 안내", async () => {
    for (const [argv, hint] of [
      [["mcp"], /Use "mext dev"/],
      [["mcp", "--port", "0"], /Use "mext dev"/],
      [["mcp", "--stdio"], /Use "mext dev --stdio"/],
    ] as const) {
      const r = capture(repo)
      assert.equal(await runCli(argv, r.io), 2, argv.join(" "))
      assert.match(r.out.stderr, hint)
    }
  })
})
