import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { pathToFileURL } from "node:url"
import {
  buildProject,
  HANDLER_JS,
  loadConfig,
  loadRegistry,
  mextVersion,
  runCli,
  startMcpHttpServer,
  type BuildManifest,
  type McpHttpServer,
} from "@obov/mext"
import { createFetchHandler, registryFromManifest, type FetchHandler } from "@obov/mext/start"
import { issueToken } from "../examples/03-auth-confirm/auth/token.ts"

// mext start · handler.js · manifest 기반 lazy 로드: build 후 start (HTTP · stdio) = dev 결과 · 호출한 명령어 모듈만 import ·
// handler.js fetch = node 서버 · 시작 오류 (.mext 없음 · 버전 불일치)

const VERSION = "2026-07-28"
const root = join(import.meta.dirname, "..")
const bin = join(root, "packages/mext/src/cli/bin.ts")
const example = (name: string): string => join(root, "examples", name)
const FIXTURE = join(import.meta.dirname, "fixtures/start")

let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-start-"))
  // 산출물의 패키지 import (@obov/mext · zod) 가 저장소 node_modules 로 해석되게
  symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
})
after(() => rmSync(tmp, { recursive: true, force: true }))

/* ---------------------------------------------------------------- MCP 요청 */

interface Call {
  command: string
  args?: Record<string, unknown>
  token?: string
  progressToken?: string
}

interface RequestOptions {
  headers?: Record<string, string | undefined>
  id?: number
}

/** 2026-07-28 요청 (Web Request): _meta envelope + MCP-Protocol-Version · Mcp-Method · Mcp-Name · Mcp-Param-Command */
function mcpRequest(url: string, method: string, params: Record<string, unknown> = {}, options: RequestOptions = {}): Request {
  const headers: Record<string, string | undefined> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": VERSION,
    "Mcp-Method": method,
  }
  if (method === "tools/call") {
    headers["Mcp-Name"] = String(params.name)
    const command = (params.arguments as { command?: unknown } | undefined)?.command
    if (typeof command === "string") headers["Mcp-Param-Command"] = command
  }
  Object.assign(headers, options.headers)
  return new Request(url, {
    method: "POST",
    headers: Object.fromEntries(Object.entries(headers).filter((e): e is [string, string] => e[1] !== undefined)),
    body: JSON.stringify({ jsonrpc: "2.0", id: options.id ?? 1, method, params: { ...params, _meta: envelope(params) } }),
  })
}

function envelope(params: Record<string, unknown>): Record<string, unknown> {
  return {
    "io.modelcontextprotocol/protocolVersion": VERSION,
    "io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
    ...(params._meta as Record<string, unknown> | undefined),
  }
}

function callParams(call: Call): Record<string, unknown> {
  return {
    name: "execute",
    arguments: { command: call.command, ...(call.args ? { args: call.args } : {}) },
    ...(call.progressToken !== undefined ? { _meta: { progressToken: call.progressToken } } : {}),
  }
}

function callRequest(url: string, call: Call, id = 1): Request {
  return mcpRequest(url, "tools/call", callParams(call), {
    id,
    ...(call.token !== undefined ? { headers: { Authorization: `Bearer ${call.token}` } } : {}),
  })
}

/** 응답 → JSON-RPC 메시지 (SSE = data 줄 전부, JSON = 하나) */
async function messages(res: Response): Promise<any[]> {
  const text = await res.text()
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) return [JSON.parse(text)]
  return text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => JSON.parse(l.slice(5)))
}

type Target = string | FetchHandler
const send = (target: Target, request: Request): Promise<Response> =>
  typeof target === "string" ? fetch(request) : target.fetch(request)

/** status · content-type · JSON-RPC 메시지 (SSE 의 progress 알림 포함) */
async function exchange(target: Target, request: Request) {
  const res = await send(target, request)
  return {
    status: res.status,
    sse: (res.headers.get("content-type") ?? "").includes("text/event-stream"),
    wwwAuthenticate: res.headers.get("www-authenticate"),
    messages: await messages(res),
  }
}

/* ---------------------------------------------------------------- 자식 프로세스 */

class Child {
  readonly proc: ChildProcessWithoutNullStreams
  readonly lines: string[] = []
  stderr = ""
  readonly exited: Promise<number | null>
  private buffer = ""

  constructor(cwd: string, args: string[], env: Record<string, string> = {}) {
    this.proc = spawn(process.execPath, [bin, ...args], { cwd, env: { ...process.env, ...env } })
    this.proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      this.buffer += chunk
      let i: number
      while ((i = this.buffer.indexOf("\n")) >= 0) {
        this.lines.push(this.buffer.slice(0, i))
        this.buffer = this.buffer.slice(i + 1)
      }
    })
    this.proc.stderr.setEncoding("utf8").on("data", (chunk: string) => (this.stderr += chunk))
    this.exited = new Promise((resolve) => this.proc.on("exit", (code) => resolve(code)))
  }

  async until<T>(check: () => T | undefined, what: string, ms = 15_000): Promise<T> {
    const deadline = Date.now() + ms
    for (;;) {
      const value = check()
      if (value !== undefined) return value
      if (this.proc.exitCode !== null || Date.now() > deadline) {
        throw new Error(`${this.proc.exitCode !== null ? "exited" : "timeout"} waiting for ${what}\nstdout:\n${this.lines.join("\n")}\nstderr:\n${this.stderr}`)
      }
      await new Promise((r) => setTimeout(r, 10))
    }
  }

  /** HTTP: stderr 의 listening URL */
  url(): Promise<string> {
    return this.until(() => /listening on (http:\/\/\S+)/.exec(this.stderr)?.[1], "listening URL")
  }

  /** stdio: 요청 하나 → 같은 id 의 응답 (알림 포함 그 사이 줄은 notifications 로) */
  async request(method: string, params: Record<string, unknown>, id: number): Promise<{ response: any; notifications: any[] }> {
    const from = this.lines.length
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: envelope(params) } })}\n`)
    const response = await this.until(
      () => this.lines.slice(from).map((l) => JSON.parse(l)).find((m) => m.id === id),
      `response ${id}`,
    )
    const notifications = this.lines.slice(from).map((l) => JSON.parse(l)).filter((m) => m.id === undefined)
    return { response, notifications }
  }

  async stop(): Promise<number | null> {
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      this.proc.stdin.end()
      this.proc.kill("SIGTERM")
      const timer = setTimeout(() => this.proc.kill("SIGKILL"), 3000)
      await this.exited
      clearTimeout(timer)
    }
    return this.exited
  }
}

/** mext dev 의 서버 자식 (cli/dev-server.ts) 과 같은 구성: 소스 config · loadRegistry (런타임 스캔) */
async function devHttpServer(cwd: string): Promise<McpHttpServer> {
  const config = await loadConfig(cwd)
  return startMcpHttpServer({
    registry: await loadRegistry(join(cwd, config.commandsDir ?? "commands")),
    ...(config.app ? { app: config.app } : {}),
    ...(config.auth ? { auth: config.auth } : {}),
    ...(config.tools ? { tools: config.tools } : {}),
    ...(config.oauth ? { oauth: config.oauth } : {}),
    // mext dev 와 같은 serverInfo.version (specs/mext.md §10 버전 = package.json version)
    version: (JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { version: string }).version,
    server: { port: 0, ...(config.server?.allowedOrigins ? { allowedOrigins: config.server.allowedOrigins } : {}) },
  })
}

/* ---------------------------------------------------------------- examples 01 ~ 04 */

const token03 = (): string => issueToken({ sub: "demo-user", scope: "notes:read notes:write" })

const CASES: Record<string, () => Call[]> = {
  "01-minimal": () => [
    { command: "greet", args: { name: "Ada", excited: true } },
    { command: "help" },
    { command: "help", args: { target: "greet" } },
    { command: "gret" },
    { command: "greet", args: {} },
  ],
  "02-namespaces": () => [
    { command: "users.get", args: { id: "usr_2" } },
    { command: "users.show", args: { id: "usr_1" } },
    { command: "users", args: {} },
    { command: "orders.list", args: { status: "open" } },
    { command: "help", args: { target: "users" } },
    { command: "users.get", args: { id: "usr_404" } },
  ],
  "03-auth-confirm": () => [
    { command: "whoami" },
    { command: "whoami", token: token03() },
    { command: "notes.list" },
    { command: "notes.list", token: token03() },
    { command: "notes.delete", args: { id: "n1" }, token: token03() },
  ],
  "04-long-running": () => [
    { command: "report", args: { steps: 2, delayMs: 10 } },
    { command: "report", args: { steps: 3, delayMs: 5 }, progressToken: "p1" },
  ],
}

describe("examples 01 ~ 04: mext build → mext start (HTTP · stdio) = mext dev 결과", () => {
  for (const [name, cases] of Object.entries(CASES)) {
    const project = joinLazy(() => tmp, name)
    test(`${name}: HTTP tools/list · tools/call = dev`, async () => {
      await buildProject({ cwd: example(name), outDir: join(project(), ".mext") })
      const start = new Child(project(), ["start", "--port", "0"])
      const dev = await devHttpServer(example(name))
      try {
        const url = await start.url()
        assert.match(start.stderr, /buildId [0-9a-f]{16}/)
        assert.deepEqual(await exchange(url, mcpRequest(url, "tools/list")), await exchange(dev.url, mcpRequest(dev.url, "tools/list")))
        let id = 1
        for (const call of cases()) {
          id++
          const got = await exchange(url, callRequest(url, call, id))
          const want = await exchange(dev.url, callRequest(dev.url, call, id))
          assert.deepEqual(got, want, JSON.stringify(call))
          assert.equal(got.status, 200)
          if (call.progressToken !== undefined) {
            assert.ok(got.sse)
            assert.ok(got.messages.some((m) => m.method === "notifications/progress"))
          }
        }
      } finally {
        await Promise.all([start.stop(), dev.close()])
      }
    })

    test(`${name}: stdio tools/call = mext dev --stdio`, async () => {
      if (!existsSync(join(project(), ".mext", "manifest.json"))) {
        await buildProject({ cwd: example(name), outDir: join(project(), ".mext") })
      }
      const start = new Child(project(), ["start", "--stdio"])
      const dev = new Child(example(name), ["dev", "--stdio"])
      try {
        let id = 1
        for (const call of cases()) {
          if (call.token !== undefined) continue // stdio = 로컬 주체 (Authorization 없음)
          id++
          const got = await start.request("tools/call", callParams(call), id)
          const want = await dev.request("tools/call", callParams(call), id)
          assert.deepEqual(got.response, want.response, JSON.stringify(call))
          assert.deepEqual(got.notifications, want.notifications)
        }
      } finally {
        assert.equal(await start.stop(), 0, start.stderr)
        await dev.stop()
      }
    })
  }
})

/** join 의 첫 인자를 지연 평가 (tmp 는 before 에서 정해짐) */
function joinLazy(base: () => string, ...parts: string[]): () => string {
  return () => join(base(), ...parts)
}

/* ---------------------------------------------------------------- fixtures/start: lazy · handler.js · 오류 */

const g = globalThis as { __mextStartLoaded?: string[]; __mextStartRegistered?: number }

describe("fixtures/start: lazy 로드 · handler.js", () => {
  let outDir: string
  let manifest: BuildManifest
  before(async () => {
    outDir = join(tmp, "fixture", ".mext")
    await buildProject({ cwd: FIXTURE, outDir })
    manifest = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8"))
    // 빌드가 소스 모듈을 import 하며 남긴 기록 제거
    g.__mextStartLoaded = []
  })

  test("registryFromManifest: 메타데이터 · 별칭 · 네임스페이스는 import 없이, load() 1회 캐시 · 실제 Zod 스키마", async () => {
    const imported: string[] = []
    const registry = registryFromManifest(manifest, outDir, {
      importModule: (href) => {
        imported.push(href.slice(href.indexOf("/.mext/") + 7))
        return import(href)
      },
    })
    assert.deepEqual([...registry.commands.keys()], ["heavy", "ping", "tasks.remove"])
    assert.deepEqual([...registry.aliases], [["tasks.rm", "tasks.remove"]])
    assert.equal(registry.namespaces.get("")?.description, "Start fixture.")
    const remove = registry.commands.get("tasks.remove")!
    assert.deepEqual(remove.command.aliases, ["rm"])
    assert.equal(remove.command.requiresConfirmation, true)
    assert.deepEqual(remove.command.scopes, ["tasks:write"])
    assert.throws(() => remove.command.input, /not loaded/)
    assert.deepEqual(imported, [])
    const [a, b] = await Promise.all([remove.load!(), remove.load!()])
    assert.equal(a, b)
    assert.equal(a.input.safeParse({ id: 1 }).success, false)
    assert.deepEqual(imported, ["commands/tasks/remove.js"])
  })

  test("handler.js: import 만으로 초기화 없음 → 첫 요청에서 register 1회 · 호출한 명령어 모듈만 import", async () => {
    g.__mextStartLoaded = []
    const handler = ((await import(pathToFileURL(join(outDir, "handler.js")).href)) as { default: FetchHandler }).default
    assert.equal(g.__mextStartRegistered, undefined)
    const url = "http://mext.test/mcp"

    const list = await exchange(handler, mcpRequest(url, "tools/list"))
    assert.equal(list.status, 200)
    assert.equal(list.messages[0].result.tools[0].name, "execute")
    assert.match(list.messages[0].result.tools[0].description, /- heavy: Write with progress/)
    assert.equal(g.__mextStartRegistered, 1)

    const result = async (call: Call) => (await exchange(handler, callRequest(url, call))).messages[0].result
    // help · UNKNOWN_COMMAND · 권한 거부 (anonymous · scope) = manifest 만
    assert.equal((await result({ command: "help" })).structuredContent.kind, "root")
    assert.equal((await result({ command: "help", args: { target: "tasks.remove" } })).structuredContent.id, "tasks.remove")
    assert.equal((await result({ command: "heavyy" })).structuredContent.error.code, "UNKNOWN_COMMAND")
    assert.equal((await result({ command: "heavy", args: { steps: 1 } })).structuredContent.error.reason, "anonymous")
    assert.deepEqual(g.__mextStartLoaded, [])

    assert.deepEqual((await result({ command: "ping", args: { name: "lazy" } })).structuredContent, { pong: "lazy", principal: "anonymous" })
    assert.deepEqual(g.__mextStartLoaded, ["ping"])
    // 입력 검증 = 실제 Zod 스키마 (import 후)
    const invalid = (await result({ command: "heavy", args: { steps: 99 }, token: "writer" })).structuredContent.error
    assert.equal(invalid.code, "INVALID_ARGUMENT")
    assert.deepEqual(invalid.expected_schema, manifest.commands.find((c) => c.id === "heavy")!.inputSchema)
    assert.deepEqual((await result({ command: "ping" })).structuredContent, { pong: "world", principal: "anonymous" })
    assert.deepEqual(g.__mextStartLoaded, ["ping", "heavy"])
    assert.equal(g.__mextStartRegistered, 1)
  })

  test("handler.js: SSE progress · MRTR (별칭) · Origin · 401 · 헤더 검증 · 보호 자원 메타데이터 = mext start (node 서버)", async () => {
    const handler = ((await import(pathToFileURL(join(outDir, "handler.js")).href)) as { default: FetchHandler }).default
    const marker = join(tmp, "fixture-marker.txt")
    const start = new Child(join(tmp, "fixture"), ["start", "--port", "0"], { MEXT_START_MARKER: marker })
    try {
      const url = await start.url()
      const same = async (request: () => Request, check?: (r: Awaited<ReturnType<typeof exchange>>) => void) => {
        const got = await exchange(handler, request())
        assert.deepEqual(got, await exchange(url, request()))
        check?.(got)
        return got
      }
      // 서버 쪽: help · tools/list · 거부만으로는 명령어 모듈 미로드
      await same(() => mcpRequest(url, "tools/list"))
      await same(() => callRequest(url, { command: "help", args: { target: "tasks" } }))
      await same(() => callRequest(url, { command: "tasks.rm", args: { id: "t1" } }), (r) =>
        assert.equal(r.messages[0].result.structuredContent.error.reason, "anonymous"),
      )
      assert.ok(!existsSync(marker))

      await same(() => callRequest(url, { command: "heavy", args: { steps: 2 }, token: "writer", progressToken: "p" }), (r) => {
        assert.ok(r.sse)
        assert.deepEqual(
          r.messages.filter((m) => m.method === "notifications/progress").map((m) => m.params.progress),
          [1, 2],
        )
        assert.deepEqual(r.messages.at(-1).result.structuredContent, { steps: 2, by: "writer" })
      })
      assert.equal(readFileSync(marker, "utf8"), "heavy\n")

      const first = await same(() => callRequest(url, { command: "tasks.rm", args: { id: "t1" }, token: "writer" }), (r) =>
        assert.equal(r.messages[0].result.resultType, "input_required"),
      )
      const retry = (target: Target) =>
        exchange(
          target,
          mcpRequest(
            url,
            "tools/call",
            { ...callParams({ command: "tasks.rm", args: { id: "t1" } }), inputResponses: { "ask-0": { action: "accept", content: { confirm: true } } } },
            { headers: { Authorization: "Bearer writer" } },
          ),
        )
      assert.ok(first.messages[0].result.inputRequests["ask-0"])
      const done = await retry(handler)
      assert.deepEqual(done, await retry(url))
      assert.deepEqual(done.messages[0].result.structuredContent, { removed: "t1" })

      // transport 검사
      await same(() => mcpRequest(url, "tools/list", {}, { headers: { Origin: "https://evil.example.com" } }), (r) => assert.equal(r.status, 403))
      await same(() => mcpRequest(url, "tools/list", {}, { headers: { Origin: "https://app.example.com" } }), (r) => assert.equal(r.status, 200))
      await same(() => mcpRequest(url, "tools/list", {}, { headers: { Authorization: "Bearer nope" } }), (r) => {
        assert.equal(r.status, 401)
        assert.match(r.wwwAuthenticate ?? "", /error="invalid_token", resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/)
      })
      await same(() => callRequest(url, { command: "ping" }, 7), (r) => assert.equal(r.status, 200))
      const mismatch = await same(() => {
        const req = callRequest(url, { command: "ping" })
        req.headers.set("Mcp-Param-Command", "heavy")
        return req
      })
      assert.equal(mismatch.messages[0].error?.code, -32_020, JSON.stringify(mismatch))
      await same(() => new Request(url.replace(/\/mcp$/, "/nope"), { method: "POST", body: "{}" }), (r) => assert.equal(r.status, 404))
      await same(() => new Request(url, { method: "GET" }), (r) => assert.equal(r.status, 405))
      await same(() => new Request(url, { method: "POST", body: "x".repeat(4 * 1024 * 1024 + 1) }), (r) => assert.equal(r.status, 413))
      const metadata = url.replace(/\/mcp$/, "/.well-known/oauth-protected-resource/mcp")
      await same(() => new Request(metadata), (r) => assert.deepEqual(r.messages[0].authorization_servers, ["https://auth.example.com"]))
      assert.equal(readFileSync(marker, "utf8"), "heavy\ntasks.remove\nping\n")
    } finally {
      assert.equal(await start.stop(), 0, start.stderr)
    }
  })

  test("mext start HTTP: secret 없음 = 경고 1줄, MEXT_SECRET 있음 = 경고 없음 · 짧은 MEXT_SECRET = 시작 오류", async () => {
    const project = join(tmp, "fixture")
    const bare = new Child(project, ["start", "--port", "0"], { MEXT_SECRET: "" })
    const keyed = new Child(project, ["start", "--port", "0"], { MEXT_SECRET: "k".repeat(32) })
    try {
      await Promise.all([bare.url(), keyed.url()])
      assert.equal(bare.stderr.match(/^warning: no secret/gm)?.length, 1, bare.stderr)
      assert.doesNotMatch(keyed.stderr, /warning: no secret/)
    } finally {
      assert.equal(await bare.stop(), 0, bare.stderr)
      assert.equal(await keyed.stop(), 0, keyed.stderr)
    }
    const short = new Child(project, ["start", "--port", "0"], { MEXT_SECRET: "short" })
    assert.equal(await short.exited, 1)
    assert.match(short.stderr, /MEXT_SECRET must be at least 32 bytes/)
  })

  test("mext start --stdio: localPrincipal (config.js) · 호출한 모듈만 import", async () => {
    const marker = join(tmp, "fixture-stdio-marker.txt")
    const start = new Child(join(tmp, "fixture"), ["start", "--stdio"], { MEXT_START_MARKER: marker })
    try {
      const list = await start.request("tools/list", {}, 1)
      assert.equal(list.response.result.tools.length, 1)
      const pinged = await start.request("tools/call", callParams({ command: "ping" }), 2)
      assert.deepEqual(pinged.response.result.structuredContent, { pong: "world", principal: "starter" })
      assert.equal(readFileSync(marker, "utf8"), "ping\n")
    } finally {
      assert.equal(await start.stop(), 0, start.stderr)
    }
  })
})

describe("시작 오류 · 인자", () => {
  interface Run {
    code: number
    stdout: string
    stderr: string
  }
  async function mext(cwd: string, argv: string[]): Promise<Run> {
    let stdout = ""
    let stderr = ""
    const code = await runCli(argv, {
      cwd,
      isTTY: false,
      env: {},
      stdin: Readable.from([]),
      stdout: { write: (s: string) => (stdout += s) },
      stderr: { write: (s: string) => (stderr += s) },
    })
    return { code, stdout, stderr }
  }

  /** 01 빌드 사본의 manifest 수정 */
  async function brokenBuild(name: string, patch: (m: BuildManifest) => void): Promise<string> {
    const project = join(tmp, name)
    await buildProject({ cwd: example("01-minimal"), outDir: join(project, ".mext") })
    const file = join(project, ".mext", "manifest.json")
    const manifest = JSON.parse(readFileSync(file, "utf8")) as BuildManifest
    patch(manifest)
    writeFileSync(file, JSON.stringify(manifest))
    return project
  }

  test(".mext 없음 = mext build 안내 (소스 commands/ 가 있어도 스캔하지 않음)", async () => {
    assert.ok(existsSync(join(FIXTURE, "commands")) && !existsSync(join(FIXTURE, ".mext", "manifest.json")))
    const r = await mext(FIXTURE, ["start", "--port", "0"])
    assert.equal(r.code, 1)
    assert.match(r.stderr, /^error: no build found in .*\.mext.* Run "mext build" first\n$/)

    const empty = join(tmp, "empty")
    mkdirSync(empty, { recursive: true })
    const res = await createFetchHandler(join(empty, ".mext")).fetch(mcpRequest("http://x/mcp", "tools/list"))
    assert.equal(res.status, 500)
    assert.match((await res.json()).error.data.loadError, /Run "mext build" first/)
  })

  test("mextVersion · schemaVersion 불일치 = 시작 오류 (start · handler.js)", async () => {
    const old = await brokenBuild("old-version", (m) => (m.mextVersion = "0.0.0-old"))
    const r = await mext(old, ["start", "--port", "0"])
    assert.equal(r.code, 1)
    assert.match(r.stderr, new RegExp(`built with @obov/mext 0\\.0\\.0-old, but ${mextVersion().replace(/\./g, "\\.")} is installed\\. Run "mext build" again`))
    const res = await createFetchHandler(join(old, ".mext")).fetch(mcpRequest("http://x/mcp", "tools/list"))
    assert.equal(res.status, 500)
    assert.match((await res.json()).error.data.loadError, /0\.0\.0-old/)

    const schema = await brokenBuild("old-schema", (m) => ((m as { schemaVersion: number }).schemaVersion = 0))
    const s = await mext(schema, ["start"])
    assert.equal(s.code, 1)
    assert.match(s.stderr, /manifest schemaVersion 0 \(expected 1\)/)
  })

  test("인자: 알 수 없는 인자 · --stdio 와 --port = exit 2 · --help · mext help 에 start", async () => {
    const cwd = join(tmp, "args")
    mkdirSync(cwd, { recursive: true })
    for (const argv of [["start", "--watch"], ["start", "--stdio", "--port", "1"], ["start", "--port", "x"], ["start", "extra"]]) {
      const r = await mext(cwd, argv)
      assert.equal(r.code, 2, argv.join(" "))
      assert.match(r.stderr, /^error: .*\nUsage: mext start/)
    }
    const help = await mext(cwd, ["start", "--help"])
    assert.equal(help.code, 0)
    assert.match(help.stdout, /--stdio/)
    assert.match(help.stdout, /node \.mext\/server\.js/)
    const rootHelp = await mext(cwd, ["help"])
    assert.match(rootHelp.stdout, /\n {2}start {2,}Production MCP server from \.mext\//)
  })

  test("node .mext/server.js = mext start (PORT 환경변수)", async () => {
    const project = join(tmp, "fixture")
    const child = spawn(process.execPath, [...process.execArgv.filter((a) => a.startsWith("--conditions")), join(project, ".mext", "server.js")], {
      cwd: tmp,
      env: { ...process.env, PORT: "0" },
    })
    let stderr = ""
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c))
    const exited = new Promise<number | null>((resolve) => child.on("exit", resolve))
    try {
      const deadline = Date.now() + 15_000
      let url: string | undefined
      while (!(url = /listening on (http:\/\/\S+)/.exec(stderr)?.[1]) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
      assert.ok(url, stderr)
      const r = await exchange(url, callRequest(url, { command: "ping", args: { name: "srv" } }))
      assert.deepEqual(r.messages[0].result.structuredContent, { pong: "srv", principal: "anonymous" })
    } finally {
      child.kill("SIGTERM")
      assert.equal(await exited, 0, stderr)
    }
  })
})

/* ---------------------------------------------------------------- handler.js 형식 (§10.1): 예전 · 새 산출물 · 폴더 URL 없음 */

describe("handler.js 형식: 예전 HANDLER_JS · 새 handlerJs · import.meta.url 없음 = 같은 응답", () => {
  let outDir: string
  let manifest: BuildManifest
  before(async () => {
    const project = join(tmp, "formats")
    mkdirSync(project, { recursive: true })
    outDir = join(project, ".mext")
    await buildProject({ cwd: FIXTURE, outDir })
    manifest = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8"))
    // 예전 산출물 = 파일 시스템에서 manifest · 모듈을 읽는 handler (deprecated HANDLER_JS 원문)
    writeFileSync(join(outDir, "legacy-handler.js"), HANDLER_JS)
    // 폴더 URL 없는 런타임 (Workers 의 예전 모듈 레지스트리) 흉내 = import.meta.url 판정을 undefined 로
    const current = readFileSync(join(outDir, "handler.js"), "utf8")
    assert.match(current, /typeof import\.meta\.url === "string" \? new URL\("\.", import\.meta\.url\) : undefined/)
    writeFileSync(join(outDir, "nodir-handler.js"), current.replace(/typeof import\.meta\.url === "string" \? new URL\("\.", import\.meta\.url\) : undefined/, "undefined"))
  })

  const load = async (file: string) => ((await import(pathToFileURL(join(outDir, file)).href)) as { default: FetchHandler }).default

  test("새 handler.js = manifest 정적 import + 명령어 · 정책 · route 모듈 표 (정적 specifier)", () => {
    const text = readFileSync(join(outDir, "handler.js"), "utf8")
    assert.match(text, /^import manifest from "\.\/manifest\.json" with \{ type: "json" \}$/m)
    for (const c of manifest.commands) {
      if (c.module.startsWith("mext:")) continue
      assert.ok(text.includes(`${JSON.stringify(c.module)}: () => import(${JSON.stringify(`./${c.module}`)}),`), c.module)
    }
  })

  test("예전 · 새 · 폴더 URL 없음 handler.js = 같은 MCP 응답 (tools/list · help · 실행 · 거부 · MRTR · 401)", async () => {
    const handlers = await Promise.all(["legacy-handler.js", "handler.js", "nodir-handler.js"].map(load))
    const url = "http://mext.test/mcp"
    const requests: (() => Request)[] = [
      () => mcpRequest(url, "tools/list"),
      () => callRequest(url, { command: "help", args: { target: "tasks" } }),
      () => callRequest(url, { command: "ping", args: { name: "fmt" } }),
      () => callRequest(url, { command: "heavy", args: { steps: 1 } }),
      () => callRequest(url, { command: "heavy", args: { steps: 2 }, token: "writer", progressToken: "p" }),
      () => callRequest(url, { command: "tasks.rm", args: { id: "t1" }, token: "writer" }),
      () => mcpRequest(url, "tools/list", {}, { headers: { Authorization: "Bearer nope" } }),
    ]
    for (const request of requests) {
      const [legacy, current, nodir] = await Promise.all(handlers.map((h) => exchange(h, request())))
      assert.deepEqual(current, legacy)
      assert.deepEqual(nodir, legacy)
    }
  })

  test("정적 manifest 도 검증한다: mextVersion · schemaVersion 불일치 = 500 loadError (파일 읽기 없음)", async () => {
    const old = createFetchHandler(undefined, { manifest: { ...manifest, mextVersion: "0.0.0-old" }, modules: {} })
    const res = await old.fetch(mcpRequest("http://x/mcp", "tools/list"))
    assert.equal(res.status, 500)
    assert.match((await res.json()).error.data.loadError, /\.mext was built with @obov\/mext 0\.0\.0-old/)
    const schema = createFetchHandler(undefined, { manifest: { ...manifest, schemaVersion: 0 as never }, modules: {} })
    assert.match((await (await schema.fetch(mcpRequest("http://x/mcp", "tools/list"))).json()).error.data.loadError, /schemaVersion 0 \(expected 1\)/)
  })

  test("폴더 URL 없음 + 모듈 표에 없는 모듈 = 그 호출만 실패 (안내 문구), manifest 응답은 그대로", async () => {
    // 표 = 실제 산출물과 같되 ping 명령어 모듈만 뺀다 (config · instrumentation 은 초기화에 필요)
    const all = [manifest.config, manifest.instrumentation, ...manifest.commands.flatMap((c) => [c.module, ...(c.policies ?? [])])]
    const modules = Object.fromEntries(
      all
        .filter((m): m is string => m !== undefined && !m.startsWith("mext:") && m !== manifest.commands.find((c) => c.id === "ping")!.module)
        .map((m) => [m, () => import(pathToFileURL(join(outDir, m)).href)]),
    )
    const handler = createFetchHandler(undefined, { manifest, modules })
    assert.equal((await exchange(handler, mcpRequest("http://x/mcp", "tools/list"))).status, 200)
    const r = await exchange(handler, callRequest("http://x/mcp", { command: "ping" }))
    assert.match(JSON.stringify(r.messages[0]), /not in the handler\.js module map/)
  })
})
