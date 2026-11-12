import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import { buildProject, createMcpFetchHandler, createRegistry, defineCommand, runCli, VERSION, type McpHttpOptions, type Principal } from "@obov/mext"
import type { FetchHandler } from "@obov/mext/start"

// OpenAPI · docs · mext openapi (specs/http.md §5): 결정성 · 포함 범위 · x-mext-* · 보안 · 공개 범위 · docs CSP · --check · 빌드 · start

const human: Principal = { id: "u1", kind: "token", scopes: ["*"], actor: { kind: "human", id: "u1" } }

const commands = {
  "users.get": defineCommand({
    description: "Get a user",
    input: z.object({ id: z.string(), tag: z.array(z.string()).optional(), limit: z.number().optional() }),
    output: z.object({ id: z.string() }),
    readOnly: true,
    http: { method: "GET", path: "/users/{id}", errors: { USER_NOT_FOUND: 404, USER_LOCKED: 423 } },
    execute: ({ id }) => ({ id }),
  }),
  "users.rename": defineCommand({
    description: "Rename a user",
    input: z.object({ id: z.string(), name: z.string() }),
    scopes: ["users:write"],
    http: { method: "PATCH", path: "/users/{id}", since: "v2" },
    deprecated: { replacement: "users.get" },
    execute: ({ id, name }) => ({ id, name }),
  }),
  "posts.publish": defineCommand({
    description: "Publish",
    input: z.object({ id: z.string() }),
    needsApproval: true,
    task: { ttlMs: 60_000 },
    execute: ({ id }) => ({ id }),
  }),
  "posts.archive": defineCommand({
    description: "Archive",
    input: z.object({ id: z.string() }),
    destructive: true,
    needsApproval: ({ id }) => id !== "draft",
    execute: ({ id }) => ({ id }),
  }),
  "web.only": defineCommand({ description: "Web", input: z.object({}), readOnly: true, expose: { "*": false, web: true }, execute: () => 1 }),
  "agent.only": defineCommand({ description: "Agent", input: z.object({}), readOnly: true, expose: { http: false }, execute: () => 1 }),
  "no.http": defineCommand({ description: "MCP only", input: z.object({}), readOnly: true, http: false, execute: () => 1 }),
}

const registry = createRegistry({ commands: Object.entries(commands).map(([id, command]) => ({ id, command })) })
const versions = { v1: { status: "deprecated" as const, deprecatedAt: "2026-11-01" }, v2: { status: "current" as const } }

function handler(options: Partial<McpHttpOptions> = {}) {
  return createMcpFetchHandler({ registry, auth: () => human, api: { versions, basePath: "/api" }, name: "Studio", ...options })
}

const BASE = "http://127.0.0.1:3100"
const get = (h: ReturnType<typeof handler>, path: string, init: RequestInit = {}) => h.fetch(new Request(`${BASE}${path}`, init))

async function doc(h: ReturnType<typeof handler>, path = "/api/v2/openapi.json") {
  const response = await get(h, path)
  assert.equal(response.status, 200)
  const text = await response.text()
  return { response, text, json: JSON.parse(text) as Record<string, any> }
}

describe("문서 (§5)", () => {
  test("같은 입력 2회 = 바이트 동일, 계약 해시 = x-mext 를 뺀 압축 JSON sha256 · Mext-Contract", async () => {
    const a = await doc(handler())
    const b = await doc(handler())
    assert.equal(a.text, b.text)
    assert.equal(a.text.endsWith("}\n"), true)
    const { "x-mext": meta, ...rest } = a.json
    assert.deepEqual(meta, { mext: VERSION, contract: createHash("sha256").update(JSON.stringify(rest)).digest("hex") })
    assert.equal(a.response.headers.get("mext-contract"), meta.contract)
    assert.equal(a.response.headers.get("mext-api-version"), "v2")
    const call = await get(handler(), "/api/v2/users/u1")
    assert.equal(call.headers.get("mext-contract"), meta.contract)
    const current = await doc(handler(), "/api/openapi.json")
    assert.equal(current.text, a.text)
    assert.equal(a.json.openapi, "3.1.1")
    assert.deepEqual(a.json.info, { title: "Studio", version: "v2" })
  })

  test("포함 = api.openapi.surfaces 에서 보이는 명령어, http: false · 숨김 = 없음, since 밖 버전 = 없음", async () => {
    const v2 = (await doc(handler())).json
    const ids = (d: Record<string, any>) =>
      Object.values(d.paths as Record<string, Record<string, { operationId: string }>>).flatMap((item) => Object.values(item).map((op) => op.operationId)).sort()
    assert.deepEqual(ids(v2), ["posts.archive", "posts.publish", "users.get", "users.rename"])
    assert.deepEqual(ids((await doc(handler(), "/api/v1/openapi.json")).json), ["posts.archive", "posts.publish", "users.get"])
    const web = await doc(handler({ api: { versions, basePath: "/api", openapi: { surfaces: ["http", "web"] } } }))
    // agent.only = http 에서만 숨김 → web 에서 보임
    assert.deepEqual(ids(web.json), ["agent.only", "posts.archive", "posts.publish", "users.get", "users.rename", "web.only"])
  })

  test("operation: parameters · requestBody · 응답 · x-mext-* 확장", async () => {
    const d = (await doc(handler())).json
    const getOp = d.paths["/api/v2/users/{id}"].get
    assert.deepEqual(getOp.parameters, [
      { name: "id", in: "path", required: true, schema: { type: "string" } },
      { name: "tag", in: "query", required: false, schema: { type: "array", items: { type: "string" } }, style: "form", explode: true },
      { name: "limit", in: "query", required: false, schema: { type: "number" } },
    ])
    assert.deepEqual(getOp.tags, ["users"])
    assert.deepEqual(getOp.responses["200"].content["application/json"].schema.properties, { id: { type: "string" } })
    assert.deepEqual(getOp.responses["404"].content["application/json"].schema.properties.error.properties.code.enum, ["UNKNOWN_COMMAND", "USER_NOT_FOUND"])
    assert.deepEqual(getOp.responses["423"].content["application/json"].schema.properties.error.properties.code.enum, ["USER_LOCKED"])
    assert.deepEqual(getOp.responses["400"], { $ref: "#/components/responses/Error" })
    assert.ok(getOp.responses["428"])
    assert.equal(getOp["x-mext-command"], "users.get")
    assert.deepEqual(getOp["x-mext-safety"], { readOnly: true, destructive: false })
    assert.equal(getOp["x-mext-action-path"], "/api/v2/actions/users.get")
    assert.deepEqual(getOp.security, [{}, { bearer: [] }])

    const patch = d.paths["/api/v2/users/{id}"].patch
    assert.equal(patch.deprecated, true)
    assert.equal(patch["x-mext-since"], "v2")
    assert.deepEqual(patch["x-mext-scopes"], ["users:write"])
    assert.deepEqual(patch.security, [{ bearer: [] }])
    assert.equal(patch.parameters.length, 1)
    const body = patch.requestBody.content["application/json"].schema
    assert.deepEqual([Object.keys(body.properties), body.required, body.$schema], [["name"], ["name"], undefined])

    const publish = d.paths["/api/v2/actions/posts.publish"].post
    assert.equal(publish["x-mext-approval"], "required")
    assert.deepEqual(publish["x-mext-task"], { ttlMs: 60_000 })
    assert.equal(publish["x-mext-action-path"], undefined)
    assert.equal(d.paths["/api/v2/actions/posts.archive"].post["x-mext-approval"], "conditional")
    assert.deepEqual(d.components.securitySchemes, { bearer: { type: "http", scheme: "bearer" } })
  })

  test("securitySchemes: auth 없음 = 없음 · cookie · oauth 인가 서버", async () => {
    const open = (await doc(handler({ auth: undefined }))).json
    assert.equal(open.components.securitySchemes, undefined)
    assert.equal(open.paths["/api/v2/users/{id}"].get.security, undefined)
    const cookie = handler({ api: { versions, basePath: "/api", openapi: { cookie: "session" } }, oauth: { authorizationServers: ["https://auth.example.com"] } })
    const schemes = (await doc(cookie)).json.components.securitySchemes
    assert.deepEqual(schemes.cookie, { type: "apiKey", in: "cookie", name: "session" })
    assert.deepEqual(schemes.bearer["x-mext-authorization-servers"], ["https://auth.example.com"])
  })

  test("공개 범위: 기본 public = anonymous 200, access auth = anonymous 401 · 주체 200, GET · HEAD 외 = 405", async () => {
    const anonymous = handler({ auth: undefined })
    assert.equal((await get(anonymous, "/api/v2/openapi.json")).status, 200)
    const locked = { versions, basePath: "/api", openapi: { access: "auth" as const } }
    const denied = await get(handler({ auth: undefined, api: locked }), "/api/v2/openapi.json")
    assert.equal(denied.status, 401)
    assert.equal(denied.headers.get("www-authenticate"), "Bearer")
    assert.equal((await get(handler({ auth: undefined, api: locked }), "/api/docs")).status, 401)
    assert.equal((await get(handler({ api: locked }), "/api/v2/openapi.json")).status, 200)
    const post = await get(handler(), "/api/v2/openapi.json", { method: "POST" })
    assert.equal(post.status, 405)
    assert.equal(post.headers.get("allow"), "GET, HEAD")
  })

  test("docs: Scalar 고정 버전 + integrity · CSP (인라인 스크립트 sha256 · 같은 출처), docs false = 없음", async () => {
    const response = await get(handler(), "/api/docs")
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8")
    const html = await response.text()
    assert.match(html, /<script src="https:\/\/cdn\.jsdelivr\.net\/npm\/@scalar\/api-reference@\d+\.\d+\.\d+\/dist\/browser\/standalone\.js" integrity="sha384-[A-Za-z0-9+/]{64}" crossorigin="anonymous"><\/script>/)
    const inline = /<script>(.*)<\/script>/.exec(html)![1]!
    assert.match(inline, /"url":"\/api\/v2\/openapi\.json","default":true/)
    assert.match(inline, /"url":"\/api\/v1\/openapi\.json"/)
    const csp = response.headers.get("content-security-policy")!
    assert.ok(csp.includes(`'sha256-${createHash("sha256").update(inline).digest("base64")}'`))
    assert.ok(csp.includes("script-src https://cdn.jsdelivr.net "))
    assert.ok(csp.includes("connect-src 'self'"))
    const off = await get(handler({ api: { versions, basePath: "/api", docs: false } }), "/api/docs")
    assert.equal(off.status, 404)
  })
})

/* ---------------------------------------------------------------- mext openapi · mext build · start */

const root = join(import.meta.dirname, "..")
let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-openapi-"))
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

async function mext(argv: string[], cwd: string) {
  let stdout = ""
  let stderr = ""
  const code = await runCli(argv, {
    cwd,
    env: {},
    isTTY: false,
    stdin: Readable.from([]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  })
  return { code, stdout, stderr }
}

const PROJECT: Record<string, string> = {
  "package.json": `${JSON.stringify({ name: "openapi-fixture", private: true, type: "module", dependencies: { "@obov/mext": "*", zod: "*" } })}\n`,
  "mext.config.ts": `export default { api: { versions: { v1: { status: "deprecated", deprecatedAt: "2026-11-01" }, v2: { status: "current" } } } }\n`,
  "commands/users/get.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({
  description: "Get a user",
  input: z.object({ id: z.string() }),
  readOnly: true,
  http: { method: "GET", path: "/users/{id}" },
  execute: ({ id }) => ({ id }),
})
`,
}

describe("mext openapi · mext build · mext start (§5)", () => {
  test("stdout = current, --version, --out 쓰기 · --check (같음 0 · 다름 · 없음 1), api 없음 = 1", async () => {
    const dir = writeProject("cli", PROJECT)
    const current = await mext(["openapi"], dir)
    assert.equal(current.code, 0, current.stderr)
    assert.equal(JSON.parse(current.stdout).info.version, "v2")
    assert.equal(JSON.parse(current.stdout).info.title, "openapi-fixture")
    assert.equal(JSON.parse((await mext(["openapi", "--version", "v1"], dir)).stdout).info.version, "v1")
    assert.equal((await mext(["openapi", "--version", "v9"], dir)).code, 2)

    assert.equal((await mext(["openapi", "--check", "--out", "api"], dir)).code, 1)
    const wrote = await mext(["openapi", "--out", "api"], dir)
    assert.equal(wrote.code, 0, wrote.stderr)
    assert.equal(readFileSync(join(dir, "api/v2.json"), "utf8"), current.stdout)
    const ok = await mext(["openapi", "--out", "api", "--check"], dir)
    assert.equal(ok.code, 0, ok.stderr)
    writeFileSync(join(dir, "api/v1.json"), "{}\n")
    const stale = await mext(["openapi", "--out", "api", "--check"], dir)
    assert.equal(stale.code, 1)
    assert.match(stale.stderr, /out of date: api\/v1\.json/)
    assert.equal((await mext(["openapi", "--check"], dir)).code, 2)

    const none = writeProject("none", { ...PROJECT, "mext.config.ts": "export default {}\n" })
    const off = await mext(["openapi"], none)
    assert.equal(off.code, 1)
    assert.match(off.stderr, /no api/)
  })

  test("mext build = .mext/openapi/<ver>.json (mext openapi 와 같은 바이트), handler.js 가 그대로 제공", async () => {
    const dir = writeProject("build", PROJECT)
    const result = await buildProject({ cwd: dir, outDir: join(dir, ".mext") })
    assert.ok(result.files.includes("openapi/v1.json") && result.files.includes("openapi/v2.json"))
    const built = readFileSync(join(dir, ".mext/openapi/v2.json"), "utf8")
    assert.equal(built, (await mext(["openapi"], dir)).stdout)
    const server = ((await import(pathToFileURL(join(dir, ".mext/handler.js")).href)) as { default: FetchHandler }).default
    const response = await server.fetch(new Request(`${BASE}/v2/openapi.json`))
    assert.equal(await response.text(), built)
    const call = await server.fetch(new Request(`${BASE}/v2/users/u1`))
    assert.deepEqual(await call.json(), { id: "u1" })
    assert.equal(call.headers.get("mext-contract"), JSON.parse(built)["x-mext"].contract)
    assert.equal((await server.fetch(new Request(`${BASE}/docs`))).status, 200)
  })
})
