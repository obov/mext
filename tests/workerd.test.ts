// Cloudflare Workers (workerd) 공식 지원 시험 (specs/mext.md §10.1).
// 실제 배포 경로를 그대로 밟는다: npm pack 한 @obov/mext 를 설치한 프로젝트 (tests/fixtures/workerd) → mext build →
// .mext/handler.js 를 wrangler 와 같은 설정으로 esbuild 번들 (tests/support/workerd.ts) → workerd 바이너리 (devDependency, 정확 고정).
// 서비스 하나 = isolate 하나. 같은 번들을 서비스 여러 개로 띄워 isolate 사이의 MRTR · feedback ref 를 본다.
import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { TOKEN } from "./fixtures/workerd/mext.config.ts"
import { bundleWorker, startWorkerd, workerdInfo, type Workerd } from "./support/workerd.ts"

const exec = promisify(execFile)
const root = join(import.meta.dirname, "..")
const FIXTURE = join(import.meta.dirname, "fixtures/workerd")
const VERSION = "2026-07-28"
const SECRET = "workerd-test-secret-0123456789abcdef0123456789"
const PUBLIC = "https://mcp.example.com"
/** 위조 전달 헤더: PRM · 401 · ctx.publicUrl 이 따르면 안 된다 */
const SPOOF = { "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "https", Forwarded: "host=evil.example;proto=https" }

/**
 * 검증하는 compatibility_date: workerd 가 받는 최신 (패키지의 compatibilityDate) · 2026-01-31 (조사 때 wrangler 4.62 최신) ·
 * 2025-09-15 (node:http · node:fs 기본 켜짐 이후, process 는 unenv 폴리필) · 2025-04-01 (하한: nodejs_compat_populate_process_env 기본 켜짐.
 * 2025-03-31 = 텍스트 바인딩이 process.env 에 없다 → PUBLIC_URL · MEXT_SECRET 을 못 읽어 publicUrl · isolate 간 MRTR · feedback ref 실패, 실측 2026-12-12).
 * 2026-11-17 이전 = import.meta.url 없음 (handler.js 폴더 URL undefined)
 */
const OLDER_DATES = ["2026-01-31", "2025-09-15", "2025-04-01"]

// NODE_OPTIONS · BUN_OPTIONS=--conditions=src 를 빼서 레지스트리 설치와 같은 해석 (설치본에는 src 가 없다)
const { NODE_OPTIONS: _node, BUN_OPTIONS: _bun, ...cleanEnv } = process.env
const npm = process.platform === "win32" ? "npm.cmd" : "npm"
const npx = process.platform === "win32" ? "npx.cmd" : "npx"
const run = (cmd: string, args: string[], cwd: string) => exec(cmd, args, { cwd, env: cleanEnv, maxBuffer: 64 * 1024 * 1024 })

const installedVersion = (name: string): string =>
  (JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")) as { version: string }).version

const packageVersion = (JSON.parse(readFileSync(join(root, "packages/mext/package.json"), "utf8")) as { version: string }).version

let work: string
let project: string
let example: string
const latestDate = workerdInfo().compatibilityDate
const timings: Record<string, number> = {}
const timed = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
  const t0 = performance.now()
  try {
    return await fn()
  } finally {
    timings[label] = Math.round(performance.now() - t0)
  }
}

const EXAMPLE = join(root, "examples/14-workers")

/**
 * 1회: 패키지 tarball (저장소 packages/mext 를 임시 폴더에 복사해 npm pack = prepack 빌드. 저장소 dist 를 건드리지 않는다 =
 * 병렬로 도는 package.test.ts 의 빌드와 겹치지 않는다) → 임시 프로젝트 (고정 예제 · examples/14-workers) 에 tarball · zod · rolldown 설치 → npx mext build.
 * describe 마다 before 에서 await (파일 최상위 before 는 bun test 가 describe 의 before 보다 늦게 부른다)
 */
let prepared: Promise<void> | undefined
const setup = (): Promise<void> => (prepared ??= prepareProjects())

async function prepareProjects(): Promise<void> {
  work = mkdtempSync(join(tmpdir(), "mext-workerd-"))
  const pkg = join(work, "pkg")
  mkdirSync(pkg)
  for (const f of ["package.json", "LICENSE", "README.md", "tsconfig.build.json", "src"]) {
    cpSync(join(root, "packages/mext", f), join(pkg, f), { recursive: true })
  }
  // prepack (tsc) 의 @types/node · 의존성 해석
  symlinkSync(join(root, "node_modules"), join(pkg, "node_modules"), "dir")
  const packed = await timed("pack", async () => JSON.parse((await run(npm, ["pack", "--json", "--pack-destination", work], pkg)).stdout) as { filename: string }[])
  const tarball = join(work, packed[0]!.filename)

  // 소스 (명령어 · route · 설정) 만 복사. package.json = 최소 (예제의 devDependencies · 저장소 스크립트 없이 레지스트리 설치와 같게)
  const prepare = async (name: string, source: string): Promise<string> => {
    const dir = join(work, name)
    cpSync(source, dir, { recursive: true, filter: (src) => !/[\\/](node_modules|\.mext)$/.test(src) })
    writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: `mext-${name}`, private: true, type: "module" }, null, 2)}\n`)
    // 저장소에 설치된 버전 = npm 캐시에 있다 (--prefer-offline)
    await timed(`install ${name}`, () =>
      run(npm, ["install", "--prefer-offline", "--no-audit", "--no-fund", tarball, `zod@${installedVersion("zod")}`, `rolldown@${installedVersion("rolldown")}`], dir),
    )
    await timed(`mext build ${name}`, () => run(npx, ["--no-install", "mext", "build"], dir))
    return dir
  }
  ;[project, example] = await Promise.all([prepare("fixture", FIXTURE), prepare("example", EXAMPLE)])
}

// 정리 = 프로세스 종료 시 (최상위 after 도 bun 에서는 describe 보다 먼저 돌 수 있다)
process.once("exit", () => {
  if (work !== undefined) rmSync(work, { recursive: true, force: true })
  process.stderr.write(`workerd test timings (ms): ${JSON.stringify(timings)}\n`)
})

/* ---------------------------------------------------------------- 요청 */

let rpcId = 0

interface RpcOptions {
  token?: string | null
  headers?: Record<string, string>
  /** _meta envelope 에 더할 값 (예: UI 확장 capability) */
  meta?: Record<string, unknown>
}

/** 2026-07-28 요청 (_meta envelope · MCP-Protocol-Version · Mcp-Method · Mcp-Name · Mcp-Param-Command). token 기본 = 데모 토큰, null = 없음 */
function rpc(url: string, method: string, params: Record<string, unknown> = {}, options: RpcOptions = {}): Promise<Response> {
  const headers: Record<string, string> = {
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
  const token = options.token === undefined ? TOKEN : options.token
  if (token !== null) headers.Authorization = `Bearer ${token}`
  Object.assign(headers, options.headers)
  const meta = { "io.modelcontextprotocol/protocolVersion": VERSION, "io.modelcontextprotocol/clientCapabilities": { elicitation: {} }, ...options.meta }
  return fetch(`${url}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: { ...params, _meta: meta } }) })
}

async function readRpc(res: Response): Promise<{ result?: any; error?: any }> {
  const text = await res.text()
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) return JSON.parse(text)
  const message = text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => JSON.parse(l.slice(5)))
    .find((m) => m.id !== undefined)
  if (!message) throw new Error(`no JSON-RPC response in SSE: ${text}`)
  return message
}

async function result(res: Response): Promise<any> {
  assert.equal(res.status, 200, await res.clone().text())
  const body = await readRpc(res)
  assert.equal(body.error, undefined, JSON.stringify(body))
  return body.result
}

interface CallOptions extends RpcOptions {
  inputResponses?: Record<string, unknown>
  requestState?: string
}

/** execute 도구 (dispatcher) 호출 → CallToolResult */
function call(url: string, command: string, args: Record<string, unknown> = {}, options: CallOptions = {}): Promise<any> {
  const params: Record<string, unknown> = { name: "execute", arguments: { command, args } }
  if (options.inputResponses) params.inputResponses = options.inputResponses
  if (options.requestState !== undefined) params.requestState = options.requestState
  return rpc(url, "tools/call", params, options).then(result)
}

function errorOf(value: any): { code: string; [key: string]: any } {
  assert.equal(value.isError, true, JSON.stringify(value))
  return value.structuredContent.error
}

const ACCEPT = { action: "accept", content: { confirm: true } }
const INVITE = { team: "core" }

/** MRTR 1 · 2 라운드를 first 에서 → 마지막 라운드 (서명된 requestState) 를 last 에서 */
async function inviteAcross(first: string, last: string): Promise<any> {
  const round1 = await call(first, "invite", INVITE)
  assert.equal(round1.resultType, "input_required", JSON.stringify(round1))
  assert.equal(round1.requestState, undefined)
  const round2 = await call(first, "invite", INVITE, { inputResponses: { "ask-0": { action: "accept", content: { email: "ada@example.com" } } } })
  assert.equal(round2.resultType, "input_required", JSON.stringify(round2))
  assert.deepEqual(Object.keys(round2.inputRequests), ["ask-1"])
  assert.equal(typeof round2.requestState, "string")
  return call(last, "invite", INVITE, { inputResponses: { "ask-1": ACCEPT }, requestState: round2.requestState })
}

/** fail 명령어의 실패 영수증 (from) → feedback.send ref (to) → sink 결과 id (linked:… · unlinked) */
async function feedbackAcross(from: string, to: string): Promise<string> {
  const failure = errorOf(await call(from, "fail"))
  assert.equal(failure.code, "BOOM")
  assert.equal(failure.feedback?.command, "feedback.send")
  assert.equal(typeof failure.feedback?.ref, "string")
  const sent = await call(to, "feedback.send", { summary: "fail always fails", category: "bug", severity: "minor", command: "fail", ref: failure.feedback.ref })
  assert.equal(sent.isError, undefined, JSON.stringify(sent))
  assert.equal(sent.structuredContent.status, "recorded")
  return sent.structuredContent.id
}

/* ---------------------------------------------------------------- 화면 · 소스맵 (§10.1) */

/** UI 지원 클라이언트 (feedback.view = visibility app, specs/apps.md §7) */
const UI_CLIENT = {
  "io.modelcontextprotocol/clientCapabilities": { elicitation: {}, extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
}
const BOARD_URI = "ui://mext/board.show"
/** fixture 화면의 원본 위치 (commands/board/_views/explode.ts 의 throw) */
const BOARD_FRAMES = [{ file: "commands/board/_views/explode.ts", line: 2, column: 3, function: "explode" }]

/** 같은 .mext/handler.js 를 Node 의 createFetchHandler 로 띄운 기준 서버 (1회, 설치본 그대로 = 별도 프로세스) */
let nodeServer: Promise<string> | undefined
const nodeReference = (): Promise<string> =>
  (nodeServer ??= new Promise<string>((done, fail) => {
    // bun test 에서도 기준 = Node (PATH 의 node)
    const child = spawn(process.versions.bun === undefined ? process.execPath : "node", [join(import.meta.dirname, "support/fetch-handler-server.mjs"), join(project, ".mext/handler.js")], {
      cwd: project,
      env: { ...cleanEnv, MEXT_SECRET: SECRET },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let err = ""
    child.stderr!.setEncoding("utf8").on("data", (d: string) => (err += d))
    child.stdout!.setEncoding("utf8").once("data", (d: string) => done(`http://127.0.0.1:${d.trim()}`))
    child.once("exit", (code) => fail(new Error(`Node reference server exited (${String(code)})\n${err}`)))
    // 시험 프로세스의 종료를 붙잡지 않는다 (종료 시 kill)
    child.unref()
    for (const stream of [child.stdout, child.stderr] as unknown as { unref(): void }[]) stream.unref()
    process.once("exit", () => child.kill())
  }))

/** UI 자원 목록 · read · feedback.view (화면 오류 stack → 소스맵 해석 결과 = sink id) */
async function observeUi(url: string): Promise<{ resources: unknown; read: unknown; view: unknown }> {
  const html = readFileSync(join(project, ".mext/ui/board/show.html"), "utf8")
  const list = await result(await rpc(url, "resources/list"))
  const resources = list.resources.filter((r: { uri: string }) => r.uri.startsWith("ui://"))
  const read = await result(await rpc(url, "resources/read", { uri: BOARD_URI }, { headers: { "Mcp-Name": BOARD_URI } }))
  // viewHash = 포착기가 화면 HTML 에 심은 값 (build 가 주입한 <script> 의 문자열)
  const viewHash = /window\.__mextFeedback=\{"v":"([0-9a-f]{16})"/.exec(html)
  assert.ok(viewHash, "viewHash in built view")
  const index = html.indexOf("throw new Error(`boom ${n}`)")
  assert.ok(index >= 0)
  const lines = html.slice(0, index).split("\n")
  const stack = `Error: boom 42\n    at explode (about:srcdoc:${lines.length}:${lines.at(-1)!.length + 1})`
  const input = { kind: "error", message: "boom 42", count: 1, stack, viewHash: viewHash[1], resourceUri: BOARD_URI }
  const sent = await rpc(url, "tools/call", { name: "feedback.view", arguments: input }, { meta: UI_CLIENT }).then(result)
  assert.equal(sent.isError, undefined, JSON.stringify(sent))
  return { resources, read, view: sent.structuredContent }
}

/* ---------------------------------------------------------------- 외부 store (Durable Objects): URL 승인 · Tasks (§10.1) */

/** tests/fixtures/workerd/state-object.ts 의 DO 클래스 */
const STATE_CLASS = "MextStateObject"
/** URL 모드 elicitation 을 선언한 클라이언트 */
const ELICIT_URL = { "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {}, url: {} } } }
/** tasks 확장을 선언한 클라이언트 */
const TASKS_CLIENT = { "io.modelcontextprotocol/clientCapabilities": { elicitation: {}, extensions: { "io.modelcontextprotocol/tasks": {} } } }

/** 승인 페이지 (routes/approve/[id].ts). body 없음 = GET */
async function approvePage(url: string, id: string, method: "GET" | "POST"): Promise<{ status: number; body: any }> {
  const res = await fetch(`${url}/approve/${id}`, { method, headers: { Authorization: `Bearer ${TOKEN}` } })
  return { status: res.status, body: await res.json() }
}

/** ops.deploy 1 라운드 → url 입력 요청의 승인 id · 재시도 옵션 */
async function requestApproval(url: string, target: string): Promise<{ id: string; pageUrl: string; retry: CallOptions }> {
  const first = await call(url, "ops.deploy", { target }, { meta: ELICIT_URL })
  assert.equal(first.resultType, "input_required", JSON.stringify(first))
  const request = first.inputRequests["ask-0"]
  assert.equal(request.params.mode, "url", JSON.stringify(request))
  const pageUrl = String(request.params.url)
  const id = pageUrl.slice(pageUrl.lastIndexOf("/") + 1)
  const retry: CallOptions = { meta: ELICIT_URL, inputResponses: { "ask-0": { action: "accept" } }, ...(first.requestState ? { requestState: first.requestState } : {}) }
  return { id, pageUrl, retry }
}

/** tasks/get (Mcp-Name = taskId) */
function getTask(url: string, taskId: string): Promise<any> {
  return rpc(url, "tasks/get", { taskId }, { headers: { "Mcp-Name": taskId } }).then(result)
}

/* ---------------------------------------------------------------- 시험 */

/** workerd stderr 에 이 문구가 있으면 실패 (전역 범위 금지 동작 · 처리 안 된 예외 · 요청 간 I/O 로 멈춘 코드) */
const FORBIDDEN = /Disallowed|Uncaught|hung/

function suite(date: () => string, label: string): void {
  describe(`workerd · compatibility_date ${label}`, () => {
    let workerd: Workerd
    let urls: Readonly<Record<string, string>>
    before(async () => {
      await setup()
      const module = join(work, `worker-${date()}.mjs`)
      await timed(`bundle ${date()}`, () => bundleWorker(join(project, ".mext/handler.js"), module, { compatibilityDate: date(), projectRoot: project }))
      // Durable Object 서비스 (MextStateObject, 메모리 저장) = s1 · s2 의 외부 store
      const stateModule = join(work, `state-${date()}.mjs`)
      await timed(`bundle state ${date()}`, () => bundleWorker(join(project, "state-object.ts"), stateModule, { compatibilityDate: date(), projectRoot: project }))
      const service = (name: string, bindings: Record<string, string>) => ({ name, module, compatibilityDate: date(), bindings })
      const stored = (name: string) => ({ ...service(name, { MEXT_SECRET: SECRET }), durableObjectBindings: { MEXT_STATE: { className: STATE_CLASS, serviceName: "state" } } })
      workerd = await timed(`workerd start ${date()}`, () =>
        startWorkerd([
          // a · b = 같은 MEXT_SECRET, 서로 다른 isolate. pub = PUBLIC_URL. n1 · n2 = secret 없음
          service("a", { MEXT_SECRET: SECRET }),
          service("b", { MEXT_SECRET: SECRET }),
          service("pub", { MEXT_SECRET: SECRET, PUBLIC_URL: PUBLIC }),
          service("n1", {}),
          service("n2", {}),
          // s1 · s2 = 같은 MEXT_SECRET + 같은 DO store (MEXT_STATE), 서로 다른 isolate. state = DO 클래스만 담은 서비스
          stored("s1"),
          stored("s2"),
          { name: "state", module: stateModule, compatibilityDate: date(), durableObjects: [STATE_CLASS] },
        ]),
      )
      urls = workerd.urls
    })
    after(async () => {
      await workerd?.close()
    })

    test("MCP initialize (2025-11-25) · server/discover · tools/list · tools/call", async () => {
      const init = await fetch(`${urls.a}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-11-25", Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "workerd-test", version: "1" } } }),
      })
      const initResult = await result(init)
      assert.equal(initResult.protocolVersion, "2025-11-25")
      // serverInfo = 기본값 (mcp.name 없음) · 설치된 패키지 버전 (상수, package.json 을 읽지 않는다)
      assert.deepEqual(initResult.serverInfo, { name: "mext", version: packageVersion })

      const discover = await result(await rpc(urls.a!, "server/discover"))
      assert.ok(discover.supportedVersions.includes(VERSION), JSON.stringify(discover))

      const list = await result(await rpc(urls.a!, "tools/list"))
      assert.ok(list.tools.some((t: { name: string }) => t.name === "execute"), JSON.stringify(list.tools.map((t: { name: string }) => t.name)))

      // help = 최상위 명령어 (네임스페이스 notes · feedback 은 따로)
      const help = await call(urls.a!, "help")
      assert.deepEqual(help.structuredContent.commands.map((c: { id: string }) => c.id).sort(), ["fail", "info", "invite", "ping"])
      assert.match(JSON.stringify(help.structuredContent), /"notes"/)
      assert.match(JSON.stringify(help.structuredContent), /"feedback"/)
      assert.deepEqual((await call(urls.a!, "ping", { name: "edge" })).structuredContent, { pong: "edge" })
    })

    test("HTTP route · HTTP API 200", async () => {
      const hello = await fetch(`${urls.a}/hello`)
      assert.equal(hello.status, 200)
      assert.equal((await hello.json()).hello, "workerd")

      const ping = await fetch(`${urls.a}/api/v1/ping?name=api`, { headers: { Authorization: `Bearer ${TOKEN}` } })
      assert.equal(ping.status, 200, await ping.clone().text())
      assert.deepEqual(await ping.json(), { pong: "api" })
      const add = await fetch(`${urls.a}/api/v1/notes`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text: "hi" }),
      })
      assert.equal(add.status, 200, await add.clone().text())
      assert.deepEqual(await add.json(), { text: "hi", by: "workerd-bot" })
    })

    test("auth: 토큰 없음 = 401 + WWW-Authenticate resource_metadata · Bearer = 성공", async () => {
      const prm = (base: string) => `${base}/.well-known/oauth-protected-resource/mcp`
      for (const [name, origin] of [["a", urls.a!], ["pub", PUBLIC]] as const) {
        for (const headers of [{}, SPOOF]) {
          const res = await rpc(urls[name]!, "tools/call", { name: "execute", arguments: { command: "notes.add", args: { text: "x" } } }, { token: null, headers })
          assert.equal(res.status, 401, name)
          assert.match(res.headers.get("www-authenticate") ?? "", new RegExp(`^Bearer .*resource_metadata="${prm(origin).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}"`), name)
          await res.body?.cancel()
        }
      }
      assert.deepEqual((await call(urls.a!, "notes.add", { text: "hi" })).structuredContent, { text: "hi", by: "workerd-bot" })
    })

    test("OAuth PRM resource · ctx.publicUrl: PUBLIC_URL 있음 = 그 origin, 없음 = 요청 origin. 위조 X-Forwarded-* · Forwarded 무시", async () => {
      for (const [name, origin] of [["a", urls.a!], ["pub", PUBLIC]] as const) {
        for (const headers of [{}, SPOOF]) {
          const res = await fetch(`${urls[name]}/.well-known/oauth-protected-resource/mcp`, { headers })
          assert.equal(res.status, 200)
          const body = await res.json()
          assert.equal(body.resource, `${origin}/mcp`, name)
          assert.deepEqual(body.authorization_servers, ["https://auth.example.com"])

          const hello = await (await fetch(`${urls[name]}/hello`, { headers })).json()
          assert.equal(hello.publicUrl, `${origin}/`, name)
          assert.equal(new URL(hello.requestUrl).origin, urls[name], name)

          const info = await call(urls[name]!, "info", {}, { headers })
          assert.equal(info.structuredContent.publicUrl, `${origin}/`, name)
        }
      }
    })

    test("MEXT_SECRET · PUBLIC_URL 텍스트 바인딩 = process.env", async () => {
      const info = (await call(urls.a!, "info")).structuredContent
      assert.equal(info.secret, true)
      assert.equal((await call(urls.n1!, "info")).structuredContent.secret, false)
      // import.meta.url (번들 모듈): 2026-11-17 이후 = file:///bundle/…, 이전 = 없음 → handler.js 폴더 URL undefined
      if (date() >= "2026-11-17") assert.match(info.moduleUrl, /^file:\/\/\/bundle\//)
      else assert.equal(info.moduleUrl, null)
    })

    test("MRTR (ctx.ask 2 라운드): 같은 isolate · secret 공유한 다른 isolate = 성공", async () => {
      const done = { invited: "ada@example.com", team: "core" }
      assert.deepEqual((await inviteAcross(urls.a!, urls.a!)).structuredContent, done)
      assert.deepEqual((await inviteAcross(urls.a!, urls.b!)).structuredContent, done)
      assert.deepEqual((await inviteAcross(urls.b!, urls.pub!)).structuredContent, done)
      // secret 없음 + 같은 isolate = isolate 의 임의 키로 서명 · 검증 = 성공
      assert.deepEqual((await inviteAcross(urls.n1!, urls.n1!)).structuredContent, done)
    })

    test("MRTR 제약: secret 없음 + 다른 isolate = 마지막 라운드 INVALID_ARGUMENT (requestState 서명 불일치)", async () => {
      for (const [first, last] of [["n1", "n2"], ["n1", "a"], ["a", "n1"]] as const) {
        const error = errorOf(await inviteAcross(urls[first]!, urls[last]!))
        assert.equal(error.code, "INVALID_ARGUMENT", `${first} → ${last}`)
        assert.equal(error.issues?.[0]?.path, "requestState", `${first} → ${last}`)
      }
    })

    test("Feedback ref: secret 공유한 다른 isolate = 연결 · secret 없음 + 다른 isolate = 기록되나 연결 없음", async () => {
      assert.equal(await feedbackAcross(urls.a!, urls.a!), "linked:fail:BOOM")
      assert.equal(await feedbackAcross(urls.a!, urls.b!), "linked:fail:BOOM")
      assert.equal(await feedbackAcross(urls.n1!, urls.n1!), "linked:fail:BOOM")
      // 제약 고정: 다른 isolate 의 임의 키 = ref 무효 → status recorded, context.failure 없음 (specs/feedback.md §4)
      assert.equal(await feedbackAcross(urls.n1!, urls.n2!), "unlinked")
      assert.equal(await feedbackAcross(urls.n1!, urls.a!), "unlinked")
    })

    test("화면 · 소스맵: UI resources/read · feedback.view frames = Node createFetchHandler 결과 (폴더 URL 유무 무관)", async () => {
      const node = await observeUi(await nodeReference())
      const worker = await observeUi(urls.a!)
      assert.deepEqual(worker, node)
      const html = readFileSync(join(project, ".mext/ui/board/show.html"), "utf8")
      assert.deepEqual((node.read as { contents: { uri: string; text: string }[] }).contents.map((c) => [c.uri, c.text]), [[BOARD_URI, html]])
      assert.equal((node.view as { id: string }).id, `view:${JSON.stringify({ frames: BOARD_FRAMES, stale: false })}`)
    })

    test("URL 승인 (DO store): isolate A 대기 요청 → isolate B 승인 페이지 grant → 재시도 실행, 재전송 = 실행 없음", async () => {
      const { id, pageUrl, retry } = await requestApproval(urls.s1!, "prod")
      // 승인 URL = approval.url.page (요청 origin 의 /approve/<id>)
      assert.equal(pageUrl, `${urls.s1}/approve/${id}`)
      // 다른 isolate 의 승인 페이지가 대기 요청을 읽는다
      const pending = await approvePage(urls.s2!, id, "GET")
      assert.equal(pending.status, 200, JSON.stringify(pending.body))
      assert.equal(pending.body.command, "ops.deploy")
      assert.deepEqual(pending.body.input, { target: "prod" })
      // 승인 전 재시도 = 다시 url 입력 요청
      const early = await call(urls.s2!, "ops.deploy", { target: "prod" }, retry)
      assert.equal(early.resultType, "input_required", JSON.stringify(early))
      assert.deepEqual((await approvePage(urls.s2!, id, "POST")).body, { ok: true })
      // grant (isolate B 가 저장) → isolate A 의 재시도가 소비해 실행
      assert.deepEqual((await call(urls.s1!, "ops.deploy", { target: "prod" }, retry)).structuredContent, { deployed: "prod", by: "workerd-bot" })
      const replay = await call(urls.s2!, "ops.deploy", { target: "prod" }, retry)
      assert.equal(replay.resultType, "input_required", JSON.stringify(replay))
      // 처리된 요청 = 승인 페이지에서 없음
      assert.equal((await approvePage(urls.s1!, id, "GET")).status, 404)
    })

    test("URL 승인 (DO store): 같은 grant 를 노린 동시 재시도 (isolate 두 개) = 하나만 실행", async () => {
      for (const target of ["stage", "canary"]) {
        const { id, retry } = await requestApproval(urls.s2!, target)
        assert.deepEqual((await approvePage(urls.s1!, id, "POST")).body, { ok: true })
        const results = await Promise.all([urls.s1!, urls.s2!, urls.s1!, urls.s2!].map((url) => call(url, "ops.deploy", { target }, retry)))
        const ran = results.filter((r) => r.structuredContent?.deployed === target)
        assert.equal(ran.length, 1, JSON.stringify(results))
        assert.ok(results.filter((r) => r !== ran[0]).every((r) => r.resultType === "input_required"), JSON.stringify(results))
      }
    })

    test("store 없는 서비스 = 지금 동작: 승인 = ask (confirm), 승인 페이지 404, tasks 확장 미선언", async () => {
      const asked = await call(urls.a!, "ops.deploy", { target: "prod" }, { meta: ELICIT_URL })
      assert.equal(asked.resultType, "input_required", JSON.stringify(asked))
      assert.notEqual(asked.inputRequests["ask-0"].params.mode, "url", JSON.stringify(asked))
      assert.equal((await approvePage(urls.a!, "x", "POST")).status, 404)
      assert.equal((await result(await rpc(urls.a!, "server/discover"))).capabilities.extensions?.["io.modelcontextprotocol/tasks"], undefined)
      assert.deepEqual((await result(await rpc(urls.s1!, "server/discover"))).capabilities.extensions?.["io.modelcontextprotocol/tasks"], {})
    })

    test("Tasks (DO store): isolate A 에서 생성 (waitUntil) → isolate B 의 tasks/get completed · 결과 = 동기 결과", async () => {
      const created = await call(urls.s1!, "ops.build", { name: "app" }, { meta: TASKS_CLIENT })
      assert.equal(created.resultType, "task", JSON.stringify(created))
      assert.equal(created.status, "working")
      const deadline = Date.now() + 10_000
      let task = await getTask(urls.s2!, created.taskId)
      while (task.status === "working" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        task = await getTask(urls.s2!, created.taskId)
      }
      assert.equal(task.status, "completed", JSON.stringify(task))
      assert.deepEqual(task.result.structuredContent, { built: "app", task: true })
      // 같은 명령어의 동기 결과 (tasks 미선언 클라이언트) = task 결과 (ctx.task 만 다르다)
      const sync = await call(urls.s2!, "ops.build", { name: "app" })
      assert.equal(sync.resultType, "complete")
      assert.deepEqual(sync.structuredContent, { built: "app", task: false })
      // 없는 id = 없는 task (-32602)
      const unknown = await readRpc(await rpc(urls.s2!, "tasks/get", { taskId: "AAAAAAAAAAAAAAAAAAAAAA" }, { headers: { "Mcp-Name": "AAAAAAAAAAAAAAAAAAAAAA" } }))
      assert.equal(unknown.error?.code, -32602, JSON.stringify(unknown))
    })

    test("workerd stderr: Disallowed · Uncaught · hung 없음", () => {
      assert.doesNotMatch(workerd.output(), FORBIDDEN, workerd.output())
    })
  })
}

suite(() => latestDate, "latest (workerd package compatibilityDate)")
for (const date of OLDER_DATES) suite(() => date, date)

/* ---------------------------------------------------------------- examples/14-workers */

describe("examples/14-workers: mext build → wrangler 설정 번들 → workerd", () => {
  const DEMO = "demo-workers-token"
  let workerd: Workerd
  let url: string
  /** wrangler.jsonc 의 compatibility_date (예제가 적은 값 그대로) */
  const exampleDate = (): string => /"compatibility_date"\s*:\s*"([^"]+)"/.exec(readFileSync(join(EXAMPLE, "wrangler.jsonc"), "utf8"))![1]!
  before(async () => {
    await setup()
    const date = exampleDate()
    const module = join(work, `example-${date}.mjs`)
    await timed("bundle example", () => bundleWorker(join(example, ".mext/handler.js"), module, { compatibilityDate: date, projectRoot: example }))
    // 서비스 두 개 (같은 MEXT_SECRET) = MRTR 재시도가 다른 isolate 로 가는 배포 상황
    workerd = await startWorkerd([
      { name: "w1", module, compatibilityDate: date, bindings: { MEXT_SECRET: SECRET } },
      { name: "w2", module, compatibilityDate: date, bindings: { MEXT_SECRET: SECRET } },
    ])
    url = workerd.urls.w1!
  })
  after(async () => {
    await workerd?.close()
  })

  test("greet · send (MRTR 2 라운드, 다른 isolate 에서 마무리) · /hello · 401 resource_metadata", async () => {
    // 토큰 없음 = anonymous: readOnly greet 는 된다
    assert.deepEqual((await call(url, "greet", { name: "Ada", excited: true }, { token: null })).structuredContent, { message: "Hello, Ada!" })

    const args = { to: "ada", text: "Deployed to Workers" }
    const round1 = await call(url, "send", args, { token: DEMO })
    assert.equal(round1.resultType, "input_required", JSON.stringify(round1))
    const round2 = await call(url, "send", args, { token: DEMO, inputResponses: { "ask-0": { action: "accept", content: { signature: "obov" } } } })
    assert.equal(round2.resultType, "input_required", JSON.stringify(round2))
    assert.equal(typeof round2.requestState, "string")
    const done = await call(workerd.urls.w2!, "send", args, { token: DEMO, inputResponses: { "ask-1": ACCEPT }, requestState: round2.requestState })
    assert.deepEqual(done.structuredContent, { ...args, signature: "obov", sentBy: "demo-user" })

    const hello = await fetch(`${url}/hello`, { headers: SPOOF })
    assert.equal(hello.status, 200)
    assert.deepEqual(await hello.json(), { hello: "mext on Workers", publicUrl: `${url}/`, mcp: `${url}/mcp` })

    // 잘못된 토큰 = 401 (예제 auth: 토큰 없음 = anonymous, 그 외 = invalid_token)
    const denied = await rpc(url, "tools/call", { name: "execute", arguments: { command: "send", args } }, { token: "wrong", headers: SPOOF })
    assert.equal(denied.status, 401)
    assert.match(denied.headers.get("www-authenticate") ?? "", new RegExp(`resource_metadata="${url}/\\.well-known/oauth-protected-resource/mcp"`))
    await denied.body?.cancel()
    const prm = await (await fetch(`${url}/.well-known/oauth-protected-resource/mcp`)).json()
    assert.equal(prm.resource, `${url}/mcp`)

    assert.doesNotMatch(workerd.output(), FORBIDDEN, workerd.output())
  })
})
