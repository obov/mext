import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import {
  ANONYMOUS,
  buildProject,
  createMcpFetchHandler,
  createRegistry,
  defineCommand,
  loadRoutes,
  unauthenticated,
  VERSION,
  type McpFetchHandler,
  type McpHttpOptions,
  type Principal,
} from "@obov/mext"
import type { FetchHandler } from "@obov/mext/start"
import { serverMeta, type MetaOptions } from "../packages/mext/src/http/meta.ts"
import { builtAtOf, releaseIdOf, sourceMeta } from "../packages/mext/src/http/release.ts"
import { registryManifestHash } from "../packages/mext/src/mcp/server.ts"

// 루트 메타 · /health · release 주입 (specs/http.md §9)

const BASE = "http://127.0.0.1:3100"
const root = join(import.meta.dirname, "..")
let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-meta-"))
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

const registry = createRegistry({
  commands: [
    { id: "ping", command: defineCommand({ description: "Ping", input: z.object({}), readOnly: true, execute: () => "pong" }) },
    {
      id: "admin.reset",
      command: defineCommand({ description: "Reset", input: z.object({}), expose: { http: false }, execute: () => "ok" }),
    },
  ],
})

const INFO = { name: "studio", version: "1.4.2", releaseId: "788ae3f2c1d0", builtAt: "2026-11-12T08:00:00Z", environment: "production" }
const user: Principal = { id: "u1", kind: "token", scopes: [] }
const auth = ({ authorization }: { authorization?: string }): Principal => {
  if (authorization === undefined) return ANONYMOUS
  if (authorization === "Bearer good") return user
  throw unauthenticated("invalid_token")
}

function handler(meta: MetaOptions | undefined, extra: Partial<McpHttpOptions> = {}): McpFetchHandler {
  return createMcpFetchHandler({ registry, ...(meta ? { meta } : {}), ...extra })
}

async function get(h: { fetch(r: Request): Promise<Response> }, path: string, init: RequestInit = {}) {
  const response = await h.fetch(new Request(`${BASE}${path}`, init))
  const text = await response.text()
  return { status: response.status, headers: response.headers, text, body: text === "" ? undefined : JSON.parse(text) }
}

describe("meta 설정", () => {
  test("meta 없음 = GET / · /.well-known/mext · /health 404 (지금과 같음)", async () => {
    const h = handler(undefined)
    for (const path of ["/", "/.well-known/mext", "/health"]) assert.equal((await get(h, path)).status, 404, path)
    await h.close()
  })

  test("public: 본문 · GET / 같은 본문 · HEAD 본문 없음 · 그 외 메서드 405", async () => {
    const h = handler({ access: "public", info: INFO })
    const r = await get(h, "/.well-known/mext")
    assert.equal(r.status, 200)
    assert.equal(r.headers.get("cache-control"), "no-store")
    assert.equal(r.headers.get("content-type"), "application/json")
    assert.deepEqual(r.body, {
      ...INFO,
      mext: VERSION,
      builtAt: INFO.builtAt,
      environment: "production",
      manifestHash: registryManifestHash(createRegistry({ commands: [{ id: "ping", command: registry.commands.get("ping")!.command }] })),
      links: { mcp: "/mcp", health: "/health" },
    })
    assert.deepEqual(Object.keys(r.body), ["name", "version", "releaseId", "mext", "builtAt", "environment", "manifestHash", "links"])
    assert.deepEqual((await get(h, "/")).body, r.body)
    const head = await get(h, "/.well-known/mext", { method: "HEAD" })
    assert.equal(head.status, 200)
    assert.equal(head.text, "")
    const post = await get(h, "/", { method: "POST", body: "{}" })
    assert.equal(post.status, 405)
    assert.equal(post.headers.get("allow"), "GET, HEAD")
    await h.close()
  })

  test("manifestHash = 요청 주체의 표면에서 보이는 명령어 (expose)", async () => {
    const h = handler({ access: "public", info: INFO }, { auth: () => ({ ...user, surface: "web" }) })
    assert.equal((await get(h, "/.well-known/mext")).body.manifestHash, registryManifestHash(registry))
    await h.close()
  })

  test("auth: anonymous = 401 + WWW-Authenticate, 토큰 = 200, 잘못된 토큰 = 401. public 의 잘못된 토큰 = anonymous 보기", async () => {
    const h = handler({ access: "auth", info: INFO }, { auth })
    const anon = await get(h, "/.well-known/mext")
    assert.equal(anon.status, 401)
    assert.equal(anon.body.error.code, "UNAUTHENTICATED")
    assert.match(anon.headers.get("www-authenticate")!, /^Bearer/)
    assert.equal((await get(h, "/.well-known/mext", { headers: { Authorization: "Bearer good" } })).status, 200)
    assert.equal((await get(h, "/", { headers: { Authorization: "Bearer bad" } })).status, 401)
    await h.close()
    const pub = handler({ access: "public", info: INFO }, { auth })
    assert.equal((await get(pub, "/.well-known/mext", { headers: { Authorization: "Bearer bad" } })).status, 200)
    await pub.close()
  })

  test("auth 미설정 + auth = 항상 401", async () => {
    const h = handler({ access: "auth", info: INFO })
    assert.equal((await get(h, "/.well-known/mext", { headers: { Authorization: "Bearer good" } })).status, 401)
    await h.close()
  })

  test("/health = 항상 공개, application/health+json. public = version · releaseId, auth = status 만", async () => {
    const pub = handler({ access: "public", info: INFO })
    const a = await get(pub, "/health")
    assert.equal(a.headers.get("content-type"), "application/health+json")
    assert.deepEqual(a.body, { status: "pass", version: "1.4.2", releaseId: "788ae3f2c1d0" })
    await pub.close()
    const h = handler({ access: "auth", info: INFO }, { auth })
    const b = await get(h, "/health")
    assert.equal(b.status, 200)
    assert.deepEqual(b.body, { status: "pass" })
    await h.close()
  })

  test("api: 버전 목록 (retired 포함) · links (basePath · docs)", async () => {
    const h = handler(
      { access: "public", info: INFO },
      {
        api: {
          basePath: "/api",
          versions: {
            v1: { status: "retired", sunset: "2026-06-30" },
            v2: { status: "deprecated", deprecatedAt: "2026-11-01", sunset: "2027-06-30" },
            v3: { status: "current" },
          },
        },
      },
    )
    const r = await get(h, "/.well-known/mext")
    assert.deepEqual(r.body.api, {
      current: "v3",
      versions: [
        { version: "v1", status: "retired", sunset: "2026-06-30" },
        { version: "v2", status: "deprecated", deprecatedAt: "2026-11-01", sunset: "2027-06-30" },
        { version: "v3", status: "current" },
      ],
    })
    assert.deepEqual(r.body.links, { openapi: "/api/v3/openapi.json", docs: "/api/docs", mcp: "/mcp", health: "/health" })
    await h.close()
  })

  test("routes/index.ts · routes/health.ts = 사용자 route (메타는 /.well-known/mext 로만), routes 설정 auth: true 는 메타에 적용 안 됨", async () => {
    const dir = writeProject("routes", {
      "routes/index.ts": `export const auth = false\nexport const GET = () => new Response("home")\n`,
      "routes/health.ts": `export const auth = false\nexport const GET = () => Response.json({ db: "ok" })\n`,
      "routes/private.ts": `export const GET = (request, ctx) => Response.json({ id: ctx.principal.id })\n`,
    })
    const h = handler({ access: "public", info: INFO }, { routes: await loadRoutes(join(dir, "routes")), routeDefaults: { auth: true }, auth })
    const home = await h.fetch(new Request(`${BASE}/`))
    assert.equal(await home.text(), "home")
    assert.deepEqual((await get(h, "/health")).body, { db: "ok" })
    // 메타 = 공개 (routes 설정 auth 무관), routes/ 파일 = 설정 auth 적용
    assert.equal((await get(h, "/.well-known/mext")).status, 200)
    assert.equal((await get(h, "/private")).status, 401)
    await h.close()
  })
})

describe("release 주입", () => {
  test("MEXT_RELEASE_ID > git, SOURCE_DATE_EPOCH, environment", () => {
    assert.equal(releaseIdOf(tmp, { MEXT_RELEASE_ID: "rel-1" }), "rel-1")
    assert.equal(releaseIdOf(tmp, {}), undefined)
    assert.equal(builtAtOf({ SOURCE_DATE_EPOCH: "1762934400" }), "2025-11-12T08:00:00Z")
    assert.match(builtAtOf({}), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    assert.equal(serverMeta({ builtAt: "x" }, undefined, { MEXT_ENV: "staging", NODE_ENV: "production" }, false).environment, "staging")
    assert.equal(serverMeta({ builtAt: "x" }, undefined, { NODE_ENV: "test" }, true).environment, "test")
    assert.equal(serverMeta({ builtAt: "x" }, undefined, {}, true).environment, "development")
    assert.equal(serverMeta({ builtAt: "x" }, undefined, {}, false).environment, "production")
    assert.equal(serverMeta({ builtAt: "x", name: "pkg" }, "mcp-name", {}, false).name, "mcp-name")
  })

  test("sourceMeta: meta 없음 = undefined, package.json name · version", () => {
    const dir = writeProject("source-meta", { "package.json": `${JSON.stringify({ name: "studio", version: "1.4.2" })}\n` })
    assert.equal(sourceMeta(dir, {}, {}, true), undefined)
    const meta = sourceMeta(dir, { meta: "public" }, { MEXT_RELEASE_ID: "abc" }, true)!
    assert.equal(meta.access, "public")
    assert.deepEqual({ ...meta.info, builtAt: "" }, { name: "studio", version: "1.4.2", releaseId: "abc", builtAt: "", environment: "development" })
  })

  const PROJECT = (meta: string) => ({
    "package.json": `${JSON.stringify({ name: "meta-fixture", version: "2.0.0", private: true, type: "module", dependencies: { "@obov/mext": "*", zod: "*" } })}\n`,
    "mext.config.ts": `export default { ${meta} }\n`,
    "commands/ping.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "Ping", input: z.object({}), readOnly: true, execute: () => "pong" })
`,
  })

  test("mext build = manifest.release (MEXT_RELEASE_ID · SOURCE_DATE_EPOCH), buildId 불변, meta 없음 = release 없음, handler.js 가 제공", async () => {
    const dir = writeProject("build", PROJECT(`meta: "public"`))
    const a = await buildProject({ cwd: dir, outDir: join(dir, ".mext-a"), env: { MEXT_RELEASE_ID: "rel-a", SOURCE_DATE_EPOCH: "1762934400" } })
    const b = await buildProject({ cwd: dir, outDir: join(dir, ".mext"), env: { MEXT_RELEASE_ID: "rel-b", SOURCE_DATE_EPOCH: "1762938000" } })
    assert.deepEqual(a.manifest.release, { id: "rel-a", builtAt: "2025-11-12T08:00:00Z", name: "meta-fixture", version: "2.0.0" })
    assert.deepEqual(b.manifest.release, { id: "rel-b", builtAt: "2025-11-12T09:00:00Z", name: "meta-fixture", version: "2.0.0" })
    assert.equal(a.manifest.buildId, b.manifest.buildId)
    assert.equal(JSON.parse(readFileSync(join(dir, ".mext/manifest.json"), "utf8")).release.id, "rel-b")

    const off = writeProject("build-off", PROJECT(""))
    const c = await buildProject({ cwd: off, outDir: join(off, ".mext"), env: { MEXT_RELEASE_ID: "rel-c" } })
    assert.equal("release" in c.manifest, false)
    assert.equal(c.manifest.buildId, (await buildProject({ cwd: off, outDir: join(off, ".mext"), env: {} })).manifest.buildId)

    const server = ((await import(pathToFileURL(join(dir, ".mext/handler.js")).href)) as { default: FetchHandler }).default
    const r = await get(server, "/.well-known/mext")
    assert.equal(r.status, 200)
    assert.equal(r.body.releaseId, "rel-b")
    assert.equal(r.body.builtAt, "2025-11-12T09:00:00Z")
    assert.equal(r.body.name, "meta-fixture")
    assert.equal(r.body.version, "2.0.0")
    assert.equal(r.body.manifestHash, b.manifest.manifestHash)
    assert.deepEqual((await get(server, "/health")).body, { status: "pass", version: "2.0.0", releaseId: "rel-b" })
  })
})
