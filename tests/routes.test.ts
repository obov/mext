import { after, before, describe, mock, test } from "node:test"
import assert from "node:assert/strict"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import {
  buildProject,
  createMcpFetchHandler,
  formatBuildSummary,
  loadConfig,
  createRegistry,
  loadRoutes,
  MextBuildError,
  unauthenticated,
  startMcpHttpServer,
  walkRoutes,
  type BuildManifest,
  type McpFetchHandler,
  type McpHttpServer,
} from "@obov/mext"
import { startFromBuild, type FetchHandler } from "@obov/mext/start"

// routes (§12.4): 스캔 · 동적 세그먼트 · 매칭 순서 · 405 · HEAD · 500 + stderr · Origin 무관 · 충돌 빌드 오류 ·
// mext build → start · handler.js (lazy import) · mext dev (routes/ 감시)

const root = join(import.meta.dirname, "..")
const bin = join(root, "packages/mext/src/cli/bin.ts")

let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-routes-"))
  // 산출물 · 소스의 패키지 import (@obov/mext · zod) 가 저장소 node_modules 로 해석되게
  symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
})
after(() => rmSync(tmp, { recursive: true, force: true }))

function writeProject(name: string, files: Record<string, string>): string {
  const dir = join(tmp, name)
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  return dir
}

const PING = `import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({ description: "Ping", input: z.object({}), readOnly: true, execute: () => ({ pong: true }) })
`

const g = globalThis as { __routeLoaded?: string[]; __routeAppCalls?: number }

/** 모듈 최상위의 __routeLoaded 기록 = 그 route 모듈이 import 됨 */
const loaded = (name: string): string => `;(globalThis.__routeLoaded ??= []).push(${JSON.stringify(name)})\n`

const FILES: Record<string, string> = {
  "package.json": `${JSON.stringify({ name: "routes-fixture", private: true, type: "module", dependencies: { "@obov/mext": "*", zod: "*" } })}\n`,
  "mext.config.ts": `export default {
  app: () => ({ name: "acme", calls: (globalThis.__routeAppCalls = (globalThis.__routeAppCalls ?? 0) + 1) }),
}
`,
  "commands/ping.ts": PING,
  "routes/index.ts": `${loaded("index")}export const GET = () => new Response("home")\n`,
  "routes/connect/github.ts": `${loaded("github")}export function GET(request, ctx) {
  return new Response(\`connect \${ctx.app.name} \${request.method}\`, { headers: { "x-route": "github", "content-type": "text/plain" } })
}
export async function POST(request) {
  return Response.json({ received: await request.json() }, { status: 201 })
}
`,
  "routes/items/[id].ts": `${loaded("item")}export const GET = (request, ctx) => Response.json({ params: ctx.params, aborted: ctx.signal.aborted })
export const DELETE = (request, ctx) => new Response(null, { status: 204, headers: { "x-deleted": ctx.params.id } })
`,
  "routes/items/new.ts": `${loaded("new")}export const GET = () => new Response("new item form")\n`,
  "routes/boom.ts": `${loaded("boom")}export function GET() { throw new Error("kaboom") }
export const POST = () => "not a response"
`,
  "routes/_lib.ts": "export const helper = 1\n",
  "routes/connect/github.test.ts": "export const GET = 1\n",
  // routes/ 루트 바로 아래 .well-known 만 route (/.well-known/*). 그 외 `.` 접두 폴더 · 하위 .well-known · `_` 접두 = private
  "routes/.well-known/oauth-authorization-server.ts": `${loaded("as")}export const GET = () => Response.json({ issuer: "https://auth.example.com" }, { headers: { "x-route": "as" } })\n`,
  "routes/.well-known/openid/[name].ts": `${loaded("openid")}export const GET = (request, ctx) => Response.json({ name: ctx.params.name })\n`,
  "routes/.well-known/_lib.ts": "export const helper = 1\n",
  "routes/.well-known/.hidden/x.ts": "export const GET = () => new Response('x')\n",
  "routes/.hidden/x.ts": "export const GET = () => new Response('x')\n",
  "routes/api/.well-known/x.ts": "export const GET = () => new Response('x')\n",
}

const ROUTE_PATHS = [
  "/",
  "/.well-known/oauth-authorization-server",
  "/.well-known/openid/[name]",
  "/boom",
  "/connect/github",
  "/items/[id]",
  "/items/new",
]

/* ---------------------------------------------------------------- 요청 · 비교 */

type Target = string | FetchHandler | McpFetchHandler

async function send(target: Target, path: string, init: RequestInit = {}): Promise<Response> {
  if (typeof target === "string") return fetch(new URL(path, target), init)
  return target.fetch(new Request(new URL(path, "http://mext.test"), init))
}

/** status · 비교할 헤더 · 본문 */
async function exchange(target: Target, path: string, init: RequestInit = {}) {
  const res = await send(target, path, init)
  return {
    status: res.status,
    allow: res.headers.get("allow"),
    route: res.headers.get("x-route"),
    type: (res.headers.get("content-type") ?? "").split(";")[0],
    body: await res.text(),
  }
}

/** handler.js · mext start · mext dev 가 같아야 하는 요청 */
const SCENARIOS: [string, RequestInit?][] = [
  ["/connect/github"],
  ["/connect/github/"],
  ["/connect/github", { method: "HEAD" }],
  ["/connect/github", { method: "POST", body: JSON.stringify({ code: "abc" }), headers: { "content-type": "application/json" } }],
  ["/connect/github", { method: "PUT", body: "x" }],
  ["/connect/github", { headers: { Origin: "https://evil.example" } }],
  ["/items/usr_1"],
  ["/items/a%20b"],
  ["/items/new"],
  ["/.well-known/oauth-authorization-server"],
  ["/.well-known/oauth-authorization-server", { method: "POST" }],
  ["/.well-known/openid/configuration"],
  ["/.well-known/hidden"],
  ["/.well-known/.hidden/x"],
  ["/.hidden/x"],
  ["/api/.well-known/x"],
  ["/items/usr_1", { method: "DELETE" }],
  ["/items"],
  ["/items/a/b"],
  ["/"],
  ["/nope"],
  ["/boom"],
]

async function scenarios(target: Target) {
  const out = []
  for (const [path, init] of SCENARIOS) out.push(await exchange(target, path, init))
  return out
}

/* ---------------------------------------------------------------- 스캔 · 빌드 오류 */

describe("routes/ 스캔", () => {
  test("파일 경로 = URL 경로. index.ts = 폴더 경로 · [name] = 동적 · private · 제외", () => {
    const dir = writeProject("scan", FILES)
    const { routes, issues } = walkRoutes(join(dir, "routes"))
    assert.deepEqual(issues, [])
    assert.deepEqual(routes.map((r) => r.path).sort(), ROUTE_PATHS)
    assert.equal(routes.find((r) => r.path === "/items/[id]")?.file, "items/[id].ts")
    assert.deepEqual(walkRoutes(join(dir, "missing")), { routes: [], issues: [] })
    assert.equal(routes.find((r) => r.path === "/.well-known/oauth-authorization-server")?.file, ".well-known/oauth-authorization-server.ts")
  })

  test(".well-known 만 예외: 루트 바로 아래 폴더 한 곳. 다른 `.` 접두 폴더 · 파일 · 하위 .well-known · `_` 접두 = 무시", () => {
    const dir = writeProject("well-known-scan", {
      "routes/.well-known/index.ts": "export const GET = () => new Response('x')\n",
      "routes/.well-known/security-txt.ts": "export const GET = () => new Response('x')\n",
      "routes/.well-known/acme/[tenant]/index.ts": "export const GET = () => new Response('x')\n",
      "routes/.well-known/.hidden/a.ts": "export const GET = () => new Response('x')\n",
      "routes/.well-known/_private/a.ts": "export const GET = () => new Response('x')\n",
      "routes/.well-known/a.test.ts": "export const GET = 1\n",
      "routes/.well-known/Bad.ts": "export const GET = () => new Response('x')\n",
      "routes/.hidden/a.ts": "export const GET = () => new Response('x')\n",
      "routes/.hidden-file.ts": "export const GET = () => new Response('x')\n",
      "routes/api/.well-known/a.ts": "export const GET = () => new Response('x')\n",
      "routes/_x/.well-known/a.ts": "export const GET = () => new Response('x')\n",
      "routes/well-known/a.ts": "export const GET = () => new Response('x')\n",
    })
    const { routes, issues } = walkRoutes(join(dir, "routes"))
    assert.deepEqual(routes.map((r) => r.path).sort(), ["/.well-known", "/.well-known/acme/[tenant]", "/.well-known/security-txt", "/well-known/a"])
    assert.deepEqual(issues.map((i) => `${i.code} ${i.file}`), ["INVALID_SEGMENT .well-known/Bad.ts"])
    // 파일 .well-known (폴더 아님) = 무시
    const file = writeProject("well-known-file", { "routes/.well-known": "export const GET = () => new Response('x')\n" })
    assert.deepEqual(walkRoutes(join(file, "routes")), { routes: [], issues: [] })
  })

  test("예약 경로 충돌: oauth-protected-resource* · mext · 동적 [name] = ROUTE_CONFLICT (대상 · 해결 안내). 비슷한 이름 · 다른 위치 = 통과", () => {
    const dir = writeProject("well-known-conflict", {
      "routes/.well-known/oauth-protected-resource.ts": "export const GET = () => new Response('x')\n",
      "routes/.well-known/oauth-protected-resource/mcp.ts": "export const GET = () => new Response('x')\n",
      "routes/.well-known/oauth-protected-resource/index.ts": "export const GET = () => new Response('x')\n",
      "routes/.well-known/oauth-protected-resource-x.ts": "export const GET = () => new Response('x')\n",
      "routes/.well-known/mext.ts": "export const GET = () => new Response('x')\n",
      "routes/.well-known/mext/index.ts": "export const GET = () => new Response('x')\n",
      "routes/.well-known/[name].ts": "export const GET = () => new Response('x')\n",
      "routes/.well-known/[a]/[b].ts": "export const GET = () => new Response('x')\n",
      "routes/.well-known/oauth-protected-resource/[x].ts": "export const GET = () => new Response('x')\n",
      "routes/.well-known/mext-info.ts": "export const GET = () => new Response('x')\n",
      "routes/.well-known/openid/[name].ts": "export const GET = () => new Response('x')\n",
      "routes/[tenant]/mext.ts": "export const GET = () => new Response('x')\n",
      "routes/api/mext.ts": "export const GET = () => new Response('x')\n",
      "routes/mext.ts": "export const GET = () => new Response('x')\n",
    })
    const { routes, issues } = walkRoutes(join(dir, "routes"))
    assert.deepEqual(
      issues.map((i) => `${i.code} ${i.file}`).sort(),
      [
        "ROUTE_CONFLICT .well-known/[a]/[b].ts",
        "ROUTE_CONFLICT .well-known/[name].ts",
        "ROUTE_CONFLICT .well-known/mext.ts",
        "ROUTE_CONFLICT .well-known/mext/index.ts",
        "ROUTE_CONFLICT .well-known/oauth-protected-resource-x.ts",
        "ROUTE_CONFLICT .well-known/oauth-protected-resource.ts",
        "ROUTE_CONFLICT .well-known/oauth-protected-resource/[x].ts",
        "ROUTE_CONFLICT .well-known/oauth-protected-resource/index.ts",
        "ROUTE_CONFLICT .well-known/oauth-protected-resource/mcp.ts",
      ].sort(),
    )
    assert.deepEqual(
      routes.map((r) => r.path).sort(),
      ["/.well-known/mext-info", "/.well-known/openid/[name]", "/[tenant]/mext", "/api/mext", "/mext"],
    )
    const message = (file: string): string => issues.find((i) => i.file === file)!.message
    assert.match(message(".well-known/mext.ts"), /^route \/\.well-known\/mext conflicts with \/\.well-known\/mext \(the root metadata \(meta\), answered by mext before routes\/\)\. Rename or move the route$/)
    assert.match(message(".well-known/oauth-protected-resource/mcp.ts"), /conflicts with \/\.well-known\/oauth-protected-resource\*/)
    assert.match(message(".well-known/[name].ts"), /\[name\] also matches this reserved path\. Use literal file names under routes\/\.well-known\//)
  })

  test("/mcp 충돌 · well-known · 같은 경로 · 세그먼트 · export 없음 = 빌드 오류 (한 번에)", async () => {
    const dir = writeProject("conflict", {
      "package.json": FILES["package.json"]!,
      "commands/ping.ts": PING,
      "routes/mcp.ts": "export const GET = () => new Response('x')\n",
      "routes/items/[id].ts": "export const GET = () => new Response('x')\n",
      "routes/items/[slug].ts": "export const GET = () => new Response('x')\n",
      "routes/about.ts": "export const GET = () => new Response('x')\n",
      "routes/about/index.ts": "export const GET = () => new Response('x')\n",
      "routes/Bad.ts": "export const GET = () => new Response('x')\n",
      "routes/a/[x]/[x].ts": "export const GET = () => new Response('x')\n",
      "routes/empty.ts": "export const helper = 1\n",
      "routes/wrong.ts": "export const POST = 'nope'\n",
      "routes/.well-known/oauth-protected-resource.ts": "export const GET = () => new Response('x')\n",
      "routes/.well-known/mext.ts": "export const GET = () => new Response('x')\n",
      "routes/.well-known/[name].ts": "export const GET = () => new Response('x')\n",
    })
    const error = await buildProject({ cwd: dir, outDir: join(dir, ".mext") }).then(
      () => assert.fail("build succeeded"),
      (e: unknown) => e,
    )
    assert.ok(error instanceof MextBuildError, String(error))
    const got = error.issues.map((i) => `${i.code} ${i.file}`).sort()
    assert.deepEqual(got, [
      "DUPLICATE_ROUTE about.ts",
      "DUPLICATE_ROUTE items/[slug].ts",
      "INVALID_ROUTE empty.ts",
      "INVALID_ROUTE wrong.ts",
      "INVALID_SEGMENT Bad.ts",
      "INVALID_SEGMENT a/[x]/[x].ts",
      "ROUTE_CONFLICT .well-known/[name].ts",
      "ROUTE_CONFLICT .well-known/mext.ts",
      "ROUTE_CONFLICT .well-known/oauth-protected-resource.ts",
      "ROUTE_CONFLICT mcp.ts",
    ])
    assert.match(error.message, /ROUTE_CONFLICT mcp\.ts: route \/mcp conflicts with the MCP endpoint/)
    // mcp/index.ts 도 같은 경로
    const nested = writeProject("conflict-index", { "routes/mcp/index.ts": "export const GET = () => new Response('x')\n" })
    assert.deepEqual(
      walkRoutes(join(nested, "routes")).issues.map((i) => i.code),
      ["ROUTE_CONFLICT"],
    )
  })

  test("routesDir 설정 · 폴더 없음 = route 없음 (빌드 성공, manifest.routes 생략)", async () => {
    const dir = writeProject("routes-dir", {
      "package.json": FILES["package.json"]!,
      "mext.config.ts": `export default { routesDir: "web" }\n`,
      "commands/ping.ts": PING,
      "routes/ignored.ts": "export const GET = () => new Response('x')\n",
      "web/hello.ts": "export const GET = () => new Response('hello')\n",
    })
    const result = await buildProject({ cwd: dir, outDir: join(dir, ".mext") })
    assert.deepEqual(result.manifest.routes?.map((r) => r.path), ["/hello"])
    const none = writeProject("no-routes", { "package.json": FILES["package.json"]!, "commands/ping.ts": PING })
    assert.equal((await buildProject({ cwd: none, outDir: join(none, ".mext") })).manifest.routes, undefined)
  })
})

/* ---------------------------------------------------------------- HTTP 처리 (dev 와 같은 eager routes) */

describe("route 처리 (createMcpFetchHandler + loadRoutes)", () => {
  let handler: McpFetchHandler
  let reported = 0
  before(async () => {
    const dir = writeProject("http", FILES)
    g.__routeAppCalls = 0
    const config = (await import(pathToFileURL(join(dir, "mext.config.ts")).href)) as { default: { app: () => object } }
    handler = createMcpFetchHandler({
      registry: createRegistry({ commands: [] }),
      app: config.default.app,
      routes: await loadRoutes(join(dir, "routes")),
      instrumentation: { onCommandError: () => void reported++ },
    })
  })
  after(() => handler.close())

  test("GET /connect/github · /items/[id] (ctx.params · app · signal) · 고정 세그먼트 우선 · 끝 /", async () => {
    const github = await exchange(handler, "/connect/github")
    assert.deepEqual(github, { status: 200, allow: null, route: "github", type: "text/plain", body: "connect acme GET" })
    assert.deepEqual(await exchange(handler, "/connect/github/"), github)
    assert.deepEqual(JSON.parse((await exchange(handler, "/items/usr_1")).body), { params: { id: "usr_1" }, aborted: false })
    assert.deepEqual(JSON.parse((await exchange(handler, "/items/a%20b")).body).params, { id: "a b" })
    assert.equal((await exchange(handler, "/items/new")).body, "new item form")
    assert.equal((await exchange(handler, "/")).body, "home")
    const deleted = await send(handler, "/items/x1", { method: "DELETE" })
    assert.equal(deleted.status, 204)
    assert.equal(deleted.headers.get("x-deleted"), "x1")
    // ctx.app = 프로세스당 1회
    assert.equal(g.__routeAppCalls, 1)
  })

  test("export 없는 메서드 = 405 + Allow. HEAD = GET 의 본문 제거", async () => {
    const put = await exchange(handler, "/connect/github", { method: "PUT", body: "x" })
    assert.equal(put.status, 405)
    assert.equal(put.allow, "GET, POST, HEAD")
    assert.equal((await exchange(handler, "/items/new", { method: "POST" })).allow, "GET, HEAD")
    assert.equal((await exchange(handler, "/connect/github", { method: "OPTIONS" })).status, 405)
    const head = await send(handler, "/connect/github", { method: "HEAD" })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get("x-route"), "github")
    assert.equal(await head.text(), "")
    const post = await exchange(handler, "/connect/github", {
      method: "POST",
      body: JSON.stringify({ code: "abc" }),
      headers: { "content-type": "application/json" },
    })
    assert.deepEqual([post.status, JSON.parse(post.body)], [201, { received: { code: "abc" } }])
  })

  test("예외 · Response 아닌 반환 = 500 + stderr, onCommandError 미보고", async () => {
    const logged: string[] = []
    const spy = mock.method(console, "error", (line: string) => void logged.push(line))
    try {
      assert.deepEqual(await exchange(handler, "/boom"), {
        status: 500,
        allow: null,
        route: null,
        type: "text/plain",
        body: "Internal Server Error\n",
      })
      assert.equal((await exchange(handler, "/boom", { method: "POST" })).status, 500)
    } finally {
      spy.mock.restore()
    }
    assert.equal(logged.length, 2)
    assert.match(logged[0]!, /^route GET \/boom: Error: kaboom/)
    assert.match(logged[1]!, /^route POST \/boom: TypeError: route POST \/boom did not return a Response/)
    assert.equal(reported, 0)
  })

  test("Origin 검사 없음 (MCP 는 403). 없는 경로 = 404, /mcp GET = 405 (기존 그대로)", async () => {
    const evil = { headers: { Origin: "https://evil.example" } }
    assert.equal((await exchange(handler, "/connect/github", evil)).status, 200)
    assert.equal((await exchange(handler, "/mcp", { method: "POST", ...evil })).status, 403)
    const missing = await exchange(handler, "/nope")
    assert.equal(missing.status, 404)
    assert.match(missing.body, /The MCP endpoint is POST \/mcp/)
    assert.equal((await exchange(handler, "/items")).status, 404)
    assert.equal((await exchange(handler, "/items/a/b")).status, 404)
    assert.equal((await exchange(handler, "/mcp")).status, 405)
  })
})

describe("routes/.well-known (§12.4) 처리 순서 · Host · export", () => {
  const files = {
    "routes/.well-known/oauth-authorization-server.ts": `export const GET = () => Response.json({ issuer: "https://auth.example.com" })\n`,
    "routes/.well-known/guarded.ts": `export const auth = true
export const origin = true
export const GET = (request, ctx) => Response.json({ id: ctx.principal.id })
`,
  }
  let handler: McpFetchHandler
  before(async () => {
    const dir = writeProject("well-known-http", files)
    handler = createMcpFetchHandler({
      registry: createRegistry({ commands: [] }),
      routes: await loadRoutes(join(dir, "routes")),
      oauth: { authorizationServers: ["https://auth.example.com"] },
      auth: async ({ authorization }) => {
        if (authorization === "Bearer good") return { id: "user_1", kind: "token", scopes: [], actor: { kind: "human" } }
        throw unauthenticated("invalid_token")
      },
      server: { allowedHosts: ["mext.test"], allowedOrigins: ["https://app.example.com"] },
      meta: { access: "public", info: { name: "studio", builtAt: "2026-11-12T08:00:00Z", environment: "production" } },
    })
  })
  after(() => handler.close())

  test("GET /.well-known/<name> = route 응답. mext 소유 경로 (보호 자원 메타 · /.well-known/mext) 가 먼저, 그 외 well-known 은 404", async () => {
    const as = await send(handler, "/.well-known/oauth-authorization-server")
    assert.deepEqual([as.status, await as.json()], [200, { issuer: "https://auth.example.com" }])
    assert.equal((await send(handler, "/.well-known/oauth-authorization-server", { method: "POST" })).status, 405)
    const resource = await send(handler, "/.well-known/oauth-protected-resource/mcp")
    assert.equal(resource.status, 200)
    assert.deepEqual(((await resource.json()) as { authorization_servers: string[] }).authorization_servers, ["https://auth.example.com"])
    const meta = await send(handler, "/.well-known/mext")
    assert.equal(meta.status, 200)
    assert.equal(((await meta.json()) as { name?: string }).name, "studio")
    assert.equal((await send(handler, "/.well-known/nope")).status, 404)
  })

  test("Host 검사 = 다른 route 와 같다 (allowedHosts 밖 = 403), export auth · origin 적용", async () => {
    const outside = await send(handler, "http://evil.test/.well-known/oauth-authorization-server")
    assert.equal(outside.status, 403)
    assert.equal(((await outside.json()) as { error: { reason: string } }).error.reason, "host")
    assert.equal((await send(handler, "/.well-known/guarded")).status, 401)
    assert.equal((await send(handler, "/.well-known/guarded", { headers: { Authorization: "Bearer good", Origin: "https://evil.example" } })).status, 403)
    const ok = await send(handler, "/.well-known/guarded", { headers: { Authorization: "Bearer good" } })
    assert.deepEqual([ok.status, await ok.json()], [200, { id: "user_1" }])
  })
})

/* ---------------------------------------------------------------- export auth · origin */

const g2 = globalThis as { __guardRoute?: unknown; __hookCalls?: number }

const GUARD_FILES: Record<string, string> = {
  "package.json": FILES["package.json"]!,
  "mext.config.ts": `import { ANONYMOUS, unauthenticated } from "@obov/mext"
export default {
  server: { allowedOrigins: ["loopback", "https://app.example.com"] },
  async auth({ authorization, route }) {
    globalThis.__guardRoute = route
    if (authorization === undefined) return ANONYMOUS
    if (authorization === "Bearer good") return { id: "user_1", kind: "token", scopes: ["reports:read"], actor: { kind: "human" } }
    if (authorization === "Bearer boom") throw new Error("auth exploded")
    throw unauthenticated("invalid_token")
  },
}
`,
  "commands/ping.ts": PING,
  "routes/me.ts": `export const auth = true
export const GET = (request, ctx) => Response.json({ principal: ctx.principal })
`,
  "routes/maybe.ts": `export const auth = "optional"
export const GET = (request, ctx) => Response.json({ id: ctx.principal.id, kind: ctx.principal.kind })
`,
  "routes/hook.ts": `export const origin = true
export const POST = (request, ctx) => {
  globalThis.__hookCalls = (globalThis.__hookCalls ?? 0) + 1
  return Response.json({ principal: ctx.principal ?? null })
}
`,
  "routes/both.ts": `export const origin = true
export const auth = true
export const GET = (request, ctx) => Response.json({ id: ctx.principal.id })
`,
  "routes/open.ts": `export const auth = false
export const GET = (request, ctx) => Response.json({ principal: ctx.principal ?? null })
`,
}

describe("route export auth · origin (§12.4)", () => {
  let dir: string
  let handler: McpFetchHandler
  const errors: string[] = []
  const bearer = (token: string): RequestInit => ({ headers: { Authorization: `Bearer ${token}` } })
  before(async () => {
    dir = writeProject("guard", GUARD_FILES)
    const config = (await import(pathToFileURL(join(dir, "mext.config.ts")).href)) as { default: Parameters<typeof createMcpFetchHandler>[0] }
    handler = createMcpFetchHandler({
      registry: createRegistry({ commands: [] }),
      routes: await loadRoutes(join(dir, "routes")),
      ...(config.default.auth ? { auth: config.default.auth } : {}),
      server: { allowedOrigins: ["loopback", "https://app.example.com"] },
      oauth: { authorizationServers: ["https://auth.example.com"] },
      onerror: (error) => void errors.push(error.message),
    })
  })
  after(() => handler.close())

  test("auth = true: 토큰 없음 · 잘못된 토큰 = 401 + WWW-Authenticate, 올바른 토큰 = ctx.principal. auth 인자 route", async () => {
    const none = await send(handler, "/me")
    assert.equal(none.status, 401)
    assert.equal(none.headers.get("www-authenticate"), 'Bearer resource_metadata="http://mext.test/.well-known/oauth-protected-resource/mcp"')
    assert.deepEqual(await none.json(), { error: { code: "UNAUTHENTICATED", message: "Authentication required.", reason: "missing_token" } })
    const bad = await send(handler, "/me", bearer("nope"))
    assert.equal(bad.status, 401)
    assert.match(bad.headers.get("www-authenticate")!, /^Bearer error="invalid_token", resource_metadata=/)
    assert.equal(((await bad.json()) as { error: { reason: string } }).error.reason, "invalid_token")
    const good = await send(handler, "/me", bearer("good"))
    assert.equal(good.status, 200)
    assert.deepEqual(await good.json(), {
      principal: { id: "user_1", kind: "token", scopes: ["reports:read"], actor: { kind: "human" } },
    })
    assert.deepEqual(g2.__guardRoute, { method: "GET", path: "/me" })
    const head = await send(handler, "/me", { method: "HEAD" })
    assert.deepEqual([head.status, await head.text()], [401, ""])
  })

  test('auth = "optional": 토큰 없음 = anonymous 주체, 잘못된 토큰 = 401. auth 예외 = 500 + onerror', async () => {
    assert.deepEqual(await (await send(handler, "/maybe")).json(), { id: "anonymous", kind: "anonymous" })
    assert.deepEqual(await (await send(handler, "/maybe", bearer("good"))).json(), { id: "user_1", kind: "token" })
    assert.equal((await send(handler, "/maybe", bearer("nope"))).status, 401)
    errors.length = 0
    const boom = await exchange(handler, "/me", bearer("boom"))
    assert.deepEqual([boom.status, boom.body], [500, "Internal Server Error\n"])
    assert.deepEqual(errors, ["auth exploded"])
  })

  test("origin = true: 허용 밖 Origin = 403 (핸들러 미실행), loopback · 허용 출처 · Origin 없음 = 통과. 순서 Origin → auth", async () => {
    g2.__hookCalls = 0
    const post = (origin?: string): RequestInit => ({ method: "POST", body: "{}", headers: origin ? { Origin: origin } : {} })
    const evil = await send(handler, "/hook", post("https://evil.example"))
    assert.equal(evil.status, 403)
    assert.deepEqual(await evil.json(), {
      error: { code: "REQUEST_REJECTED", message: "Forbidden: origin https://evil.example is not allowed.", reason: "origin" },
    })
    assert.equal(g2.__hookCalls, 0)
    for (const origin of [undefined, "http://localhost:5173", "https://app.example.com"]) {
      const res = await send(handler, "/hook", post(origin))
      assert.equal(res.status, 200, String(origin))
      assert.deepEqual(await res.json(), { principal: null })
    }
    assert.equal(g2.__hookCalls, 3)
    // Origin 이 auth 보다 먼저: 올바른 토큰이어도 403
    assert.equal((await send(handler, "/both", { headers: { Origin: "https://evil.example", Authorization: "Bearer good" } })).status, 403)
    assert.equal((await send(handler, "/both", { headers: { Origin: "https://evil.example" } })).status, 403)
    assert.deepEqual(await (await send(handler, "/both", bearer("good"))).json(), { id: "user_1" })
    // export 없음 · false = 지금과 같다 (Origin · auth 없음, principal 없음)
    const open = await send(handler, "/open", { headers: { Origin: "https://evil.example", Authorization: "Bearer nope" } })
    assert.deepEqual([open.status, await open.json()], [200, { principal: null }])
  })

  test("설정 auth 없음: auth = true = 모든 요청 401 + 경고 1회 (route 마다), optional = anonymous", async () => {
    const warnings: string[] = []
    const bare = createMcpFetchHandler({
      registry: createRegistry({ commands: [] }),
      routes: await loadRoutes(join(dir, "routes")),
      onerror: (error) => void warnings.push(error.message),
    })
    try {
      assert.equal((await send(bare, "/me", bearer("good"))).status, 401)
      assert.equal((await send(bare, "/me")).status, 401)
      assert.equal((await send(bare, "/me")).headers.get("www-authenticate"), "Bearer")
      assert.deepEqual(await (await send(bare, "/maybe", bearer("good"))).json(), { id: "anonymous", kind: "anonymous" })
      assert.deepEqual(warnings, ["route /me: auth = true (export auth or routes.auth) but mext.config.ts has no auth. Every request is 401"])
    } finally {
      await bare.close()
    }
  })

  test("export auth · origin 형식 오류 = 빌드 오류 INVALID_ROUTE", async () => {
    const bad = writeProject("guard-invalid", {
      "package.json": FILES["package.json"]!,
      "commands/ping.ts": PING,
      "routes/a.ts": "export const auth = 1\nexport const GET = () => new Response('x')\n",
      "routes/b.ts": "export const origin = 'yes'\nexport const GET = () => new Response('x')\n",
      "routes/c.ts": "export const auth = 'required'\nexport const GET = () => new Response('x')\n",
    })
    const error = await buildProject({ cwd: bad, outDir: join(bad, ".mext") }).then(
      () => assert.fail("build succeeded"),
      (e: unknown) => e,
    )
    assert.ok(error instanceof MextBuildError, String(error))
    assert.deepEqual(
      error.issues.map((i) => `${i.code} ${i.file} ${i.message}`).sort(),
      [
        'INVALID_ROUTE a.ts export auth must be true, false or "optional"',
        "INVALID_ROUTE b.ts export origin must be a boolean",
        'INVALID_ROUTE c.ts export auth must be true, false or "optional"',
      ],
    )
  })

  test("mext build → handler.js (lazy 모듈) = 같은 판정", async () => {
    const outDir = join(dir, ".mext")
    await buildProject({ cwd: dir, outDir })
    const built = ((await import(pathToFileURL(join(outDir, "handler.js")).href)) as { default: FetchHandler }).default
    assert.equal((await send(built, "/me")).status, 401)
    assert.deepEqual(await (await send(built, "/me", bearer("good"))).json(), {
      principal: { id: "user_1", kind: "token", scopes: ["reports:read"], actor: { kind: "human" } },
    })
    assert.equal((await send(built, "/hook", { method: "POST", headers: { Origin: "https://evil.example" } })).status, 403)
    assert.equal((await send(built, "/hook", { method: "POST", headers: { Origin: "https://app.example.com" } })).status, 200)
  })
})

/* ---------------------------------------------------------------- export maxBodyBytes */

const g3 = globalThis as { __uploadCalls?: number }

const BODY_FILES: Record<string, string> = {
  "package.json": FILES["package.json"]!,
  "commands/ping.ts": PING,
  "routes/upload.ts": `export const maxBodyBytes = 16
export async function POST(request) {
  globalThis.__uploadCalls = (globalThis.__uploadCalls ?? 0) + 1
  return Response.json({ size: (await request.text()).length })
}
`,
  "routes/swallow.ts": `export const maxBodyBytes = 16
export async function POST(request) {
  try {
    await request.arrayBuffer()
  } catch {
    return new Response("read failed", { status: 400 })
  }
  return new Response("ok")
}
`,
  "routes/server-limit.ts": `export const maxBodyBytes = true
export const POST = async (request) => Response.json({ size: (await request.text()).length })
`,
  "routes/free.ts": `export const POST = async (request) => Response.json({ size: (await request.text()).length })
`,
}

describe("route export maxBodyBytes (§12.4 본문 상한)", () => {
  let server: McpHttpServer
  let base: string
  before(async () => {
    const dir = writeProject("body", BODY_FILES)
    server = await startMcpHttpServer({
      registry: createRegistry({ commands: [] }),
      routes: await loadRoutes(join(dir, "routes")),
      server: { port: 0, maxBodyBytes: 32 },
    })
    base = server.url.replace(/\/mcp$/, "")
  })
  after(() => server.close())

  /** Content-Length 없는 스트림 본문 (chunked) */
  const chunked = (parts: string[]): RequestInit =>
    ({
      method: "POST",
      body: new ReadableStream({
        start(controller) {
          for (const p of parts) controller.enqueue(new TextEncoder().encode(p))
          controller.close()
        },
      }),
      duplex: "half",
    }) as RequestInit

  test("Content-Length 초과 = 핸들러 실행 전 413, 이하 = 핸들러", async () => {
    g3.__uploadCalls = 0
    const over = await fetch(`${base}/upload`, { method: "POST", body: "x".repeat(17) })
    assert.equal(over.status, 413)
    assert.deepEqual(await over.json(), { error: { code: "REQUEST_REJECTED", message: "Request body too large.", reason: "too_large", limit: 16 } })
    assert.equal(g3.__uploadCalls, 0)
    assert.deepEqual(await (await fetch(`${base}/upload`, { method: "POST", body: "x".repeat(16) })).json(), { size: 16 })
    assert.equal(g3.__uploadCalls, 1)
  })

  test("스트림 초과 = 본문 읽기 실패 → 413 (핸들러가 오류를 잡고 응답해도), 이하 = 그대로", async () => {
    const over = await fetch(`${base}/upload`, chunked(["x".repeat(10), "y".repeat(10)]))
    assert.equal(over.status, 413)
    assert.equal(((await over.json()) as { error: { limit: number } }).error.limit, 16)
    const swallowed = await fetch(`${base}/swallow`, chunked(["x".repeat(10), "y".repeat(10)]))
    assert.deepEqual([swallowed.status, ((await swallowed.json()) as { error: { reason: string } }).error.reason], [413, "too_large"])
    assert.deepEqual(await (await fetch(`${base}/upload`, chunked(["x".repeat(8), "y".repeat(8)]))).json(), { size: 16 })
    assert.equal((await fetch(`${base}/swallow`, chunked(["x"]))).status, 200)
  })

  test("true = server.maxBodyBytes. export 없음 = 상한 없음 (server.maxBodyBytes 는 /mcp 만)", async () => {
    assert.equal((await fetch(`${base}/server-limit`, { method: "POST", body: "x".repeat(33) })).status, 413)
    assert.deepEqual(await (await fetch(`${base}/server-limit`, { method: "POST", body: "x".repeat(32) })).json(), { size: 32 })
    const big = 5 * 1024 * 1024
    assert.deepEqual(await (await fetch(`${base}/free`, { method: "POST", body: "x".repeat(big) })).json(), { size: big })
    assert.equal((await fetch(server.url, { method: "POST", body: "x".repeat(33) })).status, 413)
  })

  test("mext build → handler.js: mext.config.ts server.maxBodyBytes = /mcp · export maxBodyBytes = true 의 상한", async () => {
    const dir = writeProject("body-build", { ...BODY_FILES, "mext.config.ts": "export default { server: { maxBodyBytes: 32 } }\n" })
    const outDir = join(dir, ".mext")
    await buildProject({ cwd: dir, outDir })
    const built = ((await import(pathToFileURL(join(outDir, "handler.js")).href)) as { default: FetchHandler }).default
    assert.equal((await send(built, "/mcp", { method: "POST", body: "x".repeat(33) })).status, 413)
    assert.equal((await send(built, "/server-limit", { method: "POST", body: "x".repeat(33) })).status, 413)
    assert.deepEqual(await (await send(built, "/server-limit", { method: "POST", body: "x".repeat(32) })).json(), { size: 32 })
    assert.equal((await send(built, "/upload", { method: "POST", body: "x".repeat(17) })).status, 413)
  })

  test("export maxBodyBytes 형식 오류 = INVALID_ROUTE", async () => {
    const bad = writeProject("body-invalid", {
      "package.json": FILES["package.json"]!,
      "commands/ping.ts": PING,
      "routes/a.ts": "export const maxBodyBytes = 0\nexport const POST = () => new Response('x')\n",
      "routes/b.ts": "export const maxBodyBytes = '1mb'\nexport const POST = () => new Response('x')\n",
    })
    const error = await buildProject({ cwd: bad, outDir: join(bad, ".mext") }).then(
      () => assert.fail("build succeeded"),
      (e: unknown) => e,
    )
    assert.ok(error instanceof MextBuildError, String(error))
    assert.deepEqual(
      error.issues.map((i) => `${i.code} ${i.file}`).sort(),
      ["INVALID_ROUTE a.ts", "INVALID_ROUTE b.ts"],
    )
    assert.match(error.message, /export maxBodyBytes must be a positive integer \(bytes\) or a boolean/)
  })
})

/* ---------------------------------------------------------------- mext build → handler.js · mext start */

/* ---------------------------------------------------------------- 설정 routes 기본값 */

const DEFAULTS_FILES: Record<string, string> = {
  "package.json": FILES["package.json"]!,
  "mext.config.ts": `import { ANONYMOUS, unauthenticated } from "@obov/mext"
export default {
  server: { allowedOrigins: ["loopback"], maxBodyBytes: 32 },
  routes: { auth: true, origin: true, maxBodyBytes: 16 },
  async auth({ authorization }) {
    if (authorization === undefined) return ANONYMOUS
    if (authorization === "Bearer good") return { id: "user_1", kind: "token", scopes: [] }
    throw unauthenticated("invalid_token")
  },
}
`,
  "commands/ping.ts": PING,
  // export 없음 = 설정 기본값 (auth · origin · 16 바이트)
  "routes/plain.ts": `export const GET = (request, ctx) => Response.json({ id: ctx.principal.id })
export const POST = async (request, ctx) => Response.json({ size: (await request.text()).length })
`,
  // export 로 끄기 (false 도 덮어쓴다)
  "routes/webhook.ts": `export const auth = false
export const origin = false
export const maxBodyBytes = false
export const POST = async (request, ctx) => Response.json({ size: (await request.text()).length, principal: ctx.principal ?? null })
`,
  // 키별 독립: auth 만 덮어쓰고 origin · maxBodyBytes 는 설정 값
  "routes/maybe.ts": `export const auth = "optional"
export const POST = async (request, ctx) => Response.json({ kind: ctx.principal.kind, size: (await request.text()).length })
`,
  "routes/server-limit.ts": `export const maxBodyBytes = true
export const POST = async (request) => Response.json({ size: (await request.text()).length })
`,
}

describe("설정 routes 기본값 (§12.4)", () => {
  let dir: string
  let dev: McpFetchHandler
  let built: FetchHandler
  let manifest: BuildManifest
  let summary: string
  const token = { Authorization: "Bearer good" }
  const post = (body: string, headers: Record<string, string> = {}): RequestInit => ({ method: "POST", headers, body })
  before(async () => {
    dir = writeProject("defaults", DEFAULTS_FILES)
    const config = await loadConfig(dir)
    dev = createMcpFetchHandler({
      registry: createRegistry({ commands: [] }),
      routes: await loadRoutes(join(dir, "routes")),
      auth: config.auth!,
      server: { allowedOrigins: config.server!.allowedOrigins!, maxBodyBytes: config.server!.maxBodyBytes! },
      routeDefaults: config.routes!,
    })
    const result = await buildProject({ cwd: dir, outDir: join(dir, ".mext") })
    manifest = result.manifest
    summary = formatBuildSummary(result, dir)
    built = ((await import(pathToFileURL(join(dir, ".mext", "handler.js")).href)) as { default: FetchHandler }).default
  })
  after(() => dev.close())

  for (const [name, target] of [
    ["mext dev (loadRoutes)", () => dev],
    ["mext build → handler.js", () => built],
  ] as const) {
    test(`${name}: export 없는 route = 설정 auth · origin · maxBodyBytes`, async () => {
      assert.equal((await send(target(), "/plain")).status, 401)
      assert.deepEqual(await (await send(target(), "/plain", { headers: token })).json(), { id: "user_1" })
      assert.equal((await send(target(), "/plain", { headers: { ...token, Origin: "https://evil.example" } })).status, 403)
      assert.equal((await send(target(), "/plain", post("x".repeat(17), token))).status, 413)
      assert.deepEqual(await (await send(target(), "/plain", post("x".repeat(16), token))).json(), { size: 16 })
    })

    test(`${name}: export false = 설정 기본값을 끈다 · 키별 독립 · true = server.maxBodyBytes`, async () => {
      const hook = await send(target(), "/webhook", post("x".repeat(100), { Origin: "https://evil.example" }))
      assert.deepEqual(await hook.json(), { size: 100, principal: null })
      assert.deepEqual(await (await send(target(), "/maybe", post("ok"))).json(), { kind: "anonymous", size: 2 })
      assert.equal((await send(target(), "/maybe", post("ok", { Origin: "https://evil.example" }))).status, 403)
      assert.equal((await send(target(), "/maybe", post("x".repeat(17)))).status, 413)
      assert.equal((await send(target(), "/server-limit", post("x".repeat(32), token))).status, 200)
      assert.equal((await send(target(), "/server-limit", post("x".repeat(33), token))).status, 413)
    })
  }

  test("manifest routes[] = 적용 값 (true = server.maxBodyBytes 값) · 빌드 출력 Auth · Origin · Body 열", () => {
    assert.deepEqual(
      manifest.routes!.map(({ path, auth, origin, maxBodyBytes }) => ({ path, auth, origin, maxBodyBytes })),
      [
        { path: "/maybe", auth: "optional", origin: true, maxBodyBytes: 16 },
        { path: "/plain", auth: true, origin: true, maxBodyBytes: 16 },
        { path: "/server-limit", auth: true, origin: true, maxBodyBytes: 32 },
        { path: "/webhook", auth: false, origin: false, maxBodyBytes: false },
      ],
    )
    const rows = summary.split("\n").filter((l) => /^\s+(Route|\/)/.test(l)).map((l) => l.trim().split(/\s{2,}/))
    assert.deepEqual(rows, [
      ["Route", "Methods", "Auth", "Origin", "Body"],
      ["/maybe", "POST", "optional", "yes", "16 B"],
      ["/plain", "GET · POST", "yes", "yes", "16 B"],
      ["/server-limit", "POST", "yes", "yes", "32 B"],
      ["/webhook", "POST", "-", "-", "-"],
    ])
  })

  test("mext.config.ts routes 형식 오류 = 설정 오류", async () => {
    for (const [i, value] of ["true", "{ auth: 'yes' }", "{ origin: 1 }", "{ maxBodyBytes: 0 }", "{ cors: true }"].entries()) {
      const sub = join(dir, "bad", String(i))
      mkdirSync(sub, { recursive: true })
      writeFileSync(join(sub, "mext.config.ts"), `export default { routes: ${value} }\n`)
      await assert.rejects(loadConfig(sub), /mext\.config\.ts: routes/, value)
    }
  })
})

/** export · 설정 기본값 없음 = 적용 값 전부 false (manifest 표시) */
const NONE = { auth: false, origin: false, maxBodyBytes: false } as const

describe("mext build → handler.js · mext start (server.js)", () => {
  let dir: string
  let outDir: string
  let manifest: BuildManifest
  let dev: Awaited<ReturnType<typeof scenarios>>
  before(async () => {
    dir = writeProject("build", FILES)
    outDir = join(dir, ".mext")
    await buildProject({ cwd: dir, outDir })
    manifest = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8"))
    const devHandler = createMcpFetchHandler({
      registry: createRegistry({ commands: [] }),
      app: () => ({ name: "acme" }),
      routes: await loadRoutes(join(dir, "routes")),
    })
    const spy = mock.method(console, "error", () => {})
    try {
      dev = await scenarios(devHandler)
    } finally {
      spy.mock.restore()
      await devHandler.close()
    }
  })

  test("manifest.routes = 경로 · 파일 · 메서드 · 모듈 (경로 순, [name] → _name_)", () => {
    assert.deepEqual(manifest.routes, [
      { path: "/", file: "index.ts", methods: ["GET"], module: "routes/index.js", ...NONE },
      { path: "/.well-known/oauth-authorization-server", file: ".well-known/oauth-authorization-server.ts", methods: ["GET"], module: "routes/.well-known/oauth-authorization-server.js", ...NONE },
      { path: "/.well-known/openid/[name]", file: ".well-known/openid/[name].ts", methods: ["GET"], module: "routes/.well-known/openid/_name_.js", ...NONE },
      { path: "/boom", file: "boom.ts", methods: ["GET", "POST"], module: "routes/boom.js", ...NONE },
      { path: "/connect/github", file: "connect/github.ts", methods: ["GET", "POST"], module: "routes/connect/github.js", ...NONE },
      { path: "/items/[id]", file: "items/[id].ts", methods: ["GET", "DELETE"], module: "routes/items/_id_.js", ...NONE },
      { path: "/items/new", file: "items/new.ts", methods: ["GET"], module: "routes/items/new.js", ...NONE },
    ])
    for (const r of manifest.routes!) assert.ok(readFileSync(join(outDir, r.module), "utf8").length > 0, r.module)
  })

  test("handler.js = dev 결과. route 모듈은 그 경로의 첫 요청에서 import, 405 는 import 없음", async () => {
    const handler = ((await import(pathToFileURL(join(outDir, "handler.js")).href)) as { default: FetchHandler }).default
    g.__routeLoaded = []
    assert.equal((await exchange(handler, "/items/new", { method: "POST" })).status, 405)
    assert.deepEqual(g.__routeLoaded, [])
    assert.equal((await exchange(handler, "/connect/github")).body, "connect acme GET")
    assert.deepEqual(g.__routeLoaded, ["github"])
    const spy = mock.method(console, "error", () => {})
    try {
      assert.deepEqual(await scenarios(handler), dev)
    } finally {
      spy.mock.restore()
    }
  })

  test("mext start (startFromBuild, HTTP) = dev 결과", async () => {
    const controller = new AbortController()
    let stderr = ""
    let listening!: (url: string) => void
    const ready = new Promise<string>((resolve) => (listening = resolve))
    const exited = startFromBuild(outDir, {
      argv: ["--port", "0"],
      env: { MEXT_SECRET: "x".repeat(32) },
      signal: controller.signal,
      stderr: {
        write(chunk: string) {
          stderr += chunk
          const url = /listening on (\S+)/.exec(stderr)?.[1]
          if (url) listening(url)
        },
      },
    })
    const url = await ready
    const spy = mock.method(console, "error", () => {})
    try {
      assert.deepEqual(await scenarios(url), dev)
    } finally {
      spy.mock.restore()
      controller.abort()
    }
    assert.equal(await exited, 0)
  })
})

/* ---------------------------------------------------------------- mext dev */

describe("mext dev: routes/ 응답 · 감시", () => {
  let child: ChildProcessWithoutNullStreams
  let stderr = ""
  const until = async (check: () => boolean, what: string): Promise<void> => {
    const deadline = Date.now() + 15_000
    while (!check()) {
      if (Date.now() > deadline) assert.fail(`timeout waiting for ${what}\n${stderr}`)
      await new Promise((r) => setTimeout(r, 25))
    }
  }
  after(() => child?.kill())

  test("GET /connect/github · /items/[id] 응답, routes/ 파일 추가 → 재시작 후 새 경로", async () => {
    const dir = writeProject("dev", FILES)
    child = spawn(process.execPath, [...process.execArgv.filter((a) => !a.startsWith("--test")), bin, "dev", "--port", "0"], { cwd: dir })
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk: string) => (stderr += chunk))
    await until(() => stderr.includes("mext dev: ready"), "ready")
    const base = /listening on (\S+)/.exec(stderr)![1]!

    assert.equal((await exchange(base, "/connect/github")).body, "connect acme GET")
    assert.deepEqual(JSON.parse((await exchange(base, "/items/usr_1")).body).params, { id: "usr_1" })
    assert.equal((await exchange(base, "/items/usr_1", { method: "PUT", body: "x" })).status, 405)
    assert.equal((await exchange(base, "/later")).status, 404)

    writeFileSync(join(dir, "routes/later.ts"), "export const GET = () => new Response('later')\n")
    await until(() => stderr.includes("mext dev: reloaded"), "reload")
    assert.equal((await exchange(base, "/later")).body, "later")
  })
})
