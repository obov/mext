import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { buildProject, createMcpFetchHandler, createRegistry, loadConfig, loadRoutes, MextBuildError, walkRoutes } from "@obov/mext"
import { authorizationServerMetadataPath, configReservedPaths } from "../packages/mext/src/oauth-metadata.ts"

// oauth.authorizationServerMetadata (specs/mext.md §6 oauth): 검증 · 응답 경로 · route 충돌

const root = join(import.meta.dirname, "..")
let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-oauth-meta-"))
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

const ISSUER = "https://auth.example.com"
const META = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  response_types_supported: ["code"],
  code_challenge_methods_supported: ["S256"],
}
const configSource = (oauth: unknown) => `export default { oauth: ${JSON.stringify(oauth)} }\n`
let n = 0
async function load(metadata: unknown, servers: string[] = [ISSUER]) {
  const dir = writeProject(`cfg-${n++}`, { "mext.config.ts": configSource({ authorizationServers: servers, authorizationServerMetadata: metadata }) })
  return loadConfig(dir)
}

describe("검증 (설정 오류)", () => {
  const cases: [string, unknown, RegExp][] = [
    ["객체 아님", "x", /oauth\.authorizationServerMetadata must be an object/],
    ["issuer 없음", { ...META, issuer: undefined }, /oauth\.authorizationServerMetadata\.issuer is required/],
    ["issuer URL 아님", { ...META, issuer: "auth.example.com" }, /\.issuer must be an absolute URL/],
    ["issuer http (loopback 아님)", { ...META, issuer: "http://auth.example.com" }, /\.issuer must use https/],
    ["issuer query", { ...META, issuer: `${ISSUER}?a=1` }, /\.issuer must not have a query or fragment/],
    ["issuer fragment", { ...META, issuer: `${ISSUER}#x` }, /\.issuer must not have a query or fragment/],
    ["issuer 가 authorizationServers 에 없음", { ...META, issuer: "https://other.example.com" }, /\.issuer "https:\/\/other\.example\.com" is not in oauth\.authorizationServers\. Add it there/],
    ["response_types_supported 없음", { ...META, response_types_supported: undefined }, /\.response_types_supported must be a non-empty array.*\["code"\]/],
    ["response_types_supported 빈 배열", { ...META, response_types_supported: [] }, /\.response_types_supported must be a non-empty array/],
    ["authorization_endpoint 없음", { ...META, authorization_endpoint: undefined }, /\.authorization_endpoint is required/],
    ["token_endpoint 없음", { ...META, token_endpoint: undefined }, /\.token_endpoint is required/],
    ["authorization_endpoint 상대 경로", { ...META, authorization_endpoint: "/authorize" }, /\.authorization_endpoint must be an absolute URL/],
    ["token_endpoint http", { ...META, token_endpoint: "http://auth.example.com/token" }, /\.token_endpoint must use https/],
    ["jwks_uri 절대 URL 아님", { ...META, jwks_uri: "jwks" }, /\.jwks_uri must be an absolute URL/],
    ["registration_endpoint 절대 URL 아님", { ...META, registration_endpoint: 3 }, /\.registration_endpoint must be an absolute URL/],
    ["S256 없음", { ...META, code_challenge_methods_supported: ["plain"] }, /\.code_challenge_methods_supported must include "S256"/],
    ["code_challenge_methods_supported 없음", { ...META, code_challenge_methods_supported: undefined }, /\.code_challenge_methods_supported must include "S256"/],
  ]
  for (const [name, value, message] of cases) {
    test(name, async () => {
      await assert.rejects(load(value), { name: "TypeError", message: new RegExp(`^mext\\.config\\.ts: ${message.source.startsWith("\\.") ? "oauth\\.authorizationServerMetadata" : ""}${message.source}`) })
    })
  }

  test("통과: loopback http · 확장 필드 · issuer 끝 / · 경로 issuer · authorizationServers 필수 유지", async () => {
    const local = "http://localhost:4000"
    const config = await load(
      { ...META, issuer: local, authorization_endpoint: `${local}/authorize`, token_endpoint: "http://127.0.0.1:4000/token", jwks_uri: "http://[::1]:4000/jwks", grant_types_supported: ["authorization_code"], "x-extension": { a: 1 } },
      [local],
    )
    assert.equal(config.oauth?.authorizationServerMetadata?.["x-extension"] !== undefined, true)
    await load(META, [`${ISSUER}/`])
    await load({ ...META, issuer: `${ISSUER}/tenant` }, [`${ISSUER}/tenant`])
    await assert.rejects(load(META, []), /oauth\.authorizationServers must be a non-empty array/)
  })
})

describe("응답 경로 계산 (RFC 8414 §3.1)", () => {
  test("issuer 경로를 well-known 뒤에 삽입", () => {
    assert.equal(authorizationServerMetadataPath("https://h"), "/.well-known/oauth-authorization-server")
    assert.equal(authorizationServerMetadataPath("https://h/"), "/.well-known/oauth-authorization-server")
    assert.equal(authorizationServerMetadataPath("https://h/tenant"), "/.well-known/oauth-authorization-server/tenant")
    assert.equal(authorizationServerMetadataPath("https://h/a/b/"), "/.well-known/oauth-authorization-server/a/b")
  })
})

describe("HTTP 응답", () => {
  const registry = createRegistry({ commands: [] })
  const get = (h: { fetch(r: Request): Promise<Response> }, path: string, init: RequestInit = {}) => h.fetch(new Request(`http://mext.test${path}`, init))

  test("설정 객체 그대로 JSON (issuer 경로 없음 · 있음). HEAD = 본문 없음, 그 외 메서드 405", async () => {
    const extended = { ...META, "x-extension": true }
    const plain = createMcpFetchHandler({ registry, oauth: { authorizationServers: [ISSUER], authorizationServerMetadata: extended } })
    const res = await get(plain, "/.well-known/oauth-authorization-server")
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-type"), "application/json")
    assert.deepEqual(await res.json(), extended)
    const head = await get(plain, "/.well-known/oauth-authorization-server", { method: "HEAD" })
    assert.deepEqual([head.status, await head.text()], [200, ""])
    for (const method of ["POST", "PUT", "DELETE"]) {
      const bad = await get(plain, "/.well-known/oauth-authorization-server", { method })
      assert.deepEqual([bad.status, bad.headers.get("allow")], [405, "GET, HEAD"])
    }
    assert.equal((await get(plain, "/.well-known/oauth-authorization-server/tenant")).status, 404)
    await plain.close()

    const tenant = { ...META, issuer: `${ISSUER}/tenant` }
    const nested = createMcpFetchHandler({ registry, oauth: { authorizationServers: [`${ISSUER}/tenant`], authorizationServerMetadata: tenant } })
    assert.deepEqual(await (await get(nested, "/.well-known/oauth-authorization-server/tenant")).json(), tenant)
    assert.equal((await get(nested, "/.well-known/oauth-authorization-server")).status, 404)
    await nested.close()
  })

  test("설정 없음 = 응답 없음 (404). 보호 자원 메타는 그대로", async () => {
    const h = createMcpFetchHandler({ registry, oauth: { authorizationServers: [ISSUER] } })
    assert.equal((await get(h, "/.well-known/oauth-authorization-server")).status, 404)
    assert.equal((await get(h, "/.well-known/oauth-protected-resource/mcp")).status, 200)
    await h.close()
  })

  test("allowedHosts 밖 Host = 403 (보호 자원 메타와 같은 순서)", async () => {
    const h = createMcpFetchHandler({ registry, oauth: { authorizationServers: [ISSUER], authorizationServerMetadata: META }, server: { allowedHosts: ["mext.test"] } })
    assert.equal((await get(h, "/.well-known/oauth-authorization-server")).status, 200)
    const outside = await h.fetch(new Request("http://evil.test/.well-known/oauth-authorization-server"))
    assert.equal(outside.status, 403)
    await h.close()
  })

  test("resource origin 이 issuer origin 과 다르면 경고 1회 (onerror), 같거나 resource 없음 = 경고 없음", async () => {
    const warnings: string[] = []
    const onerror = (e: Error) => void warnings.push(e.message)
    const mismatch = createMcpFetchHandler({
      registry,
      onerror,
      oauth: { authorizationServers: [ISSUER], authorizationServerMetadata: META, resource: "https://app.example.com/mcp" },
    })
    await get(mismatch, "/.well-known/oauth-authorization-server")
    await get(mismatch, "/.well-known/oauth-authorization-server")
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /issuer origin https:\/\/auth\.example\.com differs from oauth\.resource origin https:\/\/app\.example\.com\. Clients look up the metadata at the issuer origin/)
    await mismatch.close()
    warnings.length = 0
    for (const resource of [`${ISSUER}/mcp`, undefined]) {
      const ok = createMcpFetchHandler({ registry, onerror, oauth: { authorizationServers: [ISSUER], authorizationServerMetadata: META, ...(resource ? { resource } : {}) } })
      await ok.close()
    }
    assert.deepEqual(warnings, [])
  })
})

describe("route 충돌 (설정 또는 route 중 하나)", () => {
  const route = "export const GET = () => Response.json({ from: 'route' })\n"
  const oauth = { authorizationServers: [ISSUER], authorizationServerMetadata: META }

  test("설정 있음: 같은 경로 route (정적 · index · 동적) = ROUTE_CONFLICT. 다른 경로 · 설정 없음 = 통과", () => {
    const dir = writeProject("conflict", {
      "routes/.well-known/oauth-authorization-server.ts": route,
      "routes/.well-known/[name].ts": route,
      "routes/.well-known/oauth-authorization-server/tenant.ts": route,
      "routes/.well-known/openid-configuration.ts": route,
    })
    const reserved = configReservedPaths(oauth)
    const { routes, issues } = walkRoutes(join(dir, "routes"), reserved)
    assert.deepEqual(issues.map((i) => `${i.code} ${i.file}`).sort(), ["ROUTE_CONFLICT .well-known/[name].ts", "ROUTE_CONFLICT .well-known/oauth-authorization-server.ts"])
    assert.match(issues.find((i) => i.file === ".well-known/oauth-authorization-server.ts")!.message, /conflicts with \/\.well-known\/oauth-authorization-server .*Use either oauth\.authorizationServerMetadata or this route, not both/)
    assert.deepEqual(routes.map((r) => r.path).sort(), ["/.well-known/oauth-authorization-server/tenant", "/.well-known/openid-configuration"])
    // 설정 없음 = 예약하지 않는다
    assert.deepEqual(configReservedPaths({ authorizationServers: [ISSUER] }), [])
    // ([name].ts 는 설정과 무관하게 MYA-207 예약 경로 (mext · 보호 자원 메타) 와 겹쳐 따로 막힌다)
    assert.deepEqual(walkRoutes(join(dir, "routes")).issues.map((i) => i.file), [".well-known/[name].ts"])
    // issuer 경로가 있으면 그 경로를 예약
    const tenant = configReservedPaths({ authorizationServers: [`${ISSUER}/tenant`], authorizationServerMetadata: { ...META, issuer: `${ISSUER}/tenant` } })
    assert.deepEqual(walkRoutes(join(dir, "routes"), tenant).issues.map((i) => i.file).sort((a, b) => (a! < b! ? -1 : 1)), [".well-known/[name].ts", ".well-known/oauth-authorization-server/tenant.ts"])
  })

  test("mext build · dev (loadRoutes): 설정 + route = 오류, 설정 없음 + route = route 응답", async () => {
    const files = {
      "package.json": JSON.stringify({ name: "oauth-meta", version: "1.0.0", type: "module" }),
      "commands/ping.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "Ping", input: z.object({}), readOnly: true, execute: () => ({ pong: true }) })
`,
      "routes/.well-known/oauth-authorization-server.ts": route,
    }
    const withConfig = writeProject("build-conflict", { ...files, "mext.config.ts": configSource(oauth) })
    const error = await buildProject({ cwd: withConfig, outDir: join(withConfig, ".mext") }).then(
      () => assert.fail("build succeeded"),
      (e: unknown) => e,
    )
    assert.ok(error instanceof MextBuildError, String(error))
    assert.deepEqual(error.issues.map((i) => `${i.code} ${i.file}`), ["ROUTE_CONFLICT .well-known/oauth-authorization-server.ts"])
    await assert.rejects(loadRoutes(join(withConfig, "routes"), configReservedPaths(oauth)), MextBuildError)

    const without = writeProject("build-route-only", { ...files, "mext.config.ts": configSource({ authorizationServers: [ISSUER] }) })
    await buildProject({ cwd: without, outDir: join(without, ".mext") })
    const handler = createMcpFetchHandler({ registry: createRegistry({ commands: [] }), routes: await loadRoutes(join(without, "routes")) })
    const res = await handler.fetch(new Request("http://mext.test/.well-known/oauth-authorization-server"))
    assert.deepEqual(await res.json(), { from: "route" })
    await handler.close()
  })
})
