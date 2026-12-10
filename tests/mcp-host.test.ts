import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { request as httpRequest } from "node:http"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import {
  createMcpFetchHandler,
  createRegistry,
  defineCommand,
  hostAllowed,
  loadConfig,
  startMcpHttpServer,
  type McpHttpOptions,
  type McpHttpServer,
  type RouteEntry,
} from "@obov/mext"

// server.allowedHosts (§6 보안 Host): 미지정 = 검사 없음, 지정 = 목록 밖 Host 의 모든 요청 403 (/mcp · routes · well-known · 없는 경로)

const registry = createRegistry({
  commands: [{ id: "ping", command: defineCommand({ description: "Ping", input: z.object({}), readOnly: true, execute: () => ({ pong: true }) }) }],
})

const routes: RouteEntry[] = [
  { path: "/hooks/open", methods: ["GET", "POST"], load: async () => ({ GET: () => new Response("open"), POST: () => new Response("posted") }) },
  { path: "/guarded", methods: ["GET"], load: async () => ({ origin: true, GET: () => new Response("guarded") }) },
]

const LIST = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/list",
  params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
})

/** node:http 로 Host 헤더를 직접 지정한 요청 (fetch 는 Host 를 바꿀 수 없다) */
function send(server: McpHttpServer, path: string, host: string, method = "GET", body?: string, extra: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: host, ...extra }
    if (body !== undefined) {
      headers["Content-Type"] = "application/json"
      headers.Accept = "application/json, text/event-stream"
      headers["MCP-Protocol-Version"] = "2026-07-28"
      headers["Mcp-Method"] = "tools/list"
    }
    const req = httpRequest({ host: "127.0.0.1", port: server.port, path, method, headers, agent: false }, (res) => {
      let text = ""
      res.setEncoding("utf8")
      res.on("data", (chunk: string) => (text += chunk))
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }))
    })
    req.on("error", reject)
    req.end(body)
  })
}

async function withServer(server: McpHttpOptions["server"], run: (s: McpHttpServer) => Promise<void>): Promise<void> {
  const s = await startMcpHttpServer({ registry, routes, oauth: { authorizationServers: ["https://auth.example.com"] }, server: { port: 0, ...server } })
  try {
    await run(s)
  } finally {
    await s.close()
  }
}

describe("server.allowedHosts", () => {
  test("미지정 = 검사 없음 (Host: evil.example 이 /mcp · route 에 닿는다, 기존 동작)", async () => {
    await withServer({}, async (s) => {
      assert.equal((await send(s, "/mcp", "evil.example", "POST", LIST)).status, 200)
      assert.equal((await send(s, "/hooks/open", "evil.example")).body, "open")
    })
  })

  test("지정 = 목록 밖 Host 는 모든 경로 403 (/mcp = JSON-RPC 오류, 그 외 = REQUEST_REJECTED host)", async () => {
    await withServer({ allowedHosts: ["api.example.com"] }, async (s) => {
      const mcp = await send(s, "/mcp", "evil.example", "POST", LIST)
      assert.equal(mcp.status, 403)
      assert.deepEqual(JSON.parse(mcp.body).error, { code: -32_000, message: "Forbidden: host evil.example is not allowed." })
      for (const [path, method] of [
        ["/hooks/open", "GET"],
        ["/hooks/open", "POST"],
        ["/guarded", "GET"],
        ["/.well-known/oauth-protected-resource/mcp", "GET"],
        ["/nope", "GET"],
      ] as const) {
        const res = await send(s, path, "evil.example", method)
        assert.equal(res.status, 403, `${method} ${path}`)
        assert.deepEqual(JSON.parse(res.body), {
          error: { code: "REQUEST_REJECTED", message: "Forbidden: host evil.example is not allowed.", reason: "host" },
        })
      }
      // 127.0.0.1 로 접속해도 Host 가 목록 밖이면 403 (loopback 은 항목에 있을 때만)
      assert.equal((await send(s, "/hooks/open", `127.0.0.1:${s.port}`)).status, 403)
    })
  })

  test("목록 안 Host = 통과 (포트 없는 항목 = 모든 포트 · 대소문자 · 끝 \".\" 무시), route export 와 무관", async () => {
    await withServer({ allowedHosts: ["api.example.com"] }, async (s) => {
      assert.equal((await send(s, "/mcp", "api.example.com", "POST", LIST)).status, 200)
      for (const host of ["api.example.com", "API.Example.com:8443", "api.example.com.:443"]) {
        assert.equal((await send(s, "/hooks/open", host)).body, "open", host)
      }
      assert.equal((await send(s, "/guarded", "api.example.com")).body, "guarded")
      assert.equal((await send(s, "/.well-known/oauth-protected-resource/mcp", "api.example.com")).status, 200)
      assert.equal((await send(s, "/nope", "api.example.com")).status, 404)
    })
  })

  test('"loopback" = localhost · 127.0.0.1 · [::1] (포트 무관)', async () => {
    await withServer({ allowedHosts: ["loopback"] }, async (s) => {
      for (const host of [`127.0.0.1:${s.port}`, "localhost", "localhost:5173", "[::1]:3100"]) {
        assert.equal((await send(s, "/hooks/open", host)).status, 200, host)
      }
      for (const host of ["evil.example", "127.0.0.2", "localhost.evil.example"]) {
        assert.equal((await send(s, "/hooks/open", host)).status, 403, host)
      }
    })
  })

  test("fetch 처리기 (handler.js 마운트) = 같은 검사. Host 헤더 없음 = 요청 URL 의 host", async () => {
    const handler = createMcpFetchHandler({ registry, routes, server: { allowedHosts: ["api.example.com:8443"] } })
    try {
      assert.equal((await handler.fetch(new Request("https://api.example.com:8443/hooks/open"))).status, 200)
      assert.equal((await handler.fetch(new Request("https://api.example.com/hooks/open"))).status, 403)
      assert.equal((await handler.fetch(new Request("https://evil.example:8443/hooks/open"))).status, 403)
    } finally {
      await handler.close()
    }
  })

  test("hostAllowed: 포트 지정 항목 = 그 포트만 · * = 전체 · 형식 오류 = 거부", () => {
    assert.equal(hostAllowed("api.example.com:8443", ["api.example.com:8443"]), true)
    assert.equal(hostAllowed("api.example.com", ["api.example.com:8443"]), false)
    assert.equal(hostAllowed("api.example.com:9000", ["api.example.com:8443"]), false)
    assert.equal(hostAllowed("anything.example", ["*"]), true)
    assert.equal(hostAllowed("", ["api.example.com"]), false)
    assert.equal(hostAllowed("api.example.com/x", ["api.example.com"]), false)
    assert.equal(hostAllowed("user@api.example.com", ["api.example.com"]), false)
    assert.equal(hostAllowed("localhost", ["api.example.com"]), false)
  })

  test("mext.config.ts server.allowedHosts 형식 = 문자열 배열 (호스트 · 호스트:포트 · loopback · *)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mext-hosts-"))
    try {
      for (const [i, value] of ["'api.example.com'", "[1]", "['https://api.example.com']", "['a b']", "['']"].entries()) {
        const sub = join(dir, String(i))
        mkdirSync(sub)
        writeFileSync(join(sub, "mext.config.ts"), `export default { server: { allowedHosts: ${value} } }\n`)
        await assert.rejects(loadConfig(sub), /server\.allowedHosts/, value)
      }
      // 유효한 설정 = 새 폴더 (Bun 에서 tmp 루트 폴더에 나중에 쓴 설정 파일을 찾지 못함)
      const ok = join(dir, "ok")
      mkdirSync(ok)
      writeFileSync(join(ok, "mext.config.ts"), "export default { server: { allowedHosts: ['api.example.com', 'api.example.com:8443', 'loopback', '*'] } }\n")
      assert.deepEqual((await loadConfig(ok)).server?.allowedHosts, ["api.example.com", "api.example.com:8443", "loopback", "*"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("server.publicUrl 은 Host · Origin 판정에 쓰지 않는다", () => {
  test("publicUrl 유무와 무관하게 allowedHosts 판정 동일, 위조 X-Forwarded-Host · Proto · Forwarded 주입에도 불변", async () => {
    const forgedAsAllowed = { "X-Forwarded-Host": "api.example.com", "X-Forwarded-Proto": "https", Forwarded: "host=api.example.com;proto=https" }
    const forgedAsEvil = { "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "http", Forwarded: "host=evil.example;proto=http" }
    for (const publicUrl of [undefined, "https://evil.example", "https://api.example.com"]) {
      await withServer({ allowedHosts: ["api.example.com"], ...(publicUrl ? { publicUrl } : {}) }, async (s) => {
        assert.equal((await send(s, "/mcp", "api.example.com", "POST", LIST)).status, 200)
        assert.equal((await send(s, "/mcp", "api.example.com", "POST", LIST, forgedAsEvil)).status, 200)
        assert.equal((await send(s, "/mcp", "evil.example", "POST", LIST)).status, 403)
        assert.equal((await send(s, "/mcp", "evil.example", "POST", LIST, forgedAsAllowed)).status, 403)
        assert.equal((await send(s, "/hooks/open", "evil.example", "GET", undefined, forgedAsAllowed)).status, 403)
      })
    }
  })

  test("allowedHosts 미지정 = publicUrl 이 있어도 검사 없음 (Host 자동 파생 없음)", async () => {
    await withServer({ publicUrl: "https://api.example.com" }, async (s) => {
      assert.equal((await send(s, "/mcp", "evil.example", "POST", LIST)).status, 200)
    })
  })

  test("allowedOrigins 판정도 publicUrl 과 무관 (publicUrl origin 이 목록 밖이면 거부)", async () => {
    const h = createMcpFetchHandler({ registry, server: { publicUrl: "https://api.example.com" } })
    const res = await h.fetch(new Request("http://x.test/mcp", { method: "POST", headers: { Origin: "https://api.example.com", "Content-Type": "application/json" }, body: "{}" }))
    assert.equal(res.status, 403)
    await h.close()
  })
})
