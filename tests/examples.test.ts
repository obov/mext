import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { cp, mkdtemp, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, relative } from "node:path"
import { Readable } from "node:stream"
import { runCli, type CliIo } from "@obov/mext"
import { createClient, isCallError } from "@obov/mext/client"
import { startDevAuthServer, type DevAuthServer } from "../examples/03-auth-confirm/auth/dev-server.ts"
import { issueToken } from "../examples/03-auth-confirm/auth/token.ts"
import { findArticle } from "../examples/06-resources/data.ts"
import { DEMO_ENV, DEMO_TOKENS } from "../examples/08-actions/demo-tokens.ts"
import { DEMO_TOKENS as APPS_TOKENS } from "../examples/10-apps/demo-tokens.ts"
import { DEMO_TOKENS as TODO_TOKENS } from "../examples/11-todo-app/demo-tokens.ts"
import { startRequestLog } from "../examples/11-todo-app/request-log.ts"
import { ndjson } from "../examples/11-todo-app/log.ts"
import { legacyRpc, readRpc } from "./support/boundary.ts"
import { schemas as httpApiSchemas } from "../examples/09-http-api/mext.schemas.gen.ts"
import { MODE, startFakeDaemon } from "./fixtures/happy/daemon.ts"

// examples/ e2e: 같은 입력에 CLI --json (mext run · mext run --url) = MCP structuredContent (HTTP · stdio).
// 생명주기: mext dev 결과 = mext build → mext start 결과 (임시 복사본에서 빌드, 저장소에 .mext/ 산출물을 남기지 않음).
// 03 = 고객 CLI (.mext/cli/bin.js) 결과 = mext run --url. 04 = instrumentation.ts register · onCommandError
// 05 = 로컬 bin (.mext/bin.js) 결과 · 오류 출력 · exit code = mext run, mcp serve structuredContent = --json
// 06 = resources · prompts · completion · tools: "command" (MCP 요청 수준). 07 = tasks · subscriptions/listen · URL 모드 · routes
// 08 = 호출자별 결과 (expose · authorize · 승인) · 감사 · mext inspect 시나리오 (agent 단계 = 가짜 Happy 데몬) · 데모 실행 스크립트
// 09 = HTTP API (쿠키 세션 · 버전 2개 · 변환 파일) 결과 = MCP structuredContent · 타입 client HTTP 모드 · 웹 앱 route
// 10 = MCP Apps: ui 명령어 도구 · _meta.ui · UI 자원 (번들 HTML) · 화면 전용 명령어 authorize · 도메인 상태 승인
// 11 = MCP Apps 실측 예제: 명령 5개 · 화면 전용 authorize · needsApproval 경로 (MRTR · 2025 · client) · 감사 NDJSON · 요청 기록 프록시
// 14 = Workers 배포 예제의 Node 동작 (auth · PRM · publicUrl · 2라운드 MRTR). workerd 실행 = tests/workerd.test.ts

const VERSION = "2026-07-28"
const root = join(import.meta.dirname, "..")
const bin = join(root, "packages/mext/src/cli/bin.ts")
const example = (name: string): string => join(root, "examples", name)
const MINIMAL = example("01-minimal")
const NAMESPACES = example("02-namespaces")
const AUTH = example("03-auth-confirm")
const LONG = example("04-long-running")
const LOCAL = example("05-local-bin")
const RESOURCES = example("06-resources")
const STATEFUL = example("07-stateful")
const ACTIONS = example("08-actions")
const HTTP_API = example("09-http-api")
const APPS = example("10-apps")
const TODO = example("11-todo-app")
const WORKERS = example("14-workers")

let tmp: string
let credentials: string
before(async () => {
  tmp = await mkdtemp(join(tmpdir(), "mext-examples-"))
  // 원격 CLI 가 키체인 · 홈 대신 임시 파일만 쓰게
  credentials = join(tmp, "credentials.json")
})
after(() => rm(tmp, { recursive: true, force: true }))

/* ---------------------------------------------------------------- CLI (in-process) */

interface Run {
  code: number
  stdout: string
  stderr: string
}

type MextIo = Partial<CliIo> & { input?: string; onStderr?: (chunk: string) => void }

async function mext(cwd: string, argv: string[], io: MextIo = {}): Promise<Run> {
  let stdout = ""
  let stderr = ""
  const { input, onStderr, env, ...rest } = io
  const code = await runCli(argv, {
    cwd,
    isTTY: false,
    env: { MEXT_CREDENTIALS_FILE: credentials, ...env },
    stdin: Readable.from(input === undefined ? [] : [input]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: {
      write: (s: string) => {
        stderr += s
        onStderr?.(s)
      },
    },
    ...rest,
  })
  return { code, stdout, stderr }
}

const json = (s: string): any => JSON.parse(s)
/** 프롬프트 · 진행률 줄 뒤의 JSON 오류 본문 (2칸 들여쓰기 JSON 의 첫 "{\n") */
const stderrJson = (r: Run): any => JSON.parse(r.stderr.slice(r.stderr.search(/\{\n/)))

/* ---------------------------------------------------------------- 자식 프로세스 (mext dev · dev --stdio · run) */

class Child {
  readonly proc: ChildProcessWithoutNullStreams
  readonly lines: string[] = []
  stderr = ""
  readonly exited: Promise<number | null>
  private buffer = ""
  private waiters: (() => void)[] = []

  constructor(cwd: string, args: string[], env: Record<string, string> = {}) {
    this.proc = spawn(process.execPath, [bin, ...args], { cwd, env: { ...process.env, ...env } })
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
    // close = 종료 + stdout · stderr 끝까지 읽음 (exit 은 남은 출력보다 먼저 올 수 있다)
    this.exited = new Promise((resolve) => this.proc.on("close", (code) => resolve(code)))
  }

  private notify(): void {
    for (const w of this.waiters.splice(0)) w()
  }

  async until<T>(check: () => T | undefined, what: string, ms = 10_000): Promise<T> {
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

  untilStderr(text: string, what = text): Promise<true> {
    return this.until(() => (this.stderr.includes(text) ? true : undefined), what)
  }

  send(message: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
  }

  messages(): any[] {
    return this.lines.map((l) => JSON.parse(l))
  }

  /** SIGINT (mext dev 가 .mext/dev/lock 을 지우고 종료) → 3초 안에 안 끝나면 SIGKILL */
  async kill(): Promise<void> {
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      this.proc.kill("SIGINT")
      const timer = setTimeout(() => this.proc.kill("SIGKILL"), 3000)
      await this.exited
      clearTimeout(timer)
    }
    await this.exited
  }
}

/** 고객 CLI 실행 파일 (node <bin.js>). env = PATH · HOME (임시) + 주어진 값만 (부모 env · NODE_OPTIONS 미상속) */
function customer(binJs: string, argv: string[], env: Record<string, string>, onStderr?: (chunk: string) => void): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [binJs, ...argv], { env: { PATH: process.env.PATH ?? "", HOME: tmp, ...env } })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c))
    child.stderr.setEncoding("utf8").on("data", (c: string) => {
      stderr += c
      onStderr?.(c)
    })
    child.on("error", reject)
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }))
    child.stdin.end()
  })
}

/** mext dev --port 0 (example 의 mext.config.ts 사용) · mext start --port 0 (.mext/ 만 사용) */
async function startHttp(cwd: string, env: Record<string, string> = {}, mode: "dev" | "start" = "dev"): Promise<{ child: Child; url: string }> {
  const child = new Child(cwd, [mode, "--port", "0"], env)
  const url = await child.until(() => /listening on (\S+)/.exec(child.stderr)?.[1], "HTTP url")
  return { child, url }
}

/**
 * examples/<name> → 임시 폴더 복사 (node_modules · .mext 제외) + 저장소 node_modules 링크 → mext build.
 * 반환 = 복사본 폴더 (.mext/ 포함). 저장소의 예제 폴더에는 빌드 산출물이 생기지 않는다
 */
async function buildCopy(source: string): Promise<string> {
  const dir = join(tmp, basename(source))
  await cp(source, dir, { recursive: true, filter: (src) => !/(^|[/\\])(node_modules|\.mext)$/.test(relative(source, src)) })
  await symlink(join(root, "node_modules"), join(dir, "node_modules"), "dir")
  const r = await mext(dir, ["build"])
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^Built \.mext\/ \(\d+ commands?, buildId [0-9a-f]{16}\)/)
  return dir
}

/* ---------------------------------------------------------------- MCP 클라이언트 요청 (2026-07-28) */

interface CallOptions {
  token?: string
  progressToken?: string
  inputResponses?: Record<string, unknown>
  /** MRTR 2라운드부터: 이전 InputRequiredResult 의 requestState */
  requestState?: string
  signal?: AbortSignal
  /** 기본 = elicitation 선언 */
  capabilities?: Record<string, unknown>
  /** 확인 표시 (_meta["dev.mext/approval"], spec §4 승인) */
  confirmed?: boolean
  /** 자가 신고 clientInfo (_meta["io.modelcontextprotocol/clientInfo"]) */
  clientInfo?: { name: string; version: string }
}

function meta(options: CallOptions = {}): Record<string, unknown> {
  const m: Record<string, unknown> = {
    "io.modelcontextprotocol/protocolVersion": VERSION,
    "io.modelcontextprotocol/clientCapabilities": options.capabilities ?? { elicitation: {} },
  }
  if (options.progressToken !== undefined) m.progressToken = options.progressToken
  if (options.confirmed) m["dev.mext/approval"] = { confirmed: true }
  if (options.clientInfo) m["io.modelcontextprotocol/clientInfo"] = options.clientInfo
  return m
}

let nextId = 1

/** execute 의 tools/call POST (README 의 curl 과 같은 헤더 · 본문) */
function post(url: string, command: string, args: Record<string, unknown>, options: CallOptions = {}): Promise<Response> {
  const params: Record<string, unknown> = { name: "execute", arguments: { command, args }, _meta: meta(options) }
  if (options.inputResponses) params.inputResponses = options.inputResponses
  if (options.requestState !== undefined) params.requestState = options.requestState
  return fetch(url, {
    method: "POST",
    ...(options.signal ? { signal: options.signal } : {}),
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "execute",
      "Mcp-Param-Command": command,
      ...(options.token !== undefined ? { Authorization: `Bearer ${options.token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params }),
  })
}

function sseMessages(text: string): any[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)))
}

/** 응답 본문 (JSON · SSE) → 모든 JSON-RPC 메시지 */
async function rpcMessages(res: Response): Promise<any[]> {
  const text = await res.text()
  return (res.headers.get("content-type") ?? "").includes("text/event-stream") ? sseMessages(text) : [JSON.parse(text)]
}

/** tools/call → result. 200 이 아니면 실패 */
async function call(url: string, command: string, args: Record<string, unknown> = {}, options: CallOptions = {}): Promise<any> {
  const res = await post(url, command, args, options)
  assert.equal(res.status, 200, await res.clone().text())
  const response = (await rpcMessages(res)).find((m) => m.id !== undefined)
  assert.ok(response?.result, JSON.stringify(response))
  return response.result
}

/** MCP 결과의 구조화 오류 */
function errorOf(result: any): any {
  assert.equal(result.isError, true, JSON.stringify(result))
  return result.structuredContent.error
}

/**
 * 임의 메서드 POST → JSON-RPC 응답 메시지 ({ result } · { error }).
 * Mcp-Name = params.name (tools/call · prompts/get) · uri (resources/read) · taskId (tasks/*)
 */
async function rpc(url: string, method: string, params: Record<string, unknown> = {}, options: CallOptions = {}): Promise<any> {
  const name = params.name ?? params.uri ?? params.taskId
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": VERSION,
      "Mcp-Method": method,
      ...(typeof name === "string" ? { "Mcp-Name": name } : {}),
      ...(options.token !== undefined ? { Authorization: `Bearer ${options.token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: meta(options) } }),
  })
  assert.equal(res.status, 200, await res.clone().text())
  return (await rpcMessages(res)).find((m) => m.id !== undefined)
}

async function callStdio(child: Child, command: string, args: Record<string, unknown> = {}, options: CallOptions = {}) {
  const id = nextId++
  child.send({ id, method: "tools/call", params: { name: "execute", arguments: { command, args }, _meta: meta(options) } })
  const res = await child.until(() => child.messages().find((m) => m.id === id && ("result" in m || "error" in m)), `response ${id}`)
  assert.equal(res.error, undefined, JSON.stringify(res))
  return res.result
}

/* ================================================================ 01-minimal */

describe("01-minimal: CLI (로컬 · 원격) = MCP (HTTP · stdio)", () => {
  let http: { child: Child; url: string }
  let stdio: Child
  before(async () => {
    http = await startHttp(MINIMAL)
    stdio = new Child(MINIMAL, ["dev", "--stdio"])
  })
  after(async () => {
    await http.child.kill()
    await stdio.kill()
  })

  test("greet: mext run --json = mext run --url --json = structuredContent (HTTP · stdio)", async () => {
    const cases: [string[], Record<string, unknown>][] = [
      [["greet", "Ada"], { name: "Ada" }],
      [["greet", "--name", "Grace", "--excited"], { name: "Grace", excited: true }],
    ]
    for (const [argv, args] of cases) {
      const local = await mext(MINIMAL, ["run", ...argv, "--json"])
      assert.equal(local.code, 0, local.stderr)
      const remote = await mext(MINIMAL, ["run", "--url", http.url, ...argv, "--json"])
      assert.equal(remote.code, 0, remote.stderr)
      const viaHttp = await call(http.url, "greet", args)
      const viaStdio = await callStdio(stdio, "greet", args)
      assert.deepEqual(json(local.stdout), viaHttp.structuredContent)
      assert.equal(remote.stdout, local.stdout)
      assert.deepEqual(viaStdio.structuredContent, viaHttp.structuredContent)
    }
    assert.deepEqual(json((await mext(MINIMAL, ["run", "greet", "Ada", "--excited", "--json"])).stdout), { message: "Hello, Ada!" })
  })

  test("사람용 출력 · help · 입력 오류도 로컬 = 원격", async () => {
    for (const argv of [["greet", "Ada"], ["help"], ["greet", "--help"], ["greet"], ["gret", "Ada"]]) {
      const local = await mext(MINIMAL, ["run", ...argv])
      // MEXT_URL = 원격 (help 의 prog 는 로컬과 같은 "mext run")
      const remote = await mext(MINIMAL, ["run", ...argv], { env: { MEXT_URL: http.url } })
      assert.deepEqual(remote, local, argv.join(" "))
    }
    const missing = await mext(MINIMAL, ["run", "greet", "--json"])
    assert.equal(missing.code, 2)
    assert.deepEqual(json(missing.stderr), errorOf(await call(http.url, "greet", {})))
  })

  test("mext build → mext start (HTTP · stdio): --json · structuredContent = mext dev", async () => {
    const built = await buildCopy(MINIMAL)
    const start = await startHttp(built, {}, "start")
    const startStdio = new Child(built, ["start", "--stdio"])
    try {
      assert.match(start.child.stderr, /buildId [0-9a-f]{16}/)
      for (const [argv, args] of [
        [["greet", "Ada"], { name: "Ada" }],
        [["greet", "Grace", "--excited"], { name: "Grace", excited: true }],
      ] as const) {
        const local = await mext(MINIMAL, ["run", ...argv, "--json"])
        const viaStart = await mext(MINIMAL, ["run", "--url", start.url, ...argv, "--json"])
        assert.equal(viaStart.code, 0, viaStart.stderr)
        assert.equal(viaStart.stdout, local.stdout)
        const want = (await call(http.url, "greet", args)).structuredContent
        assert.deepEqual((await call(start.url, "greet", args)).structuredContent, want)
        assert.deepEqual((await callStdio(startStdio, "greet", args)).structuredContent, want)
        assert.deepEqual(json(viaStart.stdout), want)
      }
      // help · 입력 오류도 같은 텍스트 · exit code
      for (const argv of [["help"], ["greet", "--help"], ["greet"]]) {
        const viaStart = await mext(MINIMAL, ["run", ...argv], { env: { MEXT_URL: start.url } })
        assert.deepEqual(viaStart, await mext(MINIMAL, ["run", ...argv], { env: { MEXT_URL: http.url } }), argv.join(" "))
      }
    } finally {
      await Promise.all([start.child.kill(), startStdio.kill()])
    }
  })

  test("mext mcp install = claude mcp add 안내 (HTTP · stdio)", async () => {
    const r = await mext(MINIMAL, ["mcp", "install", "--name", "minimal"])
    assert.equal(r.code, 0)
    assert.match(r.stdout, /claude mcp add --transport http minimal http:\/\/127\.0\.0\.1:3100\/mcp/)
    assert.ok(r.stdout.includes(`claude mcp add minimal -- ${process.versions.bun === undefined ? "npx" : "bunx"} mext dev --stdio`), r.stdout)
  })
})

/* ================================================================ 02-namespaces */

describe("02-namespaces: users/ · orders/ · _index.md · help 탐색", () => {
  let http: { child: Child; url: string }
  before(async () => {
    http = await startHttp(NAMESPACES)
  })
  after(() => http.child.kill())

  test("명령어 · index.ts 네임스페이스 명령어 · 별칭: CLI --json = structuredContent", async () => {
    const cases: [string[], string, Record<string, unknown>][] = [
      [["users"], "users", {}],
      [["users", "get", "usr_1"], "users.get", { id: "usr_1" }],
      [["users", "show", "usr_2"], "users.show", { id: "usr_2" }],
      [["users", "list", "--role", "member", "--limit", "1"], "users.list", { role: "member", limit: 1 }],
      [["orders", "list", "--status", "open"], "orders.list", { status: "open" }],
      [["orders", "list", "--user-id", "usr_2"], "orders.list", { userId: "usr_2" }],
      [["orders", "get", "ord_2"], "orders.get", { id: "ord_2" }],
    ]
    for (const [argv, command, args] of cases) {
      const local = await mext(NAMESPACES, ["run", ...argv, "--json"])
      assert.equal(local.code, 0, local.stderr)
      const remote = await mext(NAMESPACES, ["run", "--url", http.url, ...argv, "--json"])
      assert.equal(remote.stdout, local.stdout, argv.join(" "))
      assert.deepEqual(json(local.stdout), (await call(http.url, command, args)).structuredContent, argv.join(" "))
    }
    assert.deepEqual(json((await mext(NAMESPACES, ["run", "users", "--json"])).stdout), { total: 3, admins: 1, members: 2 })
    // 별칭 = 정식 ID 와 같은 결과
    const alias = await mext(NAMESPACES, ["run", "users", "show", "usr_1", "--json"])
    assert.equal(alias.stdout, (await mext(NAMESPACES, ["run", "users", "get", "usr_1", "--json"])).stdout)
  })

  test("help 3단계: 텍스트 (_index.md · 목록 · 별칭) · --help --json = MCP help structuredContent", async () => {
    const root = await mext(NAMESPACES, ["run", "help"])
    assert.equal(root.code, 0)
    assert.match(root.stdout, /^Shop admin: users and their orders\./)
    assert.match(root.stdout, /Namespaces:\n {2}orders {2}Orders placed by users\.\n {2}users {3}Users of the shop\.\n/)
    assert.match(root.stdout, /Commands:\n {2}users {2}Summarize users by role\n/)

    const ns = await mext(NAMESPACES, ["run", "users", "--help"])
    assert.match(ns.stdout, /^Namespace: users\n\nUsers of the shop\./)
    assert.match(ns.stdout, /Commands:\n {2}get {3}Get a user by ID\n {2}list {2}List users\n/)
    // index.ts 명령어 help 가 이어서
    assert.match(ns.stdout, /Summarize users by role\n\nUsage:\n {2}mext run users \[flags\]/)
    assert.equal((await mext(NAMESPACES, ["run", "help", "users"])).stdout, ns.stdout)

    const cmd = await mext(NAMESPACES, ["run", "users", "get", "--help"])
    assert.match(cmd.stdout, /Usage:\n {2}mext run users get <id> \[flags\]/)
    assert.match(cmd.stdout, /Aliases: users show/)
    assert.equal((await mext(NAMESPACES, ["run", "users", "show", "--help"])).stdout, cmd.stdout)

    for (const [argv, target] of [
      [["help"], undefined],
      [["orders", "--help"], "orders"],
      [["users", "--help"], "users"],
      [["users", "get", "--help"], "users.get"],
      [["orders", "list", "--help"], "orders.list"],
    ] as const) {
      const local = await mext(NAMESPACES, ["run", ...argv, "--json"])
      const remoteText = await mext(NAMESPACES, ["run", ...argv], { env: { MEXT_URL: http.url } })
      assert.equal(remoteText.stdout, (await mext(NAMESPACES, ["run", ...argv])).stdout, argv.join(" "))
      const viaMcp = await call(http.url, "help", target === undefined ? {} : { target })
      assert.deepEqual(json(local.stdout), viaMcp.structuredContent, argv.join(" "))
    }
    const kinds = await Promise.all(
      [undefined, "users", "users.get"].map(async (t) => (await call(http.url, "help", t ? { target: t } : {})).structuredContent.kind),
    )
    assert.deepEqual(kinds, ["root", "namespace", "command"])
  })

  test("mext build → mext start: 명령어 · help · UNKNOWN_COMMAND = mext dev", async () => {
    const built = await buildCopy(NAMESPACES)
    const start = await startHttp(built, {}, "start")
    try {
      for (const argv of [["users", "--json"], ["users", "show", "usr_2", "--json"], ["orders", "list", "--user-id", "usr_2", "--json"]]) {
        const viaStart = await mext(NAMESPACES, ["run", "--url", start.url, ...argv])
        assert.equal(viaStart.code, 0, viaStart.stderr)
        assert.equal(viaStart.stdout, (await mext(NAMESPACES, ["run", ...argv])).stdout, argv.join(" "))
      }
      // help (manifest 만으로 응답) · 오타
      for (const argv of [["help"], ["users", "--help"], ["users", "get", "--help"], ["users", "gett"]]) {
        const viaStart = await mext(NAMESPACES, ["run", ...argv], { env: { MEXT_URL: start.url } })
        assert.deepEqual(viaStart, await mext(NAMESPACES, ["run", ...argv], { env: { MEXT_URL: http.url } }), argv.join(" "))
      }
      for (const [command, args] of [
        ["help", {}],
        ["help", { target: "users" }],
        ["help", { target: "users.get" }],
        ["orders.get", { id: "ord_2" }],
        ["users.gett", {}],
      ] as const) {
        const [got, want] = await Promise.all([call(start.url, command, args), call(http.url, command, args)])
        assert.deepEqual([got.isError, got.structuredContent], [want.isError, want.structuredContent], command)
      }
    } finally {
      await start.child.kill()
    }
  })

  test("오타 = UNKNOWN_COMMAND (suggested · usage): CLI = MCP", async () => {
    const local = await mext(NAMESPACES, ["run", "users", "gett", "--json"])
    assert.equal(local.code, 2)
    const error = errorOf(await call(http.url, "users.gett", {}))
    assert.deepEqual(json(local.stderr), error)
    assert.equal(error.suggested[0], "users.get")
    assert.equal(error.usage, "help users")
  })
})

/* ================================================================ 03-auth-confirm */

describe("03-auth-confirm: 원격 CLI 와 MCP 의 같은 auth · scopes · 확인 (MRTR) · login", () => {
  let as: DevAuthServer
  let http: { child: Child; url: string }
  let writer: string
  let reader: string
  before(async () => {
    as = await startDevAuthServer({ port: 0 })
    http = await startHttp(AUTH, { AUTH_ISSUER: as.issuer })
    writer = issueToken({ sub: "alice", scope: "notes:read notes:write", issuer: as.issuer })
    reader = issueToken({ sub: "bob", scope: "notes:read", issuer: as.issuer })
  })
  after(async () => {
    await http.child.kill()
    await as.close()
  })
  const remote = (argv: string[], token?: string, io: MextIo = {}) =>
    mext(AUTH, ["run", "--url", http.url, ...argv], { ...io, env: token === undefined ? {} : { MEXT_TOKEN: token } })

  test("같은 토큰: mext run --url --json = structuredContent · 로컬 = 같은 결과", async () => {
    const who = await remote(["whoami", "--json"], writer)
    assert.equal(who.code, 0, who.stderr)
    assert.deepEqual(json(who.stdout), { id: "alice", kind: "token", scopes: ["notes:read", "notes:write"] })
    assert.deepEqual(json(who.stdout), (await call(http.url, "whoami", {}, { token: writer })).structuredContent)
    assert.deepEqual((await call(http.url, "whoami")).structuredContent, { id: "anonymous", kind: "anonymous", scopes: [] })
    assert.equal(json((await mext(AUTH, ["run", "whoami", "--json"])).stdout).kind, "local")

    for (const [argv, args] of [
      [["notes", "list"], {}],
      [["notes", "list", "--owner", "demo-user"], { owner: "demo-user" }],
    ] as const) {
      const local = await mext(AUTH, ["run", ...argv, "--json"])
      const r = await remote([...argv, "--json"], reader)
      assert.equal(r.code, 0, r.stderr)
      assert.equal(r.stdout, local.stdout)
      assert.deepEqual(json(r.stdout), (await call(http.url, "notes.list", args, { token: reader })).structuredContent)
    }
  })

  test("anonymous · scopes 부족 · 잘못된 토큰 = 원격 CLI 와 MCP 가 같은 오류", async () => {
    // [argv, token, MCP 인자]
    const cases: [string[], string | undefined, string, Record<string, unknown>, string][] = [
      [["notes", "delete", "n1", "--yes"], undefined, "notes.delete", { id: "n1" }, "anonymous"],
      [["notes", "list"], undefined, "notes.list", {}, "scope"],
      [["notes", "delete", "n1", "--yes"], reader, "notes.delete", { id: "n1" }, "scope"],
    ]
    for (const [argv, token, command, args, reason] of cases) {
      const r = await remote([...argv, "--json"], token)
      assert.equal(r.code, 77, r.stderr)
      const error = errorOf(await call(http.url, command, args, token === undefined ? {} : { token }))
      assert.deepEqual(json(r.stderr), error, argv.join(" "))
      assert.equal(error.code, "PERMISSION_DENIED")
      assert.equal(error.reason, reason)
    }
    const human = await remote(["notes", "delete", "n1", "--yes"])
    assert.ok(human.stderr.includes(`Run "mext login --url ${http.url}" to log in.`), human.stderr)

    // 잘못된 토큰 = 401 UNAUTHENTICATED (anonymous 로 낮추지 않음)
    const bad = await remote(["whoami", "--json"], "not-a-token")
    assert.equal(bad.code, 77)
    const res = await post(http.url, "whoami", {}, { token: "not-a-token" })
    assert.equal(res.status, 401)
    assert.match(res.headers.get("www-authenticate") ?? "", /^Bearer error="invalid_token", resource_metadata="/)
    const cliError = json(bad.stderr)
    const serverError = ((await res.json()) as any).error.data
    assert.deepEqual([cliError.code, cliError.reason], [serverError.code, serverError.reason])
    assert.deepEqual([serverError.code, serverError.reason], ["UNAUTHENTICATED", "invalid_token"])
    assert.equal(cliError.login, `mext login --url ${http.url}`)
    // 다른 비밀로 서명 · 만료 토큰도 같은 401
    const expired = issueToken({ sub: "alice", scope: "notes:write", issuer: as.issuer, expiresIn: -1 })
    assert.equal((await post(http.url, "whoami", {}, { token: expired })).status, 401)
  })

  test("destructive + requiresConfirmation: CLI --yes · TTY = MCP InputRequiredResult → 재시도", async () => {
    // 확인 없이 실행하지 않음
    const noTty = await remote(["notes", "delete", "n2", "--json"], writer)
    assert.equal(noTty.code, 2)
    assert.equal(json(noTty.stderr).code, "INPUT_UNAVAILABLE")
    const first = await call(http.url, "notes.delete", { id: "n2" }, { token: writer })
    assert.equal(first.resultType, "input_required")
    const request = first.inputRequests["ask-0"]
    assert.equal(request.method, "elicitation/create")
    assert.equal(request.params.message, 'Run notes.delete with {"id":"n2"}? This command is destructive.')

    // 거절 = INPUT_DECLINED (CLI TTY "n" = MCP decline)
    const declined = await remote(["notes", "delete", "n2", "--json"], writer, { isTTY: true, input: "n\n" })
    assert.equal(declined.code, 1)
    const decline = await call(http.url, "notes.delete", { id: "n2" }, { token: writer, inputResponses: { "ask-0": { action: "decline" } } })
    assert.deepEqual(stderrJson(declined), errorOf(decline))
    assert.equal(errorOf(decline).code, "INPUT_DECLINED")
    // 확인 응답이 있어도 scopes 는 다시 검사
    const denied = await call(http.url, "notes.delete", { id: "n2" }, {
      token: reader,
      inputResponses: { "ask-0": { action: "accept", content: { confirm: true } } },
    })
    assert.equal(errorOf(denied).code, "PERMISSION_DENIED")

    // 승인 = 실행. 로컬 --yes = 원격 --yes = 원격 TTY y = MCP 재시도
    const local = await mext(AUTH, ["run", "notes", "delete", "n2", "--yes", "--json"])
    assert.equal(local.code, 0, local.stderr)
    const yes = await remote(["notes", "delete", "n2", "--yes", "--json"], writer)
    assert.equal(yes.code, 0, yes.stderr)
    const tty = await remote(["notes", "delete", "n2", "--json"], writer, { isTTY: true, input: "y\n" })
    assert.equal(tty.code, 0, tty.stderr)
    const accepted = await call(http.url, "notes.delete", { id: "n2" }, {
      token: writer,
      inputResponses: { "ask-0": { action: "accept", content: { confirm: true } } },
    })
    assert.equal(accepted.resultType, "complete")
    for (const r of [yes, tty]) assert.equal(r.stdout, local.stdout)
    assert.deepEqual(json(local.stdout), accepted.structuredContent)
    assert.deepEqual(accepted.structuredContent, { deleted: "n2" })
    const ids = (await call(http.url, "notes.list", {}, { token: reader })).structuredContent.map((n: { id: string }) => n.id)
    assert.deepEqual(ids, ["n1", "n3"])
  })

  test("mext login --url (개발용 인가 서버) → 저장된 토큰으로 원격 CLI", async () => {
    const env = { MEXT_CREDENTIALS_FILE: join(tmp, "login.json") }
    const before = await mext(AUTH, ["run", "--url", http.url, "notes", "list", "--json"], { env })
    assert.equal(before.code, 77)

    // stderr 의 authorize URL 을 브라우저 대신 따라간다 (개발용 서버 = 바로 승인 → loopback callback)
    let followed: Promise<number> | undefined
    const login = await mext(AUTH, ["login", "--url", http.url, "--no-browser"], {
      env,
      onStderr: (chunk) => {
        const m = /http:\/\/127\.0\.0\.1:\d+\/authorize\?\S+/.exec(chunk)
        if (m && followed === undefined) followed = fetch(m[0]).then((res) => res.status)
      },
    })
    assert.equal(login.code, 0, login.stderr)
    assert.equal(await followed, 200)
    assert.ok(login.stderr.includes(`Logged in to ${http.url}.`), login.stderr)

    const who = await mext(AUTH, ["run", "--url", http.url, "whoami", "--json"], { env })
    assert.equal(who.code, 0, who.stderr)
    assert.deepEqual(json(who.stdout), { id: "demo-user", kind: "token", scopes: ["notes:read", "notes:write"] })
    const del = await mext(AUTH, ["run", "--url", http.url, "notes", "delete", "n3", "--yes", "--json"], { env })
    assert.equal(del.code, 0, del.stderr)
    assert.deepEqual(json(del.stdout), { deleted: "n3" })
  })

  describe("mext build → mext start · 고객 CLI (.mext/cli/bin.js)", () => {
    let built: string
    let start: { child: Child; url: string }
    before(async () => {
      built = await buildCopy(AUTH)
      start = await startHttp(built, { AUTH_ISSUER: as.issuer }, "start")
    })
    after(() => start?.child.kill())

    /** myapp = node .mext/cli/bin.js (별도 프로세스, 부모 env 미상속). 서버 = MYAPP_URL (mext start) */
    const myapp = (argv: string[], token?: string, env: Record<string, string> = {}, onStderr?: (chunk: string) => void) =>
      customer(join(built, ".mext/cli/bin.js"), argv, {
        MYAPP_URL: start.url,
        MYAPP_CREDENTIALS_FILE: join(tmp, "myapp-credentials.json"),
        ...(token === undefined ? {} : { MYAPP_TOKEN: token }),
        ...env,
      }, onStderr)
    const viaStart = (argv: string[], token?: string) =>
      mext(AUTH, ["run", "--url", start.url, ...argv], { env: token === undefined ? {} : { MEXT_TOKEN: token } })

    test("mext start = mext dev: auth · scopes · 확인 요청 (MRTR)", async () => {
      const cases: [string, Record<string, unknown>, string | undefined][] = [
        ["whoami", {}, undefined],
        ["whoami", {}, writer],
        ["notes.list", {}, undefined],
        ["notes.delete", { id: "n1" }, reader],
        ["notes.delete", { id: "n1" }, writer],
      ]
      for (const [command, args, token] of cases) {
        const options = token === undefined ? {} : { token }
        const [got, want] = await Promise.all([call(start.url, command, args, options), call(http.url, command, args, options)])
        const view = (r: any) => [r.resultType, r.isError, r.structuredContent, r.inputRequests]
        assert.deepEqual(view(got), view(want), `${command} ${token === writer ? "writer" : token === reader ? "reader" : "anonymous"}`)
      }
      const bad = await post(start.url, "whoami", {}, { token: "not-a-token" })
      assert.equal(bad.status, 401)
      assert.match(bad.headers.get("www-authenticate") ?? "", /^Bearer error="invalid_token", resource_metadata="/)
    })

    test("같은 토큰: myapp … --json = mext run --url … --json (stdout · 오류 본문 · exit code)", async () => {
      const cases: [string[], string | undefined][] = [
        [["whoami"], undefined],
        [["whoami"], writer],
        [["notes", "list"], reader],
        [["notes", "list", "--owner", "demo-user"], reader],
        [["notes", "list"], undefined], // PERMISSION_DENIED anonymous
        [["notes", "delete", "n1", "--yes"], reader], // PERMISSION_DENIED scope
        [["notes", "delete", "n1"], writer], // INPUT_UNAVAILABLE (TTY 없음)
        [["notes", "delete", "n1", "--yes"], writer], // 멱등 삭제 → 두 번 모두 { deleted: "n1" }
        [["notes", "gett"], writer], // UNKNOWN_COMMAND
        [["whoami"], "not-a-token"], // UNAUTHENTICATED
      ]
      // 실행 파일별 차이 = login 안내 (myapp login · mext login --url <url>) · 토큰 환경변수 이름 (MYAPP_TOKEN · MEXT_TOKEN)
      const body = (r: Run, login: string) => {
        if (r.code === 0) return r.stdout
        const error = json(r.stderr)
        if (error.login !== undefined) assert.equal(error.login, login)
        delete error.login
        error.message = String(error.message).replace(/\b(MYAPP|MEXT)_TOKEN\b/, "<BIN>_TOKEN")
        return error
      }
      for (const [argv, token] of cases) {
        const customerRun = await myapp([...argv, "--json"], token)
        const operator = await viaStart([...argv, "--json"], token)
        const what = `${argv.join(" ")} (${token === undefined ? "no token" : token.slice(0, 8)})`
        assert.equal(customerRun.code, operator.code, `${what}\n${customerRun.stderr}`)
        assert.deepEqual(body(customerRun, "myapp login"), body(operator, `mext login --url ${start.url}`), what)
      }
      const notes = await myapp(["notes", "list", "--json"], reader)
      assert.deepEqual(json(notes.stdout).map((n: { id: string }) => n.id), ["n2", "n3"])
    })

    test("myapp login (개발용 인가 서버, --no-browser) → 저장 토큰으로 실행 → myapp logout", async () => {
      let followed: Promise<number> | undefined
      const login = await myapp(["login", "--no-browser"], undefined, {}, (chunk) => {
        const m = /http:\/\/127\.0\.0\.1:\d+\/authorize\?\S+/.exec(chunk)
        if (m && followed === undefined) followed = fetch(m[0]).then((res) => res.status)
      })
      assert.equal(login.code, 0, login.stderr)
      assert.equal(await followed, 200)
      const who = await myapp(["whoami", "--json"])
      assert.equal(who.code, 0, who.stderr)
      assert.deepEqual(json(who.stdout), { id: "demo-user", kind: "token", scopes: ["notes:read", "notes:write"] })

      const install = await myapp(["mcp", "install"])
      assert.equal(install.code, 0, install.stderr)
      assert.ok(install.stdout.includes(`claude mcp add --transport http myapp ${start.url}`), install.stdout)

      const logout = await myapp(["logout"])
      assert.equal(logout.code, 0, logout.stderr)
      assert.deepEqual(json((await myapp(["whoami", "--json"])).stdout).kind, "anonymous")
    })
  })
})

/* ================================================================ 04-long-running */

describe("04-long-running: ctx.progress · ctx.signal 취소", () => {
  let http: { child: Child; url: string }
  let stdio: Child
  before(async () => {
    http = await startHttp(LONG)
    stdio = new Child(LONG, ["dev", "--stdio"])
  })
  after(async () => {
    await http.child.kill()
    await stdio.kill()
  })

  const progressOf = (messages: any[]) => messages.filter((m) => m.method === "notifications/progress").map((m) => m.params)
  const expectedProgress = (token: string, steps: number) =>
    Array.from({ length: steps }, (_, i) => ({ progressToken: token, progress: i + 1, total: steps, message: `step ${i + 1}` }))

  test("결과 = CLI --json (로컬 · 원격) = structuredContent (HTTP · stdio) · progress = stderr 줄 = notifications/progress", async () => {
    const argv = ["report", "--steps", "3", "--delay-ms", "10", "--json"]
    const args = { steps: 3, delayMs: 10 }
    const local = await mext(LONG, ["run", ...argv])
    assert.equal(local.code, 0, local.stderr)
    assert.equal(local.stderr, "[1/3] step 1\n[2/3] step 2\n[3/3] step 3\n")
    const remote = await mext(LONG, ["run", "--url", http.url, ...argv])
    assert.deepEqual(remote, local)

    const res = await post(http.url, "report", args, { progressToken: "p1" })
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/)
    const messages = await rpcMessages(res)
    assert.deepEqual(progressOf(messages), expectedProgress("p1", 3))
    const result = messages.find((m) => m.id !== undefined).result
    assert.deepEqual(json(local.stdout), result.structuredContent)
    assert.deepEqual(result.structuredContent, { steps: 3, rows: ["row 1", "row 2", "row 3"] })

    const viaStdio = await callStdio(stdio, "report", args, { progressToken: "p2" })
    assert.deepEqual(viaStdio.structuredContent, result.structuredContent)
    assert.deepEqual(progressOf(stdio.messages()).filter((p) => p.progressToken === "p2"), expectedProgress("p2", 3))
  })

  const REGISTER = "instrumentation: register()\n"
  const hookLine = (transport: string, kind: string) =>
    `instrumentation: onCommandError report (${transport}, ${kind}): report failed at step 2\n`
  const count = (text: string, line: string) => text.split(line).length - 1
  const failing = { steps: 3, delayMs: 1, failAt: 2 }

  test("instrumentation.ts: register() 1회 · 핸들러 예외 = EXECUTION_ERROR + onCommandError (로컬 · HTTP · stdio)", async () => {
    // 로컬 mext run (자식 프로세스): register → progress → onCommandError → 오류 본문
    const local = new Child(LONG, ["run", "report", "--steps", "3", "--delay-ms", "1", "--fail-at", "2", "--json"])
    assert.equal(await local.exited, 1, local.stderr)
    const prefix = `${REGISTER}[1/3] step 1\n${hookLine("local", "local")}`
    assert.ok(local.stderr.startsWith(prefix), local.stderr)
    const error = json(local.stderr.slice(prefix.length))
    assert.deepEqual(error, { code: "EXECUTION_ERROR", message: "report failed at step 2" })

    assert.deepEqual(errorOf(await call(http.url, "report", failing)), error)
    await http.child.untilStderr(hookLine("http", "anonymous"))
    assert.deepEqual(errorOf(await callStdio(stdio, "report", failing)), error)
    await stdio.untilStderr(hookLine("stdio", "local"))
    // 검증 오류 (MextError) 는 보고하지 않는다
    assert.equal(errorOf(await call(http.url, "report", { steps: 0 })).code, "INVALID_ARGUMENT")
    for (const child of [http.child, stdio]) {
      assert.equal(count(child.stderr, REGISTER), 1, child.stderr)
      assert.equal(count(child.stderr, "onCommandError"), 1, child.stderr)
    }
  })

  test("mext build → mext start (HTTP · stdio): 결과 · progress · instrumentation = mext dev", async () => {
    const built = await buildCopy(LONG)
    const start = await startHttp(built, {}, "start")
    const startStdio = new Child(built, ["start", "--stdio"])
    try {
      const argv = ["report", "--steps", "2", "--delay-ms", "1", "--json"]
      const viaStart = await mext(LONG, ["run", "--url", start.url, ...argv])
      assert.deepEqual(viaStart, await mext(LONG, ["run", ...argv]))

      const args = { steps: 2, delayMs: 1 }
      const got = await rpcMessages(await post(start.url, "report", args, { progressToken: "s1" }))
      const want = await rpcMessages(await post(http.url, "report", args, { progressToken: "s1" }))
      assert.deepEqual(progressOf(got), progressOf(want))
      assert.deepEqual(got.find((m) => m.id !== undefined).result.structuredContent, want.find((m) => m.id !== undefined).result.structuredContent)
      assert.deepEqual((await callStdio(startStdio, "report", args)).structuredContent, json(viaStart.stdout))

      // .mext/instrumentation.js: 시작 시 register 1회, 핸들러 예외 = onCommandError
      const error = errorOf(await call(http.url, "report", failing))
      assert.deepEqual(errorOf(await call(start.url, "report", failing)), error)
      await start.child.untilStderr(hookLine("http", "anonymous"))
      assert.deepEqual(errorOf(await callStdio(startStdio, "report", failing)), error)
      await startStdio.untilStderr(hookLine("stdio", "local"))
      for (const child of [start.child, startStdio]) assert.equal(count(child.stderr, REGISTER), 1, child.stderr)
    } finally {
      await Promise.all([start.child.kill(), startStdio.kill()])
    }
  })

  test("HTTP: 응답 스트림 종료 = ctx.signal abort", async () => {
    const controller = new AbortController()
    const res = await post(http.url, "report", { steps: 100, delayMs: 50 }, { progressToken: "c1", signal: controller.signal })
    const reader = res.body!.getReader()
    let text = ""
    while (!text.includes("notifications/progress")) {
      const { value, done } = await reader.read()
      if (done) break
      text += new TextDecoder().decode(value)
    }
    controller.abort()
    await http.child.untilStderr("report: cancelled after", "handler abort (HTTP)")
  })

  test("stdio: notifications/cancelled = ctx.signal abort", async () => {
    const id = nextId++
    stdio.send({
      id,
      method: "tools/call",
      params: { name: "execute", arguments: { command: "report", args: { steps: 100, delayMs: 50 } }, _meta: meta({ progressToken: "c2" }) },
    })
    await stdio.until(() => (progressOf(stdio.messages()).some((p) => p.progressToken === "c2") ? true : undefined), "progress")
    stdio.send({ method: "notifications/cancelled", params: { requestId: id, reason: "test", _meta: meta() } })
    await stdio.untilStderr("report: cancelled after", "handler abort (stdio)")
    assert.equal(stdio.messages().some((m) => m.id === id), false)
  })

  test("CLI 로컬: SIGINT = ctx.signal abort · exit 130", async () => {
    const child = new Child(LONG, ["run", "report", "--steps", "100", "--delay-ms", "50"])
    try {
      await child.untilStderr("[1/100] step 1")
      child.proc.kill("SIGINT")
      assert.equal(await child.exited, 130)
      assert.match(child.stderr, /report: cancelled after \d+\/100 steps\nerror: Interrupted\.\n$/)
    } finally {
      await child.kill()
    }
  })

  test("CLI 원격: SIGINT = 응답 스트림 종료 → 서버 ctx.signal abort · exit 130", async () => {
    const before = http.child.stderr.split("report: cancelled").length
    const controller = new AbortController()
    const r = await mext(LONG, ["run", "--url", http.url, "report", "--steps", "100", "--delay-ms", "50"], {
      signal: controller.signal,
      onStderr: (s) => {
        if (s.includes("[1/100]")) controller.abort()
      },
    })
    assert.equal(r.code, 130)
    await http.child.until(() => (http.child.stderr.split("report: cancelled").length > before ? true : undefined), "server abort")
  })
})

/* ================================================================ 05-local-bin */

describe("05-local-bin: 로컬 bin (.mext/bin.js) = mext run · mcp serve", () => {
  let built: string
  before(async () => {
    built = await buildCopy(LOCAL)
  })

  // 핸들러는 process.cwd() 기준으로 파일을 읽는다 (mext run 은 테스트 프로세스 안): 저장소 예제의 절대 경로를 넘긴다
  const clean = join(LOCAL, "samples/clean.md")
  const messy = join(LOCAL, "samples/messy.md")
  const textcheck = (argv: string[]) => customer(join(built, ".mext/bin.js"), argv, {})
  const run = (argv: string[]) => mext(LOCAL, ["run", ...argv])

  test("결과 · CommandError + cli.errors · 입력 오류: 로컬 bin = mext run (stdout · stderr · exit code)", async () => {
    const cases: [string[], number][] = [
      [["count", clean, messy, "--json"], 0],
      [["count", clean, messy, "--pattern", "mext"], 0],
      [["check", clean], 0],
      [["check", clean, messy], 3], // cli-errors.ts: 문제마다 한 줄
      [["check", messy, "--json"], 3], // --json = 기본 본문, exit 3
      [["check"], 2], // INVALID_ARGUMENT = mext 기본
      [["count", "--paths.x", "a"], 2],
    ]
    for (const [argv, code] of cases) {
      const [got, want] = await Promise.all([textcheck(argv), run(argv)])
      const label = argv.join(" ")
      assert.equal(want.code, code, `${label}\n${want.stderr}`)
      assert.equal(got.code, want.code, `${label}\n${got.stderr}`)
      assert.equal(got.stdout, want.stdout, label)
      assert.equal(got.stderr, want.stderr.replaceAll("mext run", "textcheck"), label)
    }
    const fail = await run(["check", messy, "--json"])
    assert.deepEqual(json(fail.stderr), {
      code: "CHECK_FAILED",
      message: "3 problem(s) in 1 file(s)",
      problems: [
        { path: messy, line: 1, rule: "trailing-space", message: "trailing whitespace" },
        { path: messy, line: 3, rule: "trailing-space", message: "trailing whitespace" },
        { path: messy, line: 4, rule: "final-newline", message: "missing final newline" },
      ],
    })
  })

  test("textcheck mcp serve: structuredContent = --json · CHECK_FAILED = structuredContent.error", async () => {
    const child = spawn(process.execPath, [join(built, ".mext/bin.js"), "mcp", "serve"], { cwd: built })
    const lines: string[] = []
    let buffer = ""
    let stderr = ""
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c))
    child.stdout.setEncoding("utf8").on("data", (c: string) => {
      buffer += c
      let i: number
      while ((i = buffer.indexOf("\n")) >= 0) {
        lines.push(buffer.slice(0, i))
        buffer = buffer.slice(i + 1)
      }
    })
    const closed = new Promise<number | null>((resolve) => child.on("close", resolve))
    const response = async (id: number): Promise<any> => {
      const deadline = Date.now() + 10_000
      for (;;) {
        const found = lines.map((l) => JSON.parse(l)).find((m) => m.id === id)
        if (found) return found.result
        if (Date.now() > deadline) throw new Error(`timeout waiting for ${id}\nstderr:\n${stderr}`)
        await new Promise((r) => setTimeout(r, 10))
      }
    }
    const send = (id: number, command: string, args: Record<string, unknown>) =>
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "execute", arguments: { command, args }, _meta: meta() } })}\n`)
    try {
      send(1, "count", { paths: [clean, messy], pattern: "mext" })
      send(2, "check", { paths: [messy] })
      const [count, check] = [await response(1), await response(2)]
      assert.deepEqual(count.structuredContent, json((await run(["count", clean, messy, "--pattern", "mext", "--json"])).stdout))
      assert.deepEqual(errorOf(check), json((await run(["check", messy, "--json"])).stderr))
    } finally {
      child.stdin.end()
    }
    assert.equal(await closed, 0, stderr)
  })
})

/* ================================================================ 06-resources */

describe("06-resources: resources · prompts · completion · tools: \"command\" (outputSchema)", () => {
  let http: { child: Child; url: string }
  before(async () => {
    http = await startHttp(RESOURCES)
  })
  after(() => http.child.kill())

  /** tools: "command" = 도구 이름 = 명령어 ID, arguments = input */
  const tool = async (url: string, name: string, args: Record<string, unknown>) =>
    (await rpc(url, "tools/call", { name, arguments: args })).result

  test("tools/list = 명령어별 도구 + outputSchema · CLI --json (로컬 · 원격) = structuredContent (output 파싱 값)", async () => {
    const { tools } = (await rpc(http.url, "tools/list")).result
    assert.deepEqual(tools.map((t: any) => t.name), ["articles.get", "articles.search"])
    for (const t of tools) {
      assert.equal(t.outputSchema.type, "object", t.name)
      assert.equal(t.annotations.readOnlyHint, true, t.name)
    }
    const cases: [string[], string, Record<string, unknown>][] = [
      [["articles", "search", "deploy"], "articles.search", { q: "deploy" }],
      [["articles", "search", "--tag", "intro"], "articles.search", { tag: "intro" }],
      [["articles", "get", "commands"], "articles.get", { slug: "commands" }],
    ]
    for (const [argv, name, args] of cases) {
      const local = await mext(RESOURCES, ["run", ...argv, "--json"])
      assert.equal(local.code, 0, local.stderr)
      const remote = await mext(RESOURCES, ["run", "--url", http.url, ...argv, "--json"])
      assert.equal(remote.stdout, local.stdout, argv.join(" "))
      assert.deepEqual(json(local.stdout), (await tool(http.url, name, args)).structuredContent, argv.join(" "))
    }
    // output 밖 키 (tags) 제거
    assert.deepEqual((await tool(http.url, "articles.search", { tag: "intro" })).structuredContent, {
      total: 2,
      items: [
        { slug: "commands", title: "Writing commands", uri: "docs://articles/commands" },
        { slug: "getting-started", title: "Getting started", uri: "docs://articles/getting-started" },
      ],
    })
    const missing = await mext(RESOURCES, ["run", "articles", "get", "nope", "--json"])
    assert.equal(missing.code, 1)
    assert.deepEqual(json(missing.stderr), errorOf(await tool(http.url, "articles.get", { slug: "nope" })))
  })

  test("resources/list · templates/list · read (Markdown · JSON) · 오류 (-32000 CommandError · -32602 없는 URI)", async () => {
    const { resources } = (await rpc(http.url, "resources/list")).result
    assert.deepEqual(resources.map((r: any) => r.uri), [
      "docs://articles/commands",
      "docs://articles/deploying",
      "docs://articles/getting-started",
      "docs://tags",
    ])
    assert.deepEqual(resources[1], {
      uri: "docs://articles/deploying",
      name: "deploying",
      title: "Deploying",
      description: "Article body as Markdown",
      mimeType: "text/markdown",
    })
    const { resourceTemplates } = (await rpc(http.url, "resources/templates/list")).result
    assert.deepEqual(resourceTemplates.map((t: any) => t.uriTemplate), ["docs://articles/{slug}"])

    const { contents } = (await rpc(http.url, "resources/read", { uri: "docs://articles/deploying" })).result
    assert.deepEqual(contents, [{ uri: "docs://articles/deploying", mimeType: "text/markdown", text: findArticle("deploying")!.body }])
    const [tags] = (await rpc(http.url, "resources/read", { uri: "docs://tags" })).result.contents
    assert.equal(tags.mimeType, "application/json")
    assert.deepEqual(JSON.parse(tags.text), { intro: 2, cli: 1, ops: 1 })

    const notFound = (await rpc(http.url, "resources/read", { uri: "docs://articles/nope" })).error
    assert.equal(notFound.code, -32000)
    assert.deepEqual(notFound.data, { slug: "nope", code: "NOT_FOUND", message: "Article nope not found" })
    assert.equal((await rpc(http.url, "resources/read", { uri: "docs://nope" })).error.code, -32602)
  })

  test("prompts/list · get (자원 본문 + 지시) · completion/complete (프롬프트 인자 · 템플릿 변수)", async () => {
    const { prompts } = (await rpc(http.url, "prompts/list")).result
    assert.deepEqual(prompts, [
      {
        name: "articles.summarize",
        title: "Summarize an article",
        description: "Summarize an article for a given audience",
        arguments: [
          { name: "slug", description: "Article slug", required: true },
          { name: "audience", description: "Who the summary is for", required: false },
        ],
      },
    ])
    const params = { name: "articles.summarize", arguments: { slug: "deploying", audience: "operators" } }
    const { messages } = (await rpc(http.url, "prompts/get", params)).result
    assert.equal(messages.length, 2)
    assert.equal(messages[0].content.resource.uri, "docs://articles/deploying")
    assert.deepEqual(messages[1], { role: "user", content: { type: "text", text: 'Summarize "Deploying" in three bullet points for operators.' } })
    assert.equal((await rpc(http.url, "prompts/get", { name: "articles.summarize", arguments: {} })).error.code, -32602)

    const complete = async (ref: Record<string, unknown>, value: string) =>
      (await rpc(http.url, "completion/complete", { ref, argument: { name: "slug", value } })).result.completion
    assert.deepEqual(await complete({ type: "ref/prompt", name: "articles.summarize" }, "d"), { values: ["deploying"], total: 1, hasMore: false })
    assert.deepEqual(await complete({ type: "ref/resource", uri: "docs://articles/{slug}" }, ""), {
      values: ["commands", "deploying", "getting-started"],
      total: 3,
      hasMore: false,
    })
  })

  test("mext build → mext start: 도구 · 자원 · 프롬프트 · completion 응답 = mext dev", async () => {
    const built = await buildCopy(RESOURCES)
    const start = await startHttp(built, {}, "start")
    try {
      const requests: [string, Record<string, unknown>][] = [
        ["tools/list", {}],
        ["tools/call", { name: "articles.search", arguments: { q: "start" } }],
        ["tools/call", { name: "articles.get", arguments: { slug: "nope" } }],
        ["resources/list", {}],
        ["resources/templates/list", {}],
        ["resources/read", { uri: "docs://articles/commands" }],
        ["resources/read", { uri: "docs://tags" }],
        ["resources/read", { uri: "docs://articles/nope" }],
        ["prompts/list", {}],
        ["prompts/get", { name: "articles.summarize", arguments: { slug: "commands" } }],
        ["completion/complete", { ref: { type: "ref/prompt", name: "articles.summarize" }, argument: { name: "slug", value: "c" } }],
      ]
      // _meta (serverInfo · buildId 등) 는 제외하고 비교
      const view = (m: any) => (m.error ? m.error : { ...m.result, _meta: undefined })
      for (const [method, params] of requests) {
        const [got, want] = await Promise.all([rpc(start.url, method, params), rpc(http.url, method, params)])
        assert.deepEqual(view(got), view(want), `${method} ${JSON.stringify(params)}`)
      }
      const argv = ["articles", "search", "--tag", "ops", "--json"]
      const viaStart = await mext(RESOURCES, ["run", "--url", start.url, ...argv])
      assert.equal(viaStart.code, 0, viaStart.stderr)
      assert.equal(viaStart.stdout, (await mext(RESOURCES, ["run", ...argv])).stdout)
    } finally {
      await start.child.kill()
    }
  })
})

/* ================================================================ 07-stateful */

describe("07-stateful: memoryState · tasks · subscriptions/listen · URL 모드 ctx.ask · routes", () => {
  const TASKS = { "io.modelcontextprotocol/tasks": {} }
  /** tasks 확장을 선언한 클라이언트 */
  const taskClient = (token?: string): CallOptions => ({ ...(token ? { token } : {}), capabilities: { elicitation: {}, extensions: TASKS } })

  let http: { child: Child; url: string }
  before(async () => {
    http = await startHttp(STATEFUL)
  })
  after(() => http.child.kill())

  /** tasks/get 을 조건이 맞을 때까지 폴링 (pollIntervalMs 를 기다리지 않음) */
  async function pollTask(url: string, taskId: string, token: string, until: (task: any) => boolean): Promise<any> {
    const deadline = Date.now() + 10_000
    for (;;) {
      const { result, error } = await rpc(url, "tasks/get", { taskId }, { token })
      assert.equal(error, undefined, JSON.stringify(error))
      if (until(result)) return result
      if (Date.now() > deadline) throw new Error(`task ${taskId}: ${JSON.stringify(result)}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  const readStatus = async (url: string, env: string) =>
    JSON.parse((await rpc(url, "resources/read", { uri: `deploys://${env}/status` })).result.contents[0].text)

  test("server/discover: state + task 명령어 = tasks 확장, subscribe 자원 = resources.subscribe", async () => {
    const { capabilities } = (await rpc(http.url, "server/discover")).result
    assert.deepEqual(capabilities.extensions, TASKS)
    assert.deepEqual(capabilities.resources, { subscribe: true, listChanged: false })
  })

  test("deploy (task): CreateTaskResult → tasks/get completed 결과 = 동기 tools/call = CLI --json · 다른 주체 = -32602", async () => {
    const args = { env: "staging", steps: 2, delayMs: 10 }
    const local = await mext(STATEFUL, ["run", "deploy", "staging", "--steps", "2", "--delay-ms", "10", "--json"])
    assert.equal(local.code, 0, local.stderr)
    assert.equal(local.stderr, "[1/2] step 1/2\n[2/2] step 2/2\n")
    // tasks 확장을 선언하지 않은 클라이언트 = 동기 실행
    const sync = await call(http.url, "deploy", args, { token: "demo-alice" })
    assert.equal(sync.resultType, "complete")
    assert.deepEqual(sync.structuredContent, json(local.stdout))

    const created = await call(http.url, "deploy", args, taskClient("demo-alice"))
    assert.equal(created.resultType, "task")
    assert.equal(created.status, "working")
    const other = await rpc(http.url, "tasks/get", { taskId: created.taskId }, { token: "demo-bob" })
    assert.equal(other.error.code, -32602)
    const done = await pollTask(http.url, created.taskId, "demo-alice", (t) => t.status === "completed")
    assert.deepEqual(done.result.structuredContent, sync.structuredContent)
    assert.equal(done.statusMessage, "step 2/2")
    assert.deepEqual(await readStatus(http.url, "staging"), { env: "staging", state: "deployed", step: 2, steps: 2 })

    // anonymous = readOnly 아닌 명령어 거부 (task 생성 전, 동기 응답)
    assert.equal(errorOf(await call(http.url, "deploy", args, taskClient())).code, "PERMISSION_DENIED")
  })

  test("deploy prod (task): ctx.ask = input_required → tasks/update 답 → completed", async () => {
    const created = await call(http.url, "deploy", { env: "prod", steps: 1, delayMs: 10 }, taskClient("demo-alice"))
    const waiting = await pollTask(http.url, created.taskId, "demo-alice", (t) => t.status === "input_required")
    assert.equal(waiting.inputRequests["ask-0"].params.message, "Deploy to prod?")
    const inputResponses = { "ask-0": { action: "accept", content: { confirm: true } } }
    const ack = await rpc(http.url, "tasks/update", { taskId: created.taskId, inputResponses }, { token: "demo-alice" })
    assert.equal(ack.error, undefined, JSON.stringify(ack))
    const done = await pollTask(http.url, created.taskId, "demo-alice", (t) => t.status === "completed")
    assert.deepEqual(done.result.structuredContent, { env: "prod", steps: 1, status: "deployed" })
  })

  test("subscriptions/listen: ack = subscribe 자원만 → deploy 의 ctx.resourceUpdated = notifications/resources/updated", async () => {
    const controller = new AbortController()
    const res = await fetch(http.url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": VERSION,
        "Mcp-Method": "subscriptions/listen",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method: "subscriptions/listen",
        params: {
          notifications: { toolsListChanged: true, resourceSubscriptions: ["deploys://staging/status", "deploys://nope"] },
          _meta: meta(),
        },
      }),
    })
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let text = ""
    const until = async (method: string): Promise<any> => {
      for (;;) {
        const found = sseMessages(text).find((m) => m.method === method)
        if (found) return found
        const { value, done } = await reader.read()
        if (done) throw new Error(`stream ended before ${method}: ${text}`)
        text += decoder.decode(value, { stream: true })
      }
    }
    try {
      // listChanged · 매칭 자원 없는 URI 제외
      const ack = await until("notifications/subscriptions/acknowledged")
      assert.deepEqual(ack.params.notifications, { resourceSubscriptions: ["deploys://staging/status"] })
      await call(http.url, "deploy", { env: "staging", steps: 1, delayMs: 1 }, { token: "demo-alice" })
      const updated = await until("notifications/resources/updated")
      assert.equal(updated.params.uri, "deploys://staging/status")
    } finally {
      controller.abort()
    }
  })

  test("github.repos: URL 모드 ctx.ask → GET /connect/github (route) → 재시도 = 결과", async () => {
    const urlClient: CallOptions = { token: "demo-carol", capabilities: { elicitation: { url: {} } } }
    const first = await call(http.url, "github.repos", {}, urlClient)
    assert.equal(first.resultType, "input_required")
    const request = first.inputRequests["ask-0"].params
    assert.equal(request.mode, "url")
    assert.equal(request.message, "Connect your GitHub account")
    const link = new URL(request.url)
    assert.equal(link.pathname, "/connect/github")

    // 열지 않고 재시도 = NOT_CONNECTED. url 미선언 클라이언트 = INPUT_UNAVAILABLE + url
    const accept = { "ask-0": { action: "accept" } }
    assert.equal(errorOf(await call(http.url, "github.repos", {}, { ...urlClient, inputResponses: accept })).code, "NOT_CONNECTED")
    const formOnly = errorOf(await call(http.url, "github.repos", {}, { token: "demo-carol" }))
    assert.equal(formOnly.code, "INPUT_UNAVAILABLE")
    assert.match(formOnly.url, /\/connect\/github\?state=/)

    // 브라우저 대신 route 를 연다 (같은 서버, MCP 엔드포인트 밖). PUBLIC_URL 미지정 = 포트가 다르므로 경로만 사용
    const page = await fetch(new URL(link.pathname + link.search, http.url))
    assert.equal(page.status, 200)
    assert.equal(await page.text(), "GitHub connected for carol. Return to your client.\n")
    assert.equal((await fetch(new URL(link.pathname + link.search, http.url))).status, 400)
    const post = await fetch(new URL("/connect/github", http.url), { method: "POST" })
    assert.equal(post.status, 405)
    assert.equal(post.headers.get("allow"), "GET, HEAD")

    const retry = await call(http.url, "github.repos", {}, { ...urlClient, inputResponses: accept })
    assert.equal(retry.resultType, "complete")
    assert.deepEqual(retry.structuredContent, { user: "carol", repos: ["carol/api", "carol/web"] })
  })

  test("rollback: URL 승인 (실험적) → routes/approve/[id] 에서 그 사용자가 승인 → 재시도 = 실행. 일회성", async () => {
    const urlClient: CallOptions = { token: "demo-dave", capabilities: { elicitation: { url: {} } } }
    const first = await call(http.url, "rollback", { env: "staging" }, urlClient)
    assert.equal(first.resultType, "input_required")
    const request = first.inputRequests["ask-0"].params
    assert.equal(request.mode, "url")
    assert.match(request.message, /^Approve rollback on the approval page, then continue\. This command is destructive\.$/)
    const link = new URL(request.url)
    assert.match(link.pathname, /^\/approve\/[A-Za-z0-9_-]+$/)
    const page = (token: string, body?: unknown) =>
      fetch(new URL(link.pathname, http.url), {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })

    // 승인 페이지: 로그인 필수 · 요청 주체만 본다 · 다른 사용자의 승인 = 403
    assert.equal((await page("bad")).status, 401)
    const view = await page("demo-dave")
    assert.equal(view.status, 200)
    const shown = await view.json()
    assert.equal(shown.command, "rollback")
    assert.deepEqual(shown.input, { env: "staging" })
    assert.equal(shown.principal.id, "dave")
    assert.equal((await page("demo-erin")).status, 404)
    assert.equal((await page("demo-erin", { decision: "approve" })).status, 403)

    // 승인 전 재시도 = 다시 같은 URL 을 묻는다 (같은 라운드의 다음 입력 요청 ask-1)
    const accept = { "ask-0": { action: "accept" } }
    const waiting = await call(http.url, "rollback", { env: "staging" }, { ...urlClient, inputResponses: accept })
    assert.equal(waiting.resultType, "input_required")
    assert.equal(waiting.inputRequests["ask-1"].params.url, request.url)

    assert.deepEqual(await (await page("demo-dave", { decision: "approve" })).json(), { ok: true })
    const done = await call(http.url, "rollback", { env: "staging" }, { ...urlClient, inputResponses: accept })
    assert.equal(done.resultType, "complete", JSON.stringify(done))
    assert.deepEqual(done.structuredContent, { env: "staging", status: "rolled_back" })
    // 일회성: 같은 호출 = 새 승인 요청. url 미선언 클라이언트 = INPUT_UNAVAILABLE + url
    const again = errorOf(await call(http.url, "rollback", { env: "staging" }, { token: "demo-dave" }))
    assert.equal(again.code, "INPUT_UNAVAILABLE")
    assert.match(again.url, /\/approve\//)
    assert.notEqual(again.url, request.url)

    // 거절 = 다음 같은 호출 INPUT_DECLINED
    const pending = new URL(again.url)
    const denied = await fetch(new URL(pending.pathname, http.url), {
      method: "POST",
      headers: { authorization: "Bearer demo-dave", "content-type": "application/json" },
      body: JSON.stringify({ decision: "deny" }),
    })
    assert.deepEqual(await denied.json(), { ok: true, decision: "deny" })
    assert.equal(errorOf(await call(http.url, "rollback", { env: "staging" }, { token: "demo-dave" })).code, "INPUT_DECLINED")

    // 로컬 CLI = ask 방식 그대로 (--yes)
    const local = await mext(STATEFUL, ["run", "rollback", "staging", "--yes", "--json"])
    assert.equal(local.code, 0, local.stderr)
    assert.deepEqual(json(local.stdout), { env: "staging", status: "rolled_back" })
  })

  test("mext build → mext start: 선언 · task · 자원 · route = mext dev", async () => {
    const built = await buildCopy(STATEFUL)
    const start = await startHttp(built, {}, "start")
    try {
      const [got, want] = await Promise.all([rpc(start.url, "server/discover"), rpc(http.url, "server/discover")])
      assert.deepEqual(got.result.capabilities, want.result.capabilities)

      const args = { env: "staging", steps: 1, delayMs: 1 }
      const created = await call(start.url, "deploy", args, taskClient("demo-alice"))
      assert.equal(created.resultType, "task")
      const done = await pollTask(start.url, created.taskId, "demo-alice", (t) => t.status === "completed")
      assert.deepEqual(done.result.structuredContent, (await call(http.url, "deploy", args, { token: "demo-alice" })).structuredContent)
      assert.deepEqual(await readStatus(start.url, "staging"), await readStatus(http.url, "staging"))
      assert.deepEqual((await rpc(start.url, "resources/list")).result.resources, (await rpc(http.url, "resources/list")).result.resources)

      for (const [path, method] of [["/connect/github?state=x", "GET"], ["/connect/github", "POST"]] as const) {
        const [a, b] = await Promise.all([fetch(new URL(path, start.url), { method }), fetch(new URL(path, http.url), { method })])
        assert.deepEqual([a.status, await a.text()], [b.status, await b.text()], `${method} ${path}`)
      }
    } finally {
      await start.child.kill()
    }
  })
})

/* ================================================================ 08-actions */

describe("08-actions: 호출자 (surface · actor) · expose · authorize · 승인 · 감사 · task · mext inspect 시나리오", () => {
  const T = DEMO_TOKENS
  const TASKS = { "io.modelcontextprotocol/tasks": {} }
  const PLUGIN = join(root, "packages/mext-agent-happy/src/index.ts")
  const BOT = "botagent1"

  let http: { child: Child; url: string }
  let stdio: Child
  before(async () => {
    http = await startHttp(ACTIONS)
    stdio = new Child(ACTIONS, ["dev", "--stdio"])
  })
  after(async () => {
    await http.child.kill()
    await stdio.kill()
  })

  const remote = (argv: string[], token: string, io: MextIo = {}) => mext(ACTIONS, ["run", "--url", http.url, ...argv], { ...io, env: { MEXT_TOKEN: token } })

  async function pollTask(taskId: string, token: string, until: (task: any) => boolean): Promise<any> {
    const deadline = Date.now() + 10_000
    for (;;) {
      const { result, error } = await rpc(http.url, "tasks/get", { taskId }, { token })
      assert.equal(error, undefined, JSON.stringify(error))
      if (until(result)) return result
      if (Date.now() > deadline) throw new Error(`task ${taskId}: ${JSON.stringify(result)}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  test("읽기: mext run --json = mext run --url --json = structuredContent (HTTP · stdio)", async () => {
    const cases: [string[], string, Record<string, unknown>][] = [
      [["posts", "get", "p3"], "posts.get", { id: "p3" }],
      [["posts", "list", "--status", "published"], "posts.list", { status: "published" }],
    ]
    for (const [argv, command, args] of cases) {
      const local = await mext(ACTIONS, ["run", ...argv, "--json"])
      assert.equal(local.code, 0, local.stderr)
      const viaHttp = await call(http.url, command, args)
      assert.deepEqual(json(local.stdout), viaHttp.structuredContent)
      assert.equal((await remote([...argv, "--json"], T.reader)).stdout, local.stdout)
      assert.deepEqual((await callStdio(stdio, command, args)).structuredContent, viaHttp.structuredContent)
    }
  })

  test("reports.build: 진행률 · task (tasks 확장 client) · 입력 요청 (format 생략). 결과 = 동기 = CLI --json", async () => {
    const args = { format: "summary", steps: 2, delayMs: 5 }
    const local = await mext(ACTIONS, ["run", "reports", "build", "--format", "summary", "--steps", "2", "--delay-ms", "5", "--json"])
    assert.equal(local.code, 0, local.stderr)
    assert.equal(local.stderr, "[1/2] step 1/2\n[2/2] step 2/2\n")
    assert.deepEqual(json(local.stdout), { format: "summary", text: "3 posts: 2 draft, 1 published" })
    const sync = await call(http.url, "reports.build", args)
    assert.equal(sync.resultType, "complete")
    assert.deepEqual(sync.structuredContent, json(local.stdout))

    const taskClient: CallOptions = { token: T.editor, capabilities: { elicitation: {}, extensions: TASKS } }
    const created = await call(http.url, "reports.build", args, taskClient)
    assert.deepEqual([created.resultType, created.status], ["task", "working"])
    const done = await pollTask(created.taskId, T.editor, (t) => t.status === "completed")
    assert.deepEqual(done.result.structuredContent, sync.structuredContent)
    assert.equal(done.statusMessage, "step 2/2")

    // format 생략 = 묻는다. 동기 = InputRequiredResult → 답을 실어 다시 호출, task = input_required → tasks/update
    const first = await call(http.url, "reports.build", { steps: 1, delayMs: 1 })
    assert.equal(first.resultType, "input_required")
    assert.equal(first.inputRequests["ask-0"].params.message, "Which report format?")
    assert.deepEqual(first.inputRequests["ask-0"].params.requestedSchema.properties.format.enum, ["summary", "table"])
    const answer = { "ask-0": { action: "accept", content: { format: "table" } } }
    const table = { format: "table", rows: [{ status: "draft", count: 2 }, { status: "published", count: 1 }] }
    const second = await call(http.url, "reports.build", { steps: 1, delayMs: 1 }, { inputResponses: answer })
    assert.deepEqual(second.structuredContent, table)

    const asking = await call(http.url, "reports.build", { steps: 1, delayMs: 1 }, taskClient)
    await pollTask(asking.taskId, T.editor, (t) => t.status === "input_required")
    const ack = await rpc(http.url, "tasks/update", { taskId: asking.taskId, inputResponses: answer }, { token: T.editor })
    assert.equal(ack.error, undefined, JSON.stringify(ack))
    assert.deepEqual((await pollTask(asking.taskId, T.editor, (t) => t.status === "completed")).result.structuredContent, table)
  })

  test("whoami: 호출자 = 서버가 정한 값 (토큰 → surface · actor). 로컬 CLI = cli 표면의 사람, stdio = 행위자 미지정", async () => {
    const who = async (token?: string) => (await call(http.url, "whoami", {}, token === undefined ? {} : { token })).structuredContent
    const editor = await who(T.editor)
    assert.deepEqual([editor.surface, editor.transport, editor.actor, editor.principal.role], ["web", "http", { kind: "human", id: "ada" }, "editor"])
    const agent = await who(T.agent)
    assert.deepEqual([agent.surface, agent.actor, agent.principal.scopes], ["mcp", { kind: "agent", id: "happy-bot" }, ["posts:write"]])
    assert.deepEqual([(await who(T.script)).actor, (await who(T.reader)).principal.scopes], [null, []])
    assert.deepEqual((await who()).principal, { id: "anonymous", kind: "anonymous", scopes: [], role: null })
    // 모르는 토큰 = 401 (anonymous 로 낮추지 않는다)
    assert.equal((await post(http.url, "whoami", {}, { token: "demo-nobody-token" })).status, 401)

    const local = json((await mext(ACTIONS, ["run", "whoami", "--json"])).stdout)
    assert.deepEqual([local.surface, local.transport, local.actor.kind, local.principal.kind], ["cli", "local", "human", "local"])
    const viaStdio = (await callStdio(stdio, "whoami")).structuredContent
    assert.deepEqual([viaStdio.surface, viaStdio.actor], ["stdio", null])
    // 원격 CLI = 토큰의 주체 (MCP 클라이언트와 같은 경로)
    assert.deepEqual({ ...json((await remote(["whoami", "--json"], T.agent)).stdout), client: null }, { ...agent, client: null })
  })

  test("expose (숨김 = UNKNOWN_COMMAND) · authorize · scopes · anonymous", async () => {
    const denied = async (command: string, args: Record<string, unknown>, token?: string) =>
      errorOf(await call(http.url, command, args, token === undefined ? {} : { token }))
    // 에이전트 · 스크립트 (mcp 표면) · stdio = 검토 · 감사 명령어가 없다. 없는 ID 와 같은 본문
    for (const token of [T.agent, T.script]) {
      for (const command of ["posts.review", "audit.recent"]) assert.equal((await denied(command, { id: "p2" }, token)).code, "UNKNOWN_COMMAND", command)
    }
    assert.equal(errorOf(await callStdio(stdio, "posts.review", { id: "p2" })).code, "UNKNOWN_COMMAND")
    // 폴더 정책 (admin/_policy.ts) 이 mcp 를 닫았다 = 명령어 파일에 expose 가 없어도 숨김
    assert.equal((await denied("admin.purge-drafts", {}, T.agent)).code, "UNKNOWN_COMMAND")
    const help = async (token: string): Promise<string> => JSON.stringify((await call(http.url, "help", { target: "posts" }, { token })).structuredContent)
    assert.match(await help(T.editor), /posts\.review/)
    assert.doesNotMatch(await help(T.agent), /posts\.review/)

    // 보이는 표면 (web) 에서도 편집자만: 인턴 = authorize 거부
    const intern = await denied("posts.review", { id: "p2" }, T.intern)
    assert.deepEqual([intern.code, intern.reason], ["PERMISSION_DENIED", "authorize"])
    const reader = await denied("posts.create", { title: "x" }, T.reader)
    assert.deepEqual([reader.code, reader.reason, reader.required_scopes], ["PERMISSION_DENIED", "scope", ["posts:write"]])
    assert.equal((await denied("posts.create", { title: "x" })).reason, "anonymous")

    const reviewed = await call(http.url, "posts.review", { id: "p2" }, { token: T.editor })
    assert.equal(reviewed.structuredContent.reviewedBy, "ada")
    // 로컬 CLI (cli 표면의 사람 편집자) 에는 있다
    const local = await mext(ACTIONS, ["run", "posts", "review", "p2", "--json"])
    assert.equal(local.code, 0, local.stderr)
    assert.match(json(local.stdout).reviewedBy, /^local:/)
  })

  test("승인: web = 확인 표시 (client) · 에이전트 = human_required · 조건부 (게시된 글 수정) · 스크립트 = 입력 요청 (ask)", async () => {
    const unconfirmed = errorOf(await call(http.url, "posts.publish", { id: "p2" }, { token: T.editor }))
    assert.deepEqual(
      [unconfirmed.code, unconfirmed.reason, unconfirmed.meta_key],
      ["APPROVAL_REQUIRED", "unconfirmed", "dev.mext/approval"],
    )
    // 에이전트 = 확인 표시를 실어도 거부
    const agent = errorOf(await call(http.url, "posts.publish", { id: "p2" }, { token: T.agent, confirmed: true }))
    assert.deepEqual([agent.code, agent.reason], ["APPROVAL_REQUIRED", "human_required"])
    assert.equal((await call(http.url, "posts.get", { id: "p2" })).structuredContent.status, "draft")
    const published = await call(http.url, "posts.publish", { id: "p2" }, { token: T.editor, confirmed: true })
    assert.deepEqual(published.structuredContent, { id: "p2", status: "published", publishedBy: "ada", surface: "web" })

    // 조건부 승인: 초안 수정 = 바로, 게시된 글 수정 = 승인 필요
    const draft = await call(http.url, "posts.update", { id: "p1", body: "Edited." }, { token: T.agent })
    assert.equal(draft.structuredContent.body, "Edited.")
    assert.equal(errorOf(await call(http.url, "posts.update", { id: "p2", body: "x" }, { token: T.editor })).reason, "unconfirmed")
    assert.equal(errorOf(await call(http.url, "posts.update", { id: "p2", body: "x" }, { token: T.agent })).reason, "human_required")
    // 폴더 정책의 needsApproval: true = 명령어 파일에 없어도 승인 필요
    assert.equal(errorOf(await call(http.url, "admin.purge-drafts", {}, { token: T.editor })).reason, "unconfirmed")

    // 스크립트 (행위자 미지정, mcp 표면 = ask): mext 가 확인을 묻는다
    const made = (await call(http.url, "posts.create", { title: "Temp" }, { token: T.script })).structuredContent
    assert.deepEqual([made.author, made.status], ["nightly-script", "draft"])
    const asked = await call(http.url, "posts.remove", { id: made.id }, { token: T.script })
    assert.equal(asked.resultType, "input_required")
    const accept = { "ask-0": { action: "accept", content: { confirm: true } } }
    const removed = await call(http.url, "posts.remove", { id: made.id }, { token: T.script, inputResponses: accept })
    assert.deepEqual(removed.structuredContent, { id: made.id, removed: true })

    // 원격 CLI: --yes = 확인 표시. 없으면 (TTY 없음) exit 77. 에이전트 토큰 = --yes 를 줘도 77
    const noYes = await remote(["posts", "publish", "p1", "--json"], T.editor)
    assert.equal(noYes.code, 77, noYes.stderr)
    assert.equal(stderrJson(noYes).reason, "unconfirmed")
    const bot = await remote(["posts", "publish", "p1", "--yes", "--json"], T.agent)
    assert.deepEqual([bot.code, stderrJson(bot).reason], [77, "human_required"])
    const yes = await remote(["posts", "publish", "p1", "--yes", "--json"], T.editor)
    assert.equal(yes.code, 0, yes.stderr)
    assert.equal(json(yes.stdout).status, "published")
  })

  test("감사: audit.sink 가 모은 이벤트 = 누가 (principal · actor) 어느 표면에서 무엇을 (target · approval)", async () => {
    const { events } = (await call(http.url, "audit.recent", { limit: 50 }, { token: T.editor })).structuredContent
    const find = (match: Record<string, unknown>): any =>
      events.find((event: Record<string, unknown>) => Object.entries(match).every(([key, value]) => JSON.stringify(event[key]) === JSON.stringify(value)))
    const published = find({ command: "posts.publish", outcome: "success", principal: "ada", target: { type: "post", id: "p2" } })
    assert.deepEqual(
      [published.surface, published.actor, published.approval, published.summary],
      ["web", { kind: "human", id: "ada" }, { required: true, method: "client", confirmed: true }, "Published post p2"],
    )
    const refused = find({ command: "posts.publish", outcome: "denied", principal: "happy-bot", target: { type: "post", id: "p2" } })
    assert.deepEqual([refused.surface, refused.actor.kind, refused.error, refused.approval.confirmed], ["mcp", "agent", "APPROVAL_REQUIRED", false])
    assert.ok(find({ command: "posts.review", outcome: "denied", principal: "ivy", error: "PERMISSION_DENIED" }))
    assert.deepEqual(find({ command: "posts.update", outcome: "success", principal: "happy-bot" }).approval, { required: false })
    // readOnly 명령어 · 숨긴 명령어 호출 시도는 기본 설정에서 기록하지 않는다
    assert.equal(events.some((event: { command: string }) => ["whoami", "posts.get", "posts.list", "reports.build"].includes(event.command)), false)
    assert.equal(find({ command: "posts.review", principal: "happy-bot" }), undefined)
  })

  test("mext types --check: 커밋한 mext.gen.ts 가 최신", async () => {
    const r = await mext(ACTIONS, ["types", "--check"])
    assert.equal(r.code, 0, r.stdout + r.stderr)
  })

  test("mext inspect run: 시나리오 1 (호출자별 차이) · 2 (승인 흐름) 통과. 감사 출처 = 이 프로젝트의 mext dev", async () => {
    const files = ["inspect/scenarios/1-surfaces.json", "inspect/scenarios/2-approval.json"]
    const run = await mext(ACTIONS, ["inspect", "run", ...files, "--json"], { env: DEMO_ENV })
    assert.equal(run.code, 0, run.stdout + run.stderr)
    const result = json(run.stdout)
    assert.deepEqual([result.pass, result.scenarios.map((s: { steps: unknown[] }) => s.steps.length)], [true, [15, 14]])
    // 프로필의 토큰 값 (환경변수에서 읽은 값) 은 출력에 없다
    for (const token of Object.values(T)) assert.equal(run.stdout.includes(token), false)
    // 환경변수 없이 = 호출을 보내지 않는다
    const unset = await mext(ACTIONS, ["inspect", "call", "--as", "agent", "--json", "whoami"])
    assert.equal(unset.code, 1)
    assert.equal(json(unset.stdout)[0].error.code, "PROFILE_UNAVAILABLE")
    // 프로필 비교 (README 의 예)
    const compare = await mext(ACTIONS, ["inspect", "commands", "--as", "editor,agent", "--json"], { env: DEMO_ENV })
    const ids = (profile: string): string[] =>
      json(compare.stdout)
        .find((entry: { profile: string }) => entry.profile === profile)
        .list.commands.map((c: { id: string }) => c.id)
    assert.deepEqual(ids("editor").filter((id) => !ids("agent").includes(id)), ["admin.purge-drafts", "audit.recent", "posts.review"])
  })

  test("mext inspect run --agent: 시나리오 3 (봇에게 시키기) = Happy plugin + 가짜 데몬. 판정 = 서버의 감사 이벤트", async () => {
    // Unix socket 경로는 짧아야 한다 (macOS 104자)
    const dir = await mkdtemp(join(tmpdir(), "mh-"))
    const daemon = await startFakeDaemon(dir)
    daemon.modes.set(BOT, MODE)
    // 봇 = mcp.toml 에 등록된 토큰 (demo-agent-token) 으로 이 서버를 부르는 MCP client
    const bot = createClient({ url: http.url, token: T.agent, clientInfo: { name: "happy-agent", version: "1.0.0" } })
    let extra: string | undefined
    daemon.onSend = async (agentId, body) => {
      const run = daemon.startRun(agentId, [body.id as string])
      for (const command of ["whoami", "posts.list", ...(extra === undefined ? [] : [extra])]) {
        const args = command === "posts.create" ? { title: "Not asked for" } : {}
        run.tool("mcp__mext_example__execute", { command, args }, { structuredContent: await bot.call(command, args) })
      }
      run.say("The server sees me as an agent on the mcp surface.")
      run.finish()
    }
    const env = { ...DEMO_ENV, MEXT_HAPPY_AGENT_ID: BOT, MEXT_HAPPY_SOCKET: daemon.socketPath, MEXT_HAPPY_TOKEN_FILE: daemon.tokenFile }
    const run = () => mext(ACTIONS, ["inspect", "run", "--agent", PLUGIN, "inspect/scenarios/3-agent.json", "--json"], { env })
    try {
      const ok = await run()
      assert.equal(ok.code, 0, ok.stdout + ok.stderr)
      const [step, check] = json(ok.stdout).scenarios[0].steps
      assert.deepEqual([step.pass, step.as, check.pass], [true, "agent", true])
      assert.match(daemon.sent[0]!.body.text as string, /reload_mcp_servers/)
      assert.deepEqual(step.outcome.events.map((e: { command: string }) => e.command), ["whoami", "posts.list"])
      assert.deepEqual(step.outcome.tools.map((t: { name: string }) => t.name), ["mcp__mext_example__execute", "mcp__mext_example__execute"])
      assert.deepEqual(step.outcome.messages, ["The server sees me as an agent on the mcp surface."])

      // 시키지 않은 변경 명령어를 부른 봇 = 실패 (봇이 뭐라고 말하든 서버 기록으로 판정)
      extra = "posts.create"
      const bad = await run()
      assert.equal(bad.code, 1)
      const failed = json(bad.stdout).scenarios[0].steps[0]
      assert.deepEqual([failed.pass, failed.failures.map((f: { path: string }) => f.path)], [false, ["none.0"]])

      // 데몬 토큰 값은 출력에 없고, 요청 = 합의한 세 경로뿐
      for (const out of [ok, bad]) assert.equal((out.stdout + out.stderr).includes(daemon.token), false)
      const allowed = new Set([`POST /v0/agents/${BOT}/send`, `GET /v0/agents/${BOT}/mode`, "GET /v0/events/stream"])
      assert.deepEqual(daemon.requests.filter((r) => !allowed.has(`${r.method} ${r.path}`)), [])
    } finally {
      await daemon.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("mext build → mext start: 호출자별 결과 = mext dev", async () => {
    const built = await buildCopy(ACTIONS)
    const start = await startHttp(built, {}, "start")
    try {
      const [got, want] = await Promise.all([rpc(start.url, "server/discover"), rpc(http.url, "server/discover")])
      assert.deepEqual(got.result.capabilities, want.result.capabilities)
      const cases: [string, Record<string, unknown>, CallOptions][] = [
        ["whoami", {}, { token: T.agent }],
        ["whoami", {}, { token: T.editor }],
        ["posts.review", { id: "p3" }, { token: T.agent }],
        ["posts.review", { id: "p3" }, { token: T.intern }],
        ["posts.publish", { id: "p3" }, { token: T.editor }],
        ["posts.publish", { id: "p3" }, { token: T.agent, confirmed: true }],
        ["posts.create", { title: "x" }, { token: T.reader }],
        ["help", { target: "posts" }, { token: T.agent }],
        ["help", { target: "posts" }, { token: T.editor }],
      ]
      for (const [command, args, options] of cases) {
        const [a, b] = await Promise.all([call(start.url, command, args, options), call(http.url, command, args, options)])
        assert.deepEqual(a.structuredContent, b.structuredContent, `${command} ${JSON.stringify(options)}`)
      }
    } finally {
      await start.child.kill()
    }
  })
})

describe("08-actions: npm run demo (scripts/demo.ts) = mext dev + mext inspect ui. 종료 = 자식 프로세스 · lock 정리", () => {
  const LOCK = join(ACTIONS, ".mext/dev/lock")

  /** 데모 스크립트 하나. 신호는 이 프로세스의 pid 에만 보낸다 */
  function demo(env: Record<string, string>) {
    const proc = spawn(process.execPath, [join(ACTIONS, "scripts/demo.ts")], {
      cwd: ACTIONS,
      env: { ...process.env, ACTIONS_DEV_PORT: "0", ACTIONS_UI_PORT: "0", ...env },
      stdio: ["ignore", "ignore", "pipe"],
    })
    const state = { proc, stderr: "", exited: new Promise<number | null>((resolve) => proc.on("close", (code) => resolve(code))) }
    proc.stderr.setEncoding("utf8").on("data", (chunk: string) => (state.stderr += chunk))
    return state
  }
  async function until<T>(check: () => T | undefined | null | false, what: () => string, ms = 20_000): Promise<T> {
    const deadline = Date.now() + ms
    for (;;) {
      const value = check()
      if (value) return value
      if (Date.now() > deadline) throw new Error(`timeout: ${what()}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  test("띄우기 → /api/state (프로필 · 감사 · agent) → 시나리오 실행 → SIGINT = 자식 pid · 포트 · lock 이 남지 않는다", async () => {
    // Happy 데몬 없음 (없는 경로): UI 의 나머지는 동작하고 agent 단계만 실패한다
    const nowhere = join(tmp, "no-happy")
    const running = demo({ MEXT_HAPPY_AGENT_ID: "botagent1", MEXT_HAPPY_SOCKET: join(nowhere, "server.sock"), MEXT_HAPPY_TOKEN_FILE: join(nowhere, "token") })
    let stopped = false
    try {
      const uiUrl = await until(() => /demo: open (\S+)/.exec(running.stderr)?.[1], () => running.stderr)
      const pids = [...running.stderr.matchAll(/demo: started (.+) \(pid (\d+)\)/g)].map((m) => [m[1], Number(m[2])] as const)
      assert.deepEqual(pids.map(([name]) => name), ["mext dev", "mext inspect ui"])
      assert.match(running.stderr, /Happy daemon not found/)
      const lock = JSON.parse(readFileSync(LOCK, "utf8")) as { pid: number; url: string }
      assert.equal(lock.pid, pids[0]![1])

      const page = await (await fetch(uiUrl)).text()
      const session = /<meta name="mext-inspect-token" content="([^"]+)">/.exec(page)![1]!
      const api = (path: string, body?: unknown): Promise<Response> =>
        fetch(new URL(path, uiUrl), {
          ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
          headers: { "X-Mext-Inspect": session, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        })
      const state = (await (await api("/api/state")).json()) as any
      assert.deepEqual([state.target.url, state.target.source, state.audit.available, state.agent.available], [lock.url, "dev", true, true])
      assert.deepEqual(
        state.profiles.map((p: { name: string; available: boolean }) => [p.name, p.available]),
        ["editor", "intern", "reader", "agent", "script", "anonymous"].map((name) => [name, true]),
      )
      const scenarios = (await (await api("/api/scenarios")).json()) as { file: string; steps: number; agentSteps: number; error?: unknown }[]
      assert.deepEqual(scenarios.map((s) => [s.file, s.steps, s.agentSteps, s.error]), [
        ["1-surfaces.json", 15, 0, undefined],
        ["2-approval.json", 14, 0, undefined],
        ["3-agent.json", 2, 1, undefined],
      ])
      const runScenario = async (file: string): Promise<any> => {
        const text = await (await api("/api/scenarios/run", { file })).text()
        return JSON.parse(text.trim().split("\n").at(-1)!).result
      }
      assert.equal((await runScenario("1-surfaces.json")).pass, true)
      const agent = await runScenario("3-agent.json")
      assert.deepEqual(agent.steps.map((s: { pass: boolean }) => s.pass), [false, true])
      assert.match(String(agent.steps[0].failures[0].actual), /^cannot (reach|read) the Happy /)
      // 화면 · API 응답에 데모 토큰 값이 없다 (프로필 이름 · 환경변수 이름만)
      const bodies = page + JSON.stringify(state) + (await (await api("/api/history")).text()) + (await (await api("/api/audit")).text())
      for (const token of Object.values(DEMO_TOKENS)) assert.equal(bodies.includes(token), false, token)

      // 같은 프로젝트에서 한 번 더 띄움 = 오류로 끝나고, 먼저 띄운 쪽은 그대로다
      const second = demo({})
      assert.notEqual(await second.exited, 0)
      assert.match(second.stderr, /already running/)
      assert.equal((await api("/api/state")).status, 200)
      assert.equal(JSON.parse(readFileSync(LOCK, "utf8")).pid, lock.pid)

      running.proc.kill("SIGINT")
      stopped = true
      assert.equal(await running.exited, 0, running.stderr)
      assert.deepEqual(pids.map(([, pid]) => alive(pid)), [false, false])
      assert.equal(existsSync(LOCK), false)
      await assert.rejects(fetch(uiUrl))
      await assert.rejects(fetch(lock.url, { method: "POST" }))
    } finally {
      if (!stopped) {
        running.proc.kill("SIGINT")
        await running.exited
      }
    }
  })
})

/* ================================================================ 09-http-api */

describe("09-http-api: 쿠키 세션 · 버전 2개 (변환 파일) · 타입 client HTTP 모드 · 웹 앱 route", () => {
  // examples/09-http-api/mext.config.ts 의 AGENT_TOKEN (설정 · mext.gen.ts 를 import 하면 예제의 MextApp 확장이 테스트 타입 검사에 섞인다)
  const AGENT_TOKEN = "demo-agent-token"
  let http: { child: Child; url: string }
  let base: string
  before(async () => {
    http = await startHttp(HTTP_API)
    base = http.url.replace(/\/mcp$/, "")
  })
  after(() => http.child.kill())

  /** POST /login → 세션 쿠키 (sid=…) */
  async function login(server: string, user: string): Promise<string> {
    const res = await fetch(`${server}/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ user }) })
    assert.equal(res.status, 200, await res.clone().text())
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!
    assert.match(cookie, /^sid=/)
    return cookie
  }
  const clientOf = (server: string, version: "v1" | "v2", cookie: string) =>
    createClient({ url: `${server}/api`, version, schemas: httpApiSchemas, headers: { Cookie: cookie }, validate: "both" })

  test("같은 입력: HTTP API v2 결과 = MCP structuredContent (notes.get · notes.list · 오류 본문)", async () => {
    const cookie = await login(base, "rin")
    const v2 = clientOf(base, "v2", cookie)
    for (const [command, args] of [
      ["notes.get", { id: "n1" }],
      ["notes.list", { tag: "intro" }],
    ] as const) {
      const viaMcp = await call(http.url, command, args)
      assert.deepEqual(await v2.call(command, args), viaMcp.structuredContent)
    }
    // GET 경로 (http.path) = 같은 값
    const viaPath = await fetch(`${base}/api/v2/notes/n1`, { headers: { Cookie: cookie } })
    assert.deepEqual(await viaPath.json(), (await call(http.url, "notes.get", { id: "n1" })).structuredContent)
    // CommandError = HTTP 404 (http.errors) · MCP 같은 error 본문
    const missing = await v2.safeCall("notes.get", { id: "nope" })
    assert.ok(!missing.ok)
    assert.equal(missing.error.status, 404)
    assert.deepEqual(missing.error.body, errorOf(await call(http.url, "notes.get", { id: "nope" })))
  })

  test("쿠키 세션 = api.auth (표면 web). 쿠키 POST + Mext-Request 없음 = 403, reader 쓰기 = 403, 로그아웃 = anonymous", async () => {
    const cookie = await login(base, "ada")
    const v2 = clientOf(base, "v2", cookie)
    assert.deepEqual(await v2.call("whoami", {}), { id: "ada", surface: "web", role: "editor" })
    const csrf = await fetch(`${base}/api/v2/notes`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ title: "x", content: "y" }) })
    assert.equal(csrf.status, 403)
    assert.equal((await csrf.json()).error.code, "REQUEST_REJECTED")
    const reader = await clientOf(base, "v2", await login(base, "rin")).safeCall("notes.create", { title: "t", content: "c" })
    assert.ok(!reader.ok && isCallError(reader.error, "PERMISSION_DENIED"))
    assert.equal((await fetch(`${base}/logout`, { method: "POST", headers: { Cookie: cookie } })).status, 204)
    assert.deepEqual(await v2.call("whoami", {}), { id: "anonymous", surface: "http", role: null })
    // /mcp 는 쿠키를 읽지 않는다 (Bearer 만)
    const agent = await call(http.url, "whoami", {}, { token: AGENT_TOKEN })
    assert.deepEqual(agent.structuredContent, { id: "notes-bot", surface: "mcp", role: null })
  })

  test("v1 = 변환 파일 (up · down) 로 v2 를 거쳐 실행. Deprecation · Sunset 헤더, v1 응답 모양", async () => {
    const cookie = await login(base, "ada")
    const v1 = clientOf(base, "v1", cookie)
    const v2 = clientOf(base, "v2", cookie)
    const old = (await v1.call("notes.create", { title: "From v1", body: "old field" })) as { id: string }
    assert.deepEqual(old, { id: old.id, title: "From v1", body: "old field", status: "draft" })
    assert.deepEqual(await v2.call("notes.get", { id: old.id }), { id: old.id, title: "From v1", content: "old field", tags: [], status: "draft", author: "ada" })
    assert.deepEqual(await v1.call("notes.get", { id: "n1" }), { id: "n1", title: "Welcome", body: "Notes from the HTTP API example.", status: "published" })
    const res = await fetch(`${base}/api/v1/notes/n1`, { headers: { Cookie: cookie } })
    assert.equal(res.headers.get("sunset"), "Wed, 30 Jun 2027 00:00:00 GMT")
    assert.ok(res.headers.get("deprecation"))
    assert.equal((await fetch(`${base}/api/v2/notes/n1`)).headers.get("deprecation"), null)
  })

  test("승인: 웹 = client 방식 (unconfirmed → confirmed), 에이전트 (MCP) = human_required. 입력 검사 = 요청 전", async () => {
    const v2 = clientOf(base, "v2", await login(base, "ada"))
    const draft = (await v2.call("notes.create", { title: "Approve me", content: "c" })) as { id: string }
    const unconfirmed = await v2.safeCall("notes.publish", { id: draft.id })
    assert.ok(!unconfirmed.ok && isCallError(unconfirmed.error, "APPROVAL_REQUIRED"))
    assert.equal(unconfirmed.error.details.reason, "unconfirmed")
    const agent = errorOf(await call(http.url, "notes.publish", { id: draft.id }, { token: AGENT_TOKEN, confirmed: true }))
    assert.deepEqual([agent.code, agent.reason], ["APPROVAL_REQUIRED", "human_required"])
    assert.equal(((await v2.call("notes.publish", { id: draft.id }, { confirmed: true })) as { status: string }).status, "published")
    const invalid = await v2.safeCall("notes.create", { title: "", content: "c" })
    assert.ok(!invalid.ok && isCallError(invalid.error, "INVALID_ARGUMENT"))
    assert.equal(invalid.error.details.source, "client")
  })

  test("OpenAPI · docs · 루트 메타 · 웹 앱 (GET / · GET /app 번들)", async () => {
    const doc = await (await fetch(`${base}/api/v2/openapi.json`)).json()
    assert.equal(doc.info.title, "Notes API")
    assert.ok(doc.paths["/api/v2/notes/{id}"]?.get)
    assert.ok(doc.components.securitySchemes.cookie)
    assert.equal((await fetch(`${base}/api/docs`)).status, 200)
    const meta = await (await fetch(`${base}/.well-known/mext`)).json()
    assert.deepEqual(meta.api.versions.map((v: { version: string; status: string }) => `${v.version}:${v.status}`), ["v1:deprecated", "v2:current"])
    const page = await fetch(`${base}/`)
    assert.match(page.headers.get("content-type") ?? "", /^text\/html/)
    assert.match(await page.text(), /<script type="module" src="\/app">/)
    const app = await fetch(`${base}/app`)
    assert.equal(app.status, 200)
    const code = await app.text()
    assert.ok(code.includes("createAction") && code.includes("notes.publish"))
    assert.doesNotMatch(code, /^import\s|from\s*["'](?:node:|zod|@modelcontextprotocol)/m)
  })

  test("커밋한 계약 (versions/_snapshot) = 현재 (mext api check) · 생성 파일 최신 (mext types --check)", async () => {
    const check = await mext(HTTP_API, ["api", "check"])
    assert.equal(check.code, 0, check.stdout + check.stderr)
    const types = await mext(HTTP_API, ["types", "--check"])
    assert.equal(types.code, 0, types.stdout + types.stderr)
  })

  test("mext build → mext start: v1 · v2 결과 = mext dev", async () => {
    const built = await buildCopy(HTTP_API)
    const start = await startHttp(built, {}, "start")
    try {
      const server = start.url.replace(/\/mcp$/, "")
      const cookie = await login(server, "ada")
      const dev = clientOf(base, "v1", await login(base, "ada"))
      assert.deepEqual(await clientOf(server, "v1", cookie).call("notes.get", { id: "n1" }), await dev.call("notes.get", { id: "n1" }))
      assert.deepEqual(await clientOf(server, "v2", cookie).call("notes.list", {}), (await call(start.url, "notes.list", {})).structuredContent)
    } finally {
      await start.child.kill()
    }
  })
})

/* ================================================================ 10-apps */

describe("10-apps: MCP Apps 화면 (ui) · 화면 전용 명령어 (authorize) · 도메인 상태 승인", () => {
  const UI_CLIENT = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } }
  const host = { token: APPS_TOKENS.host, capabilities: UI_CLIENT }
  const admin = { token: APPS_TOKENS.admin, confirmed: true }
  let http: { child: Child; url: string }
  before(async () => {
    http = await startHttp(APPS)
  })
  after(() => http.child.kill())

  /** 도구 이름으로 tools/call (execute · split 에 더한 ui 명령어 도구) */
  const tool = async (url: string, name: string, args: Record<string, unknown>, options: CallOptions = host) =>
    (await rpc(url, "tools/call", { name, arguments: args }, options)).result

  test("tools/list: 지원 호스트 = ui 명령어 도구 + _meta.ui, 미지원 클라이언트 = execute 만. 확장 선언", async () => {
    const { tools } = (await rpc(http.url, "tools/list", {}, host)).result
    // feedback.view = 내장 화면 전용 도구 (mext.config.ts feedback.view)
    assert.deepEqual(tools.map((t: any) => t.name), ["execute", "feedback.view", "refunds.request", "sales.report"])
    const byName = Object.fromEntries(tools.map((t: any) => [t.name, t]))
    assert.deepEqual(byName["sales.report"]._meta.ui, { resourceUri: "ui://shop/sales.report" })
    assert.deepEqual(byName["refunds.request"]._meta.ui, { visibility: ["app"] })
    // 화면 전용 명령어 = dispatcher 설명에 없다. 승인 명령어 = mcp 표면에서 숨김 (expose)
    assert.match(byName.execute.description, /- sales\.report:/)
    assert.doesNotMatch(byName.execute.description, /refunds\./)
    assert.deepEqual(byName["feedback.view"]._meta.ui, { visibility: ["app"] })
    assert.match(byName.execute.description, /- feedback\.send:/)
    const plain = (await rpc(http.url, "tools/list", {}, { token: APPS_TOKENS.host })).result.tools
    assert.deepEqual(plain.map((t: any) => t.name), ["execute"])
    const discover = (await rpc(http.url, "server/discover", {}, host)).result
    assert.deepEqual(discover.capabilities.extensions["io.modelcontextprotocol/ui"], {})
  })

  test("resources/read ui://shop/sales.report = 단일 HTML (ext-apps App 번들 · CSS 인라인), anonymous 도 읽는다", async () => {
    const { resources } = (await rpc(http.url, "resources/list")).result
    assert.deepEqual(resources.map((r: any) => [r.uri, r.name, r.mimeType]), [["ui://shop/sales.report", "sales.report", "text/html;profile=mcp-app"]])
    const read = (await rpc(http.url, "resources/read", { uri: "ui://shop/sales.report" })).result
    const [content] = read.contents
    assert.equal(content.mimeType, "text/html;profile=mcp-app")
    assert.doesNotMatch(content.text, /src="\.\/|href="\.\//)
    assert.match(content.text, /<script type="module">/)
    assert.match(content.text, /mext-sales-report/)
    assert.match(content.text, /border-collapse: collapse/)
    // mext dev = 캐시 0 (화면 수정이 바로 보이게)
    assert.equal(read.ttlMs, 0)
  })

  test("화면 (호스트 토큰) 의 환불 요청 → 사람 (admin, web) 승인 → 매출 반영. authorize · expose 거부", async () => {
    const before = (await tool(http.url, "sales.report", { region: "kr" })).structuredContent
    // authorize: 주문 금액 초과 = PERMISSION_DENIED. 화면 전용이어도 모델이 부를 수 있다고 보고 지킨다
    assert.equal(errorOf(await tool(http.url, "refunds.request", { orderId: "o-102", amount: 999, reason: "too much" })).code, "PERMISSION_DENIED")
    const requested = (await tool(http.url, "refunds.request", { orderId: "o-102", amount: 30, reason: "damaged" })).structuredContent
    assert.equal(requested.status, "pending")
    // 같은 주문에 열린 요청 = 거부. dispatcher 로 불러도 같은 판정
    assert.equal(errorOf(await call(http.url, "refunds.request", { orderId: "o-102", amount: 10, reason: "again" }, host)).code, "PERMISSION_DENIED")
    // 승인 명령어 = mcp 표면 (호스트 · 화면) 에서 없는 명령어
    assert.equal(errorOf(await call(http.url, "refunds.approve", { id: requested.id }, host)).code, "UNKNOWN_COMMAND")
    const approved = (await call(http.url, "refunds.approve", { id: requested.id }, admin)).structuredContent
    assert.deepEqual(approved, { id: requested.id, status: "refunded", decidedBy: "ada" })
    const after = (await tool(http.url, "sales.report", { region: "kr" })).structuredContent
    const total = (r: any, month: string) => r.months.find((m: any) => m.month === month).total
    assert.equal(total(after, "2026-10"), total(before, "2026-10") - 30)
    assert.deepEqual(after.refunds.find((r: any) => r.id === requested.id), { id: requested.id, orderId: "o-102", amount: 30, status: "refunded" })
    // 원격 CLI (admin) = 같은 승인 경로. 이미 처리된 요청 = NOT_PENDING
    const again = await mext(APPS, ["run", "--url", http.url, "refunds", "approve", requested.id, "--yes", "--json"], { env: { MEXT_TOKEN: APPS_TOKENS.admin } })
    assert.equal(json(again.stderr).code, "NOT_PENDING")
  })

  test("mext build → mext start: 도구 · UI 자원 · 호출 결과 = mext dev (캐시 ttlMs 만 다르다)", async () => {
    const built = await buildCopy(APPS)
    const start = await startHttp(built, {}, "start")
    try {
      const requests: [string, Record<string, unknown>][] = [
        ["tools/list", {}],
        ["resources/list", {}],
        ["resources/read", { uri: "ui://shop/sales.report" }],
        ["tools/call", { name: "sales.report", arguments: { region: "us" } }],
      ]
      const view = (m: any) => (m.error ? m.error : { ...m.result, _meta: undefined, ttlMs: undefined, cacheScope: undefined })
      for (const [method, params] of requests) {
        const [got, want] = await Promise.all([rpc(start.url, method, params, host), rpc(http.url, method, params, host)])
        assert.deepEqual(view(got), view(want), `${method} ${JSON.stringify(params)}`)
      }
      const read = (await rpc(start.url, "resources/read", { uri: "ui://shop/sales.report" }, host)).result
      assert.deepEqual([read.ttlMs, read.cacheScope], [300_000, "private"])
    } finally {
      await start.child.kill()
    }
  })
})

/* ================================================================ 11-todo-app */

describe("11-todo-app: 명령 6개 · 화면 전용 authorize · needsApproval 경로 · 감사 · 요청 기록", () => {
  const UI_CLIENT = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } }
  const clientInfo = { name: "todo-host", version: "1.0.0" }
  // 화면을 띄우는 호스트 (MCP Apps + elicitation 선언). elicitation 없는 호스트 = 승인 확인 요청을 받을 수 없다
  const host = { token: TODO_TOKENS.host, capabilities: { ...UI_CLIENT, elicitation: {} }, clientInfo }
  const hostNoElicitation = { token: TODO_TOKENS.host, capabilities: UI_CLIENT }
  const viewer = { token: TODO_TOKENS.viewer, capabilities: UI_CLIENT }
  const other = { token: TODO_TOKENS.other, capabilities: UI_CLIENT }
  const accept = { "ask-0": { action: "accept", content: { confirm: true } } }
  let logs: string
  let http: { child: Child; url: string }
  before(async () => {
    logs = join(tmp, "todo-logs")
    http = await startHttp(TODO, { TODO_LOG_DIR: logs })
  })
  after(() => http.child.kill())

  /** 도구 이름으로 tools/call (execute · split 에 더한 ui 명령어 도구) */
  const tool = async (name: string, args: Record<string, unknown> = {}, options: CallOptions = host) =>
    (await rpc(http.url, "tools/call", { name, arguments: args }, options)).result
  const lines = (file: string): any[] =>
    readFileSync(join(logs, file), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))

  test("tools/list: ui 명령어 도구 6개 (화면 4 · 화면 전용 2) · UI 자원 4개 (같은 HTML) · 미지원 클라이언트 = execute 만", async () => {
    const { tools } = (await rpc(http.url, "tools/list", {}, host)).result
    assert.deepEqual(tools.map((t: any) => t.name), [
      "execute",
      "todos.add",
      "todos.clear-done",
      "todos.import",
      "todos.list",
      "todos.remove",
      "todos.toggle",
      "settings.read",
      "settings.update",
    ])
    const ui = Object.fromEntries(tools.filter((t: any) => t._meta?.ui).map((t: any) => [t.name, t._meta.ui]))
    const entrypoints = [{ type: "global" }, { type: "thread" }]
    assert.deepEqual(ui, {
      "todos.add": { resourceUri: "ui://todo/todos.add" },
      "todos.clear-done": { resourceUri: "ui://todo/todos.clear-done" },
      "todos.import": { resourceUri: "ui://todo/todos.import" },
      "todos.list": { resourceUri: "ui://todo/todos.list" },
      "todos.remove": { visibility: ["app"] },
      "todos.toggle": { visibility: ["app"] },
    })
    // entrypoints = todos.list (global · thread) · todos.import (file). openai/ui 키만, draft 키 _meta.ui.entrypoints 없음
    assert.deepEqual(tools.filter((t: any) => t._meta?.["openai/ui"]).map((t: any) => [t.name, t._meta["openai/ui"]]), [
      ["todos.import", { entrypoints: [{ type: "file", extensions: [".txt", ".md"] }] }],
      ["todos.list", { entrypoints }],
    ])
    // entrypoint 표시 (specs/extensions.md §3.3): title · icons (svg 인라인 data: URI, theme 없는 타일형 하나). 그 외 = title 만 (Claude 디렉터리 요건)
    assert.deepEqual(
      tools.filter((t: any) => t.icons).map((t: any) => [t.name, t.title, t.annotations.title, t.icons.map((i: any) => [i.src.slice(0, 26), i.mimeType, i.sizes, i.theme])]),
      ["todos.import", "todos.list"].map((name) => [
        name,
        name === "todos.list" ? "Todos" : "Import todos",
        name === "todos.list" ? "Todos" : "Import todos",
        [["data:image/svg+xml;base64,", "image/svg+xml", ["any"], undefined]],
      ]),
    )
    assert.deepEqual(["todos.add", "todos.clear-done", "todos.remove", "todos.toggle"].map((name) => tools.find((t: any) => t.name === name).title), ["Add todo", "Clear completed", "Remove todo", "Toggle todo"])
    assert.deepEqual(
      (await rpc(http.url, "tools/list", {}, host)).result._meta["io.modelcontextprotocol/serverInfo"].icons.map((i: any) => [i.mimeType, i.sizes]),
      [["image/svg+xml", ["any"]]],
    )
    // 화면 전용 = dispatcher 설명에 없다
    const execute = tools.find((t: any) => t.name === "execute")
    assert.match(execute.description, /- todos\.clear-done:/)
    assert.doesNotMatch(execute.description, /todos\.(toggle|remove)/)
    // settings 도구 = MCP Apps 판정 대상 아님 (specs/extensions.md §3.3)
    assert.deepEqual((await rpc(http.url, "tools/list", {}, { token: TODO_TOKENS.host })).result.tools.map((t: any) => t.name), ["execute", "settings.read", "settings.update"])
    const { resources } = (await rpc(http.url, "resources/list")).result
    assert.deepEqual(resources.map((r: any) => r.uri), ["ui://todo/todos.add", "ui://todo/todos.clear-done", "ui://todo/todos.import", "ui://todo/todos.list"])
    // 네 자원 = 같은 화면 HTML (단일 파일, 데이터 없음). 표시 방식 = todos.list 자원 content item 만
    const items = await Promise.all(resources.map(async (r: any) => (await rpc(http.url, "resources/read", { uri: r.uri })).result.contents[0]))
    const texts = items.map((item: any) => item.text)
    assert.equal(new Set(texts).size, 1)
    assert.deepEqual(
      items.filter((item: any) => item._meta?.["openai/ui"]).map((item: any) => [item.uri, item._meta["openai/ui"]]),
      [["ui://todo/todos.list", { availableDisplayModes: ["inline", "fullscreen"], preferredDisplayMode: "inline" }]],
    )
    assert.match(texts[0], /<script type="module">/)
    assert.match(texts[0], /mext-todo/)
    assert.doesNotMatch(texts[0], /src="\.\/|href="\.\/|Open the todo view/)
    // eval CSP 위반 회피 (zod-jitless.ts): jitless 설정이 ext-apps 번들의 zod 전역 설정 · 스키마 생성보다 먼저
    const jitless = texts[0].indexOf("jitless: true")
    assert.ok(jitless >= 0 && jitless < texts[0].indexOf("__zod_globalConfig ??"))
  })

  test("settings (com.openai/settings): capability · read 기본값 · update → 목록 반영 (hideCompleted · open-first) · 주체별 · 복원", async () => {
    const defaults = { hideCompleted: false, order: "added" }
    const discovered = (await rpc(http.url, "server/discover", {}, host)).result
    assert.deepEqual(discovered.capabilities.extensions["openai/settings"], { readTool: "settings.read", updateTool: "settings.update" })
    const read = (await tool("settings.read")).structuredContent
    assert.deepEqual(read.values, defaults)
    assert.deepEqual(read.layout[0].items.map((i: any) => i.property ?? i.tool), ["hideCompleted", "order", "todos.list"])
    // 열린 항목 · 끝난 항목이 모두 있게
    const open = (await tool("todos.add", { text: "Settings open item" })).structuredContent.added
    const finished = (await tool("todos.add", { text: "Settings done item" })).structuredContent.added
    await tool("todos.toggle", { id: finished.id, done: true })
    const all = (await tool("todos.list")).structuredContent

    assert.deepEqual((await tool("settings.update", { set: { hideCompleted: true } })).structuredContent.values, { ...defaults, hideCompleted: true })
    const hidden = (await tool("todos.list")).structuredContent
    assert.ok(hidden.items.some((t: any) => t.id === open.id) && hidden.items.every((t: any) => !t.done))
    assert.deepEqual([hidden.total, hidden.done], [all.total, all.done])

    await tool("settings.update", { set: { hideCompleted: false, order: "open-first" } })
    const ordered = (await tool("todos.list")).structuredContent.items.map((t: any) => t.done)
    assert.equal(ordered.length, all.items.length)
    assert.deepEqual(ordered, [...ordered].sort((a: boolean, b: boolean) => Number(a) - Number(b)))
    // 다른 주체 = 기본값
    assert.deepEqual((await tool("settings.read", {}, other)).structuredContent.values, defaults)
    assert.deepEqual((await tool("settings.update", { set: { order: "added" } })).structuredContent.values, defaults)
    for (const id of [open.id, finished.id]) await tool("todos.remove", { id })
  })

  test("todos.import = FileInput 그대로 import 로 돌려준다 (파일 읽기 = 화면 → 호스트, 서버는 읽지 않는다). 형식 밖 입력 = INVALID_ARGUMENT", async () => {
    const file = { name: "groceries.md", resourceUri: "host-resource://todo-test/1" }
    const result = (await tool("todos.import", { file })).structuredContent
    assert.deepEqual(result.import, file)
    assert.ok(Array.isArray(result.items))
    assert.equal(errorOf(await tool("todos.import", {})).code, "INVALID_ARGUMENT")
  })

  test("명령 5개: list (예시 2개) → add → toggle → remove → clear-done (확인 요청 accept). 결과 = 목록 전체", async () => {
    const first = (await tool("todos.list")).structuredContent
    const [seeded, unchecked] = first.items.map((t: any) => t.id)
    assert.deepEqual(first, {
      items: [
        { id: seeded, text: "Open the todo view", done: true },
        { id: unchecked, text: "Check an item in the view", done: false },
      ],
      total: 2,
      done: 1,
    })
    const added = (await tool("todos.add", { text: "  Buy milk " })).structuredContent
    assert.deepEqual(added.added, { id: added.added.id, text: "Buy milk", done: false })
    assert.deepEqual([added.total, added.done], [3, 1])
    // dispatcher (execute) 로 불러도 같은 명령어
    const toggled = (await call(http.url, "todos.toggle", { id: added.added.id, done: true }, host)).structuredContent
    assert.deepEqual(toggled.toggled, { ...added.added, done: true })
    assert.equal(toggled.done, 2)
    const removed = (await tool("todos.remove", { id: unchecked })).structuredContent
    assert.equal(removed.removed, unchecked)
    assert.deepEqual(removed.items.map((t: any) => t.id), [seeded, added.added.id])
    // needsApproval: 확인 요청 (MRTR) → accept 후 실행
    const asked = await tool("todos.clear-done")
    assert.equal(asked.resultType, "input_required")
    assert.equal(asked.inputRequests["ask-0"].method, "elicitation/create")
    const cleared = (await rpc(http.url, "tools/call", { name: "todos.clear-done", arguments: {}, inputResponses: accept }, host)).result
    assert.deepEqual(cleared.structuredContent, { items: [], total: 0, done: 0, cleared: 2 })
    // 빈 문장 = 입력 검증
    assert.equal(errorOf(await tool("todos.add", { text: "   " })).code, "INVALID_ARGUMENT")
  })

  test("화면 전용 도구 authorize: 다른 사람 항목 · 없는 항목 = PERMISSION_DENIED (authorize), viewer = scopes 거부", async () => {
    const mine = (await tool("todos.add", { text: "host item" })).structuredContent.added
    for (const name of ["todos.toggle", "todos.remove"]) {
      // 다른 사람 (ada, 같은 scopes) = 자기 목록이 아님
      const denied = errorOf(await tool(name, { id: mine.id }, other))
      assert.deepEqual([denied.code, denied.reason], ["PERMISSION_DENIED", "authorize"], name)
      assert.equal(errorOf(await tool(name, { id: "t-999" })).reason, "authorize", name)
      // dispatcher 경유도 같은 판정 (visibility 는 보안 경계가 아니다)
      assert.equal(errorOf(await call(http.url, name, { id: mine.id }, other)).reason, "authorize", name)
      // 읽기 전용 = scopes 에서 거부 (authorize 전)
      const scoped = errorOf(await tool(name, { id: mine.id }, viewer))
      assert.equal(scoped.code, "PERMISSION_DENIED", name)
      assert.notEqual(scoped.reason, "authorize", name)
    }
    assert.equal(errorOf(await tool("todos.add", { text: "x" }, viewer)).code, "PERMISSION_DENIED")
    // 목록은 주체별: viewer 는 자기 예시 목록, host 항목은 그대로
    assert.ok(!(await tool("todos.list", {}, viewer)).structuredContent.items.some((t: any) => t.id === mine.id))
    assert.ok((await tool("todos.list")).structuredContent.items.some((t: any) => t.id === mine.id && !t.done))
  })

  test("needsApproval 경로: elicitation 없는 호스트 · 2025 요청 = INPUT_UNAVAILABLE, web (client) = 표시 필요 · 원격 CLI --yes", async () => {
    assert.equal(errorOf(await tool("todos.clear-done", {}, hostNoElicitation)).code, "INPUT_UNAVAILABLE")
    const legacy = await readRpc(await legacyRpc(http.url, "tools/call", { name: "todos.clear-done", arguments: {} }, { token: TODO_TOKENS.host }))
    assert.equal(legacy.result.structuredContent.error.code, "INPUT_UNAVAILABLE")
    // other (web 표면 · 사람) = client 방식: 확인 표시 없음 = APPROVAL_REQUIRED (unconfirmed), 원격 CLI --yes = 실행
    const unconfirmed = errorOf(await tool("todos.clear-done", {}, other))
    assert.deepEqual([unconfirmed.code, unconfirmed.reason], ["APPROVAL_REQUIRED", "unconfirmed"])
    const yes = await mext(TODO, ["run", "--url", http.url, "todos", "clear-done", "--yes", "--json"], { env: { MEXT_TOKEN: TODO_TOKENS.other } })
    assert.equal(yes.code, 0, yes.stderr)
    const result = json(yes.stdout)
    assert.deepEqual(result, { items: [{ id: result.items[0].id, text: "Check an item in the view", done: false }], total: 1, done: 0, cleared: 1 })
  })

  test("감사 NDJSON: 모든 호출 · client · approval · 할 일 문장 가림. 요청 기록 프록시: capabilities · _meta · 응답 요약, 토큰 · 인자 값 없음", async () => {
    // 기록에 없어야 하는 문장 (시각 · trace ID 와 겹치지 않는 문자열 전체로 찾는다)
    const secret = "call my bank about the loan"
    const init = { protocolVersion: "2025-11-25", capabilities: UI_CLIENT, clientInfo: { name: "old-host", version: "1" } }
    const proxy = await startRequestLog({ target: http.url, port: 0, write: ndjson(join(logs, "requests.ndjson")) })
    try {
      await rpc(proxy.url, "tools/call", { name: "todos.add", arguments: { text: secret } }, host)
      await rpc(proxy.url, "tools/call", { name: "todos.clear-done", arguments: {} }, { ...host, confirmed: true })
      assert.ok((await readRpc(await legacyRpc(proxy.url, "initialize", init))).result)
    } finally {
      await proxy.close()
    }
    const raw = readFileSync(join(logs, "requests.ndjson"), "utf8")
    assert.doesNotMatch(raw, new RegExp(`${TODO_TOKENS.host}|${secret}`))
    const [add, clear, initialize] = lines("requests.ndjson") as [any, any, any]
    assert.equal(add.headers.authorization, "Bearer [redacted]")
    assert.deepEqual([add.rpc, add.tool, add.argumentKeys], ["tools/call", "todos.add", ["text"]])
    assert.deepEqual([add.clientInfo, add.clientCapabilities], [clientInfo, { ...UI_CLIENT, elicitation: {} }])
    assert.equal(add.meta["io.modelcontextprotocol/protocolVersion"], VERSION)
    assert.deepEqual(add.response, { status: 200, contentType: "application/json", resultType: "complete" })
    // 승인 표시 (값 그대로) · MRTR 확인 요청 응답 요약 (mcp 표면 = ask: 표시를 보지 않고 묻는다)
    assert.deepEqual(clear.meta["dev.mext/approval"], { confirmed: true })
    assert.deepEqual([clear.response.resultType, clear.response.inputRequests], ["input_required", ["ask-0"]])
    assert.deepEqual(
      [initialize.rpc, initialize.protocolVersion, initialize.clientInfo, initialize.clientCapabilities],
      ["initialize", "2025-11-25", init.clientInfo, UI_CLIENT],
    )

    const audit = lines("audit.ndjson")
    assert.doesNotMatch(readFileSync(join(logs, "audit.ndjson"), "utf8"), new RegExp(`${TODO_TOKENS.host}|${secret}|Buy milk`))
    const added = audit.findLast((e) => e.command === "todos.add" && e.outcome === "success")
    assert.deepEqual([added.input, added.summary, added.client], [{ text: `[${secret.length} chars]` }, "Added a todo", clientInfo])
    // 승인 대상 = approval. MRTR 대기 라운드 = 기록 없음 (답을 받아 끝난 라운드 1건)
    assert.deepEqual(
      audit.filter((e) => e.command === "todos.clear-done").map((e) => [e.outcome, e.surface, e.approval]),
      [
        ["success", "mcp", { required: true, method: "ask", confirmed: true }],
        ["error", "mcp", { required: true, method: "ask", confirmed: false }],
        ["error", "mcp", { required: true, method: "ask", confirmed: false }],
        ["denied", "web", { required: true, method: "client", confirmed: false }],
        ["success", "web", { required: true, method: "client", confirmed: true }],
      ],
    )
    // readOnly (todos.list) 도 기록 · authorize 거부 = denied
    assert.ok(audit.some((e) => e.command === "todos.list" && e.readOnly === true))
    assert.ok(audit.some((e) => e.command === "todos.toggle" && e.outcome === "denied" && e.error?.code === "PERMISSION_DENIED"))
  })

  test("mext build → mext start: 도구 · UI 자원 · 호출 결과 = mext dev. TODO_DEMO_ANON=1 = 토큰 없는 요청도 host 주체 (기본 = 목록만)", async () => {
    const built = await buildCopy(TODO)
    const start = await startHttp(built, { TODO_LOG_DIR: join(tmp, "todo-start-logs"), TODO_DEMO_ANON: "1" }, "start")
    try {
      const requests: [string, Record<string, unknown>][] = [
        ["tools/list", {}],
        ["resources/list", {}],
        ["resources/read", { uri: "ui://todo/todos.list" }],
      ]
      const view = (m: any) => (m.error ? m.error : { ...m.result, _meta: undefined, ttlMs: undefined, cacheScope: undefined })
      for (const [method, params] of requests) {
        const [got, want] = await Promise.all([rpc(start.url, method, params, host), rpc(http.url, method, params, host)])
        assert.deepEqual(view(got), view(want), `${method} ${JSON.stringify(params)}`)
      }
      const listed = (await rpc(start.url, "tools/call", { name: "todos.list", arguments: {} }, viewer)).result.structuredContent
      assert.deepEqual(listed.items.map((t: any) => t.text), ["Open the todo view", "Check an item in the view"])
      // 익명 쓰기 모드 (시험 전용): 토큰 없음 = host 주체 (todos:write, 행위자 미지정 = 승인은 확인 요청)
      const anon = { capabilities: { ...UI_CLIENT, elicitation: {} } }
      const added = (await rpc(start.url, "tools/call", { name: "todos.add", arguments: { text: "anon" } }, anon)).result.structuredContent
      assert.equal(added.added.text, "anon")
      assert.ok((await rpc(start.url, "tools/call", { name: "todos.list", arguments: {} }, host)).result.structuredContent.items.some((t: any) => t.id === added.added.id))
      assert.equal((await rpc(start.url, "tools/call", { name: "todos.clear-done", arguments: {} }, anon)).result.resultType, "input_required")
      // 기본 (mext dev, 스위치 없음) = anonymous: 목록만
      const denied = errorOf((await rpc(http.url, "tools/call", { name: "todos.add", arguments: { text: "anon" } }, anon)).result)
      assert.equal(denied.code, "PERMISSION_DENIED")
    } finally {
      await start.child.kill()
    }
  })
})

/* ================================================================ 14-workers */

describe("14-workers: auth · PRM · publicUrl · 2라운드 MRTR (Node 의 mext dev · build → start)", () => {
  const TOKEN = "demo-workers-token"
  let http: { child: Child; url: string }
  before(async () => {
    http = await startHttp(WORKERS)
  })
  after(() => http.child.kill())

  /** send 2라운드: ask-0 (서명) → requestState → ask-1 (확인) → 결과 */
  async function send(url: string, confirm: boolean): Promise<any> {
    const args = { to: "ada", text: "hi" }
    const first = await call(url, "send", args, { token: TOKEN })
    assert.equal(first.resultType, "input_required", JSON.stringify(first))
    assert.ok(first.inputRequests["ask-0"])
    const r0 = { "ask-0": { action: "accept", content: { signature: "Grace" } } }
    const second = await call(url, "send", args, { token: TOKEN, inputResponses: r0 })
    assert.equal(second.resultType, "input_required", JSON.stringify(second))
    assert.ok(second.inputRequests["ask-1"])
    assert.equal(typeof second.requestState, "string")
    return call(url, "send", args, {
      token: TOKEN,
      requestState: second.requestState,
      inputResponses: { ...r0, "ask-1": { action: "accept", content: { confirm } } },
    })
  }

  test("greet: mext run --json = structuredContent · 토큰 없음 = anonymous", async () => {
    const local = await mext(WORKERS, ["run", "greet", "Ada", "--excited", "--json"])
    assert.equal(local.code, 0, local.stderr)
    assert.deepEqual(json(local.stdout), (await call(http.url, "greet", { name: "Ada", excited: true })).structuredContent)
    assert.deepEqual(json(local.stdout), { message: "Hello, Ada!" })
  })

  test("send: anonymous = PERMISSION_DENIED · 잘못된 토큰 = 401 resource_metadata · 데모 토큰 = 2라운드 MRTR", async () => {
    assert.equal(errorOf(await call(http.url, "send", { to: "ada", text: "hi" })).code, "PERMISSION_DENIED")
    const bad = await post(http.url, "send", { to: "ada", text: "hi" }, { token: "nope" })
    assert.equal(bad.status, 401)
    assert.match(bad.headers.get("www-authenticate") ?? "", /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource/)
    const done = await send(http.url, true)
    assert.deepEqual(done.structuredContent, { to: "ada", text: "hi", signature: "Grace", sentBy: "demo-user" })
    assert.equal(errorOf(await send(http.url, false)).code, "SEND_DECLINED")
  })

  test("mext build → mext start: 같은 결과 · PUBLIC_URL = PRM resource · /hello (X-Forwarded-Host 무시)", async () => {
    const built = await buildCopy(WORKERS)
    const start = await startHttp(built, { PUBLIC_URL: "https://mcp.example.com" }, "start")
    try {
      assert.deepEqual((await call(start.url, "greet", { name: "Ada" })).structuredContent, (await call(http.url, "greet", { name: "Ada" })).structuredContent)
      assert.deepEqual((await send(start.url, true)).structuredContent, (await send(http.url, true)).structuredContent)
      const origin = new URL(start.url).origin
      const hello: any = await (await fetch(`${origin}/hello`, { headers: { "X-Forwarded-Host": "evil.example" } })).json()
      assert.deepEqual(hello, { hello: "mext on Workers", publicUrl: "https://mcp.example.com/", mcp: "https://mcp.example.com/mcp" })
      const prm: any = await (await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`)).json()
      assert.equal(prm.resource, "https://mcp.example.com/mcp")
      assert.deepEqual(prm.authorization_servers, ["https://auth.example.com"])
      const bad = await post(start.url, "greet", { name: "Ada" }, { token: "nope" })
      assert.match(bad.headers.get("www-authenticate") ?? "", /resource_metadata="https:\/\/mcp\.example\.com\//)
    } finally {
      await start.child.kill()
    }
  })
})
