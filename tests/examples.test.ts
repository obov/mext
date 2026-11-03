import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { runCli, type CliIo } from "@obov/mext"
import { startDevAuthServer, type DevAuthServer } from "../examples/03-auth-confirm/auth/dev-server.ts"
import { issueToken } from "../examples/03-auth-confirm/auth/token.ts"

// examples/ e2e: 같은 입력에 CLI --json (mext run · mext run --url) = MCP structuredContent (HTTP · stdio)

const VERSION = "2026-07-28"
const bin = join(import.meta.dirname, "../packages/mext/src/cli/bin.ts")
const example = (name: string): string => join(import.meta.dirname, "../examples", name)
const MINIMAL = example("01-minimal")
const NAMESPACES = example("02-namespaces")
const AUTH = example("03-auth-confirm")
const LONG = example("04-long-running")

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
    this.exited = new Promise((resolve) => this.proc.on("exit", (code) => resolve(code)))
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

/** mext dev --port 0 (example 의 mext.config.ts 사용) */
async function startHttp(cwd: string, env: Record<string, string> = {}): Promise<{ child: Child; url: string }> {
  const child = new Child(cwd, ["dev", "--port", "0"], env)
  const url = await child.until(() => /listening on (\S+)/.exec(child.stderr)?.[1], "HTTP url")
  return { child, url }
}

/* ---------------------------------------------------------------- MCP 클라이언트 요청 (2026-07-28) */

interface CallOptions {
  token?: string
  progressToken?: string
  inputResponses?: Record<string, unknown>
  signal?: AbortSignal
  /** 기본 = elicitation 선언 */
  capabilities?: Record<string, unknown>
}

function meta(options: CallOptions = {}): Record<string, unknown> {
  const m: Record<string, unknown> = {
    "io.modelcontextprotocol/protocolVersion": VERSION,
    "io.modelcontextprotocol/clientCapabilities": options.capabilities ?? { elicitation: {} },
  }
  if (options.progressToken !== undefined) m.progressToken = options.progressToken
  return m
}

let nextId = 1

/** execute 의 tools/call POST (README 의 curl 과 같은 헤더 · 본문) */
function post(url: string, command: string, args: Record<string, unknown>, options: CallOptions = {}): Promise<Response> {
  const params: Record<string, unknown> = { name: "execute", arguments: { command, args }, _meta: meta(options) }
  if (options.inputResponses) params.inputResponses = options.inputResponses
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

  test("mext mcp install = claude mcp add 안내 (HTTP · stdio)", async () => {
    const r = await mext(MINIMAL, ["mcp", "install", "--name", "minimal"])
    assert.equal(r.code, 0)
    assert.match(r.stdout, /claude mcp add --transport http minimal http:\/\/127\.0\.0\.1:3100\/mcp/)
    assert.match(r.stdout, /claude mcp add minimal -- npx mext dev --stdio/)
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
