import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { z } from "zod"
import {
  createMcpFetchHandler,
  createRegistry,
  defineCommand,
  memoryState,
  runCli,
  serveMcpStdio,
  TASKS_EXTENSION,
  type McpAuthContext,
  type Principal,
} from "@obov/mext"
import { CLIENT_CAPABILITIES_KEY, envelope, exec, result, rpc, StdioClient, VERSION, withHttp } from "./support/boundary.ts"

// 공개 URL 접근자 (specs/mext.md §4 ctx.publicUrl · auth 인자 · §12.4 routes): route ctx · auth ctx · 명령어 ctx 가
// PRM 과 같은 결정 (public-url.ts) 을 쓴다. 시험은 publicUrl 과 요청 URL origin 을 다르게 두고, 위조 Host · X-Forwarded-* 를 주입해 구분한다

const PUBLIC = "https://api.example.com"
const ISSUER = "https://auth.example.com"
const INTERNAL = "http://internal.test:3100"
const FORGED = { Host: "evil.example", "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "http", "X-Forwarded-Port": "81", Forwarded: "host=evil.example;proto=http" }
const user: Principal = { id: "u1", kind: "token", scopes: ["*"], actor: { kind: "human", id: "u1" } }

const where = defineCommand({
  description: "Report ctx.publicUrl",
  input: z.object({}),
  readOnly: true,
  execute: (_input, ctx) => ({ href: ctx.publicUrl?.href ?? null, fresh: ctx.publicUrl === undefined ? null : ctx.publicUrl !== ctx.publicUrl }),
})
const slow = defineCommand({
  description: "Report ctx.publicUrl from a task",
  input: z.object({}),
  task: true,
  execute: async (_input, ctx) => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    return { href: ctx.publicUrl?.href ?? null, fresh: ctx.publicUrl === undefined ? null : ctx.publicUrl !== ctx.publicUrl, task: ctx.task !== undefined }
  },
})
const registry = createRegistry({
  commands: [
    { id: "where", command: where },
    { id: "slow", command: slow },
  ],
})

/** 새 URL 인지 · href 가 / 로 끝나는지 */
const GUARDED = { path: "/guarded", methods: ["GET"] as ["GET"], load: async () => ({ auth: true as const, GET: (_r: Request, ctx: any) => Response.json({ href: ctx.publicUrl.href }) }) }

const routes = [
  {
    path: "/where",
    methods: ["GET"] as ["GET"],
    load: async () => ({
      GET: (request: Request, ctx: any) =>
        Response.json({ href: ctx.publicUrl.href, fresh: ctx.publicUrl !== ctx.publicUrl, endsWithSlash: ctx.publicUrl.href.endsWith("/"), requestUrl: request.url }),
    }),
  },
  GUARDED,
]

type Fetcher = { fetch(r: Request): Promise<Response> }
const prmResource = async (h: Fetcher, url: string): Promise<string> => ((await (await h.fetch(new Request(`${url}/.well-known/oauth-protected-resource/mcp`))).json()) as { resource: string }).resource

function mcpCall(h: Fetcher, url: string, command: string, headers: Record<string, string> = {}): Promise<Response> {
  return h.fetch(
    new Request(`${url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": VERSION, "Mcp-Method": "tools/call", "Mcp-Name": "execute", "Mcp-Param-Command": command, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: { command, args: {} }, _meta: envelope() } }),
    }),
  )
}
const structured = async (res: Response): Promise<any> => ((await res.json()) as any).result.structuredContent

describe("route ctx.publicUrl", () => {
  test("server.publicUrl 설정 = publicUrl (임의 Host · 위조 헤더 불변), request.url 불변. 접근마다 새 URL · href 끝 /", async () => {
    const h = createMcpFetchHandler({ registry, routes, server: { publicUrl: `${PUBLIC}/` } })
    for (const headers of [{}, FORGED]) {
      const body = (await (await h.fetch(new Request(`${INTERNAL}/where`, { headers }))).json()) as any
      assert.deepEqual(body, { href: `${PUBLIC}/`, fresh: true, endsWithSlash: true, requestUrl: `${INTERNAL}/where` })
    }
    await h.close()
  })

  test("미설정 = 요청 URL origin (PRM resource 와 같은 origin). 위조 헤더는 보지 않는다", async () => {
    const h = createMcpFetchHandler({ registry, routes, oauth: { authorizationServers: [ISSUER] } })
    const body = (await (await h.fetch(new Request(`${INTERNAL}/where`, { headers: FORGED }))).json()) as any
    assert.equal(body.href, `${INTERNAL}/`)
    assert.equal(body.requestUrl, `${INTERNAL}/where`)
    assert.equal(new URL(body.href).origin, new URL(await prmResource(h, INTERNAL)).origin)
    await h.close()
  })

  test("설정 시 PRM resource 와 같은 origin", async () => {
    const h = createMcpFetchHandler({ registry, routes, oauth: { authorizationServers: [ISSUER] }, server: { publicUrl: PUBLIC } })
    const body = (await (await h.fetch(new Request(`${INTERNAL}/where`, { headers: FORGED }))).json()) as any
    assert.equal(new URL(body.href).origin, new URL(await prmResource(h, INTERNAL)).origin)
    await h.close()
  })
})

describe("auth 두 번째 인자 publicUrl · resource", () => {
  type Seen = { path: string; href: string; fresh: boolean; resource: string | undefined; hasResourceKey: boolean }
  function harness(options: { publicUrl?: string; oauth?: { authorizationServers: string[]; resource?: string } }) {
    const seen: Seen[] = []
    const h = createMcpFetchHandler({
      registry,
      routes,
      ...(options.oauth ? { oauth: options.oauth } : {}),
      ...(options.publicUrl ? { server: { publicUrl: options.publicUrl } } : {}),
      api: { versions: { v1: { status: "current" } } },
      meta: { access: "auth", info: { name: "t", builtAt: "2026-01-01T00:00:00Z", environment: "test" } },
      auth: (req: { route?: { path: string }; headers: Headers }, ctx: McpAuthContext) => {
        seen.push({
          path: req.headers.get("x-probe") ?? "",
          href: ctx.publicUrl.href,
          fresh: ctx.publicUrl !== ctx.publicUrl,
          resource: ctx.resource,
          hasResourceKey: "resource" in ctx,
        })
        return user
      },
    })
    /** auth 를 부르는 모든 경로: /mcp · route · HTTP API · 루트 메타 */
    async function probeAll(base: string, extra: Record<string, string> = {}): Promise<Seen[]> {
      seen.length = 0
      const probe = (path: string) => ({ "x-probe": path, ...extra })
      await mcpCall(h, base, "where", probe("/mcp"))
      await h.fetch(new Request(`${base}/guarded`, { headers: probe("/guarded") }))
      await h.fetch(new Request(`${base}/v1/actions/where`, { method: "POST", headers: { ...probe("/v1/actions/where"), "Content-Type": "application/json", "mext-request": "1" }, body: "{}" }))
      await h.fetch(new Request(`${base}/.well-known/mext`, { headers: probe("/.well-known/mext") }))
      return [...seen]
    }
    return { h, probeAll }
  }
  const PATHS = ["/mcp", "/guarded", "/v1/actions/where", "/.well-known/mext"]

  test("publicUrl + oauth: 모든 auth 경로가 publicUrl · PRM 과 같은 resource (임의 Host · 위조 헤더에도 불변)", async () => {
    const { h, probeAll } = harness({ publicUrl: PUBLIC, oauth: { authorizationServers: [ISSUER] } })
    const prm = await prmResource(h, INTERNAL)
    assert.equal(prm, `${PUBLIC}/mcp`)
    for (const extra of [{}, FORGED]) {
      const seen = await probeAll(INTERNAL, extra)
      assert.deepEqual(seen.map((s) => s.path), PATHS)
      for (const s of seen) assert.deepEqual([s.href, s.fresh, s.resource], [`${PUBLIC}/`, true, prm], s.path)
    }
    await h.close()
  })

  test("oauth.resource 우선 (PRM resource 와 같은 값, path 포함). publicUrl 은 그대로 publicUrl", async () => {
    const resource = "https://other.example.com/api/mcp"
    const { h, probeAll } = harness({ publicUrl: PUBLIC, oauth: { authorizationServers: [ISSUER], resource } })
    assert.equal(await prmResource(h, INTERNAL), resource)
    for (const s of await probeAll(INTERNAL)) assert.deepEqual([s.href, s.resource], [`${PUBLIC}/`, resource], s.path)
    await h.close()
  })

  test("publicUrl 미설정 + oauth = 요청 URL origin (PRM 과 같은 값). 요청마다 달라진다", async () => {
    const { h, probeAll } = harness({ oauth: { authorizationServers: [ISSUER] } })
    for (const base of [INTERNAL, "http://127.0.0.1:9000"]) {
      const prm = await prmResource(h, base)
      for (const s of await probeAll(base, FORGED)) assert.deepEqual([s.href, s.resource], [`${base}/`, prm], s.path)
      assert.equal(prm, `${base}/mcp`)
    }
    await h.close()
  })

  test("oauth 없음 = resource undefined (키 없음), publicUrl 은 있다", async () => {
    const { h, probeAll } = harness({ publicUrl: PUBLIC })
    const seen = await probeAll(INTERNAL)
    assert.equal(seen.length, PATHS.length)
    for (const s of seen) assert.deepEqual([s.href, s.resource, s.hasResourceKey], [`${PUBLIC}/`, undefined, false], s.path)
    await h.close()
  })

  test("1인자 auth (req) 는 그대로 동작", async () => {
    const h = createMcpFetchHandler({ registry, routes, auth: (_req: unknown) => user, server: { publicUrl: PUBLIC } })
    assert.equal((await h.fetch(new Request(`${INTERNAL}/guarded`))).status, 200)
    await h.close()
  })

  test("Node 어댑터 ↔ fetch 처리기 동일 (같은 설정 · publicUrl 설정 시 위조 헤더에도)", async () => {
    const seen: string[] = []
    const options = {
      registry,
      oauth: { authorizationServers: [ISSUER] },
      server: { publicUrl: PUBLIC },
      auth: (_req: unknown, ctx: McpAuthContext) => (seen.push(`${ctx.publicUrl.href} ${ctx.resource}`), user),
    }
    const fetchHandler = createMcpFetchHandler(options)
    await mcpCall(fetchHandler, INTERNAL, "where", FORGED)
    await withHttp(options, async (server) => {
      await exec(server.url, "where", {}, { headers: { "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "http" } })
    })
    assert.deepEqual(seen, [`${PUBLIC}/ ${PUBLIC}/mcp`, `${PUBLIC}/ ${PUBLIC}/mcp`])
    await fetchHandler.close()
  })
})

describe("명령어 ctx.publicUrl", () => {
  test("MCP HTTP · HTTP API: 설정 = publicUrl, 미설정 = 요청 URL origin (위조 헤더 · 다른 Host 무시)", async () => {
    const pub = createMcpFetchHandler({ registry, server: { publicUrl: PUBLIC }, api: { versions: { v1: { status: "current" } } } })
    const plain = createMcpFetchHandler({ registry, api: { versions: { v1: { status: "current" } } } })
    const api = (h: Fetcher, base: string, headers: Record<string, string> = {}) =>
      h.fetch(new Request(`${base}/v1/actions/where`, { method: "POST", headers: { "Content-Type": "application/json", "mext-request": "1", ...headers }, body: "{}" }))
    for (const headers of [{}, FORGED]) {
      assert.deepEqual(await structured(await mcpCall(pub, INTERNAL, "where", headers)), { href: `${PUBLIC}/`, fresh: true })
      assert.deepEqual(await (await api(pub, INTERNAL, headers)).json(), { href: `${PUBLIC}/`, fresh: true })
      assert.deepEqual(await structured(await mcpCall(plain, INTERNAL, "where", headers)), { href: `${INTERNAL}/`, fresh: true })
      assert.deepEqual(await (await api(plain, "http://127.0.0.1:9000", headers)).json(), { href: "http://127.0.0.1:9000/", fresh: true })
    }
    await pub.close()
    await plain.close()
  })

  test("Node 어댑터 = fetch 처리기와 같다. 미설정 = 서버 요청 origin", async () => {
    await withHttp({ registry, server: { publicUrl: PUBLIC } }, async (server) => {
      const value = (await exec(server.url, "where", {}, { headers: { "X-Forwarded-Proto": "http", "X-Forwarded-Host": "evil.example" } })).structuredContent
      assert.deepEqual(value, { href: `${PUBLIC}/`, fresh: true })
    })
    await withHttp({ registry }, async (server) => {
      const value = (await exec(server.url, "where", {}, { headers: { "X-Forwarded-Host": "evil.example" } })).structuredContent as { href: string }
      assert.equal(value.href, `${new URL(server.url).origin}/`)
    })
  })

  test("task 실행 ctx 도 같은 값 (접근마다 새 URL)", async () => {
    const timing = { heartbeatMs: 30, lostAfterMs: 2_000, storePollMs: 20, shutdownMs: 500 }
    await withHttp({ registry, auth: () => user, state: memoryState(), taskTiming: timing, server: { publicUrl: PUBLIC } }, async (server) => {
      const tasks = { meta: { [CLIENT_CAPABILITIES_KEY]: { extensions: { [TASKS_EXTENSION]: {} } } } }
      const created = await exec(server.url, "slow", {}, tasks)
      assert.equal(created.resultType, "task", JSON.stringify(created))
      for (let i = 0; i < 300; i++) {
        const task = await result<any>(await rpc(server.url, "tasks/get", { taskId: created.taskId }, tasks))
        if (task.status === "completed") {
          assert.deepEqual(task.result.structuredContent, { href: `${PUBLIC}/`, fresh: true, task: true })
          return
        }
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw new Error("task did not complete")
    })
  })

  test("MCP stdio: server.publicUrl 또는 undefined", async () => {
    for (const [publicUrl, expected] of [[PUBLIC, { href: `${PUBLIC}/`, fresh: true }], [undefined, { href: null, fresh: null }]] as const) {
      const client = new StdioClient()
      const server = serveMcpStdio({ registry, ...(publicUrl ? { publicUrl } : {}), stdin: client.stdin, stdout: client.stdout })
      try {
        const out = await client.request("tools/call", { name: "execute", arguments: { command: "where", args: {} } })
        assert.deepEqual(out.structuredContent, expected)
      } finally {
        await server.close()
      }
    }
  })
})

describe("로컬 CLI (mext run) ctx.publicUrl", () => {
  const root = join(import.meta.dirname, "..")
  let tmp: string
  before(() => {
    tmp = mkdtempSync(join(tmpdir(), "mext-public-url-cli-"))
    symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
  })
  after(() => rmSync(tmp, { recursive: true, force: true }))

  function project(name: string, config: string): string {
    const dir = join(tmp, name)
    mkdirSync(join(dir, "commands"), { recursive: true })
    writeFileSync(join(dir, "mext.config.ts"), config)
    writeFileSync(
      join(dir, "commands/where.ts"),
      'import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand({ description: "Where", input: z.object({}), readOnly: true, execute: (_i, ctx) => ({ href: ctx.publicUrl?.href ?? null }) })\n',
    )
    return dir
  }
  async function run(cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = ""
    let stderr = ""
    const code = await runCli(["run", "where", "--json"], { cwd, isTTY: false, env: {}, stdin: Readable.from([]), stdout: { write: (s: string) => (stdout += s) }, stderr: { write: (s: string) => (stderr += s) } })
    return { code, stdout, stderr }
  }

  test("server.publicUrl 설정 = 정규화된 값, 미설정 = undefined", async () => {
    const withUrl = await run(project("with", `export default { server: { publicUrl: "${PUBLIC}/" } }\n`))
    assert.equal(withUrl.code, 0, withUrl.stderr)
    assert.deepEqual(JSON.parse(withUrl.stdout), { href: `${PUBLIC}/` })
    const without = await run(project("without", "export default {}\n"))
    assert.equal(without.code, 0, without.stderr)
    assert.deepEqual(JSON.parse(without.stdout), { href: null })
  })
})
