import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { createMcpFetchHandler, createRegistry, defineCommand, loadConfig, originAllowed, type McpHttpOptions, type RouteEntry } from "@obov/mext"

// server.allowedOrigins · allowedHosts 함수 형태 (§6 보안): 요청마다 호출, true 만 통과, 예외 · reject = 403 + onerror

const registry = createRegistry({
  commands: [{ id: "ping", command: defineCommand({ description: "Ping", input: z.object({}), readOnly: true, execute: () => ({ pong: true }) }) }],
})

const routes: RouteEntry[] = [
  { path: "/guarded", methods: ["GET"], load: async () => ({ origin: true, GET: () => new Response("guarded") }) },
  { path: "/open", methods: ["GET"], load: async () => ({ GET: () => new Response("open") }) },
]

const BASE = "http://127.0.0.1:3100"
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} }

function mcp(headers: Record<string, string> = {}): Request {
  return new Request(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/list",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } }),
  })
}

function api(headers: Record<string, string> = {}): Request {
  return new Request(`${BASE}/v1/actions/ping`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "mext-request": "1", ...headers },
    body: "{}",
  })
}

async function withHandler(server: McpHttpOptions["server"], run: (h: ReturnType<typeof createMcpFetchHandler>, errors: Error[]) => Promise<void>) {
  const errors: Error[] = []
  const h = createMcpFetchHandler({ registry, routes, api: { versions: { v1: { status: "current" } } }, server, onerror: (e) => errors.push(e) })
  try {
    await run(h, errors)
  } finally {
    await h.close()
  }
}

describe("server.allowedOrigins 함수", () => {
  test("true 반환 출처 = 통과, 그 외 = 403 (/mcp · route export origin · HTTP API). 목록 변경이 다음 요청에 반영", async () => {
    const extensions = new Set(["chrome-extension://aaaa"])
    const seen: string[] = []
    const allowed = (origin: string) => {
      seen.push(origin)
      return extensions.has(origin)
    }
    await withHandler({ allowedOrigins: allowed }, async (h) => {
      const ok = { origin: "chrome-extension://aaaa" }
      const later = { origin: "chrome-extension://bbbb" }
      assert.equal((await h.fetch(mcp(ok))).status, 200)
      assert.equal((await h.fetch(new Request(`${BASE}/guarded`, { headers: ok }))).status, 200)
      assert.equal((await h.fetch(api(ok))).status, 200)
      assert.equal((await h.fetch(mcp(later))).status, 403)
      assert.equal((await h.fetch(new Request(`${BASE}/guarded`, { headers: later }))).status, 403)
      const rejected = await h.fetch(api(later))
      assert.equal(rejected.status, 403)
      assert.equal(((await rejected.json()) as { error: { reason: string } }).error.reason, "origin")
      // 실행 중 추가 = 재시작 없이 다음 요청부터 통과
      extensions.add("chrome-extension://bbbb")
      assert.equal((await h.fetch(mcp(later))).status, 200)
      assert.equal((await h.fetch(new Request(`${BASE}/guarded`, { headers: later }))).status, 200)
      assert.equal((await h.fetch(api(later))).status, 200)
      // loopback 기본 없음: 함수가 전부 판정
      assert.equal((await h.fetch(mcp({ origin: "http://localhost:5173" }))).status, 403)
      assert.ok(seen.includes("chrome-extension://bbbb"))
    })
  })

  test("Origin 헤더 없음 = 함수 호출 없이 통과 (기존 규칙)", async () => {
    let calls = 0
    await withHandler({ allowedOrigins: () => (calls++, false) }, async (h) => {
      assert.equal((await h.fetch(mcp())).status, 200)
      assert.equal((await h.fetch(new Request(`${BASE}/guarded`))).status, 200)
      assert.equal((await h.fetch(api())).status, 200)
      assert.equal(calls, 0)
    })
  })

  test("Promise 반환 지원 · 예외 · reject = 403 + onerror · true 외 값 = 403", async () => {
    await withHandler({ allowedOrigins: async (o) => o === "https://app.example.com" }, async (h) => {
      assert.equal((await h.fetch(mcp({ origin: "https://app.example.com" }))).status, 200)
      assert.equal((await h.fetch(mcp({ origin: "https://evil.example" }))).status, 403)
    })
    await withHandler(
      {
        allowedOrigins: (o) => {
          throw new Error(`lookup failed for ${o}`)
        },
      },
      async (h, errors) => {
        assert.equal((await h.fetch(mcp({ origin: "https://app.example.com" }))).status, 403)
        assert.equal((await h.fetch(new Request(`${BASE}/guarded`, { headers: { origin: "https://app.example.com" } }))).status, 403)
        assert.equal((await h.fetch(api({ origin: "https://app.example.com" }))).status, 403)
        assert.equal(errors.length, 3)
        assert.match(errors[0]!.message, /lookup failed for https:\/\/app\.example\.com/)
      },
    )
    await withHandler({ allowedOrigins: () => Promise.reject(new Error("down")) }, async (h, errors) => {
      assert.equal((await h.fetch(mcp({ origin: "https://app.example.com" }))).status, 403)
      assert.equal(errors.length, 1)
    })
    // @ts-expect-error true 외 값 = 거부
    await withHandler({ allowedOrigins: () => "yes" }, async (h) => {
      assert.equal((await h.fetch(mcp({ origin: "https://app.example.com" }))).status, 403)
    })
  })

  test("목록 규칙 결합 = 함수 안에서 originAllowed", async () => {
    const ids = new Set(["chrome-extension://aaaa"])
    await withHandler({ allowedOrigins: (o) => originAllowed(o, ["loopback"]) || ids.has(o) }, async (h) => {
      assert.equal((await h.fetch(mcp({ origin: "http://localhost:5173" }))).status, 200)
      assert.equal((await h.fetch(mcp({ origin: "chrome-extension://aaaa" }))).status, 200)
      assert.equal((await h.fetch(mcp({ origin: "https://evil.example" }))).status, 403)
    })
  })
})

describe("server.allowedHosts 함수", () => {
  test("인자 = Host 원문 (포트 포함), true 만 통과, 모든 경로 403, 예외 = 403 + onerror", async () => {
    const hosts: string[] = []
    await withHandler(
      {
        allowedHosts: (host) => {
          hosts.push(host)
          return host === "api.example.com:8443"
        },
      },
      async (h) => {
        assert.equal((await h.fetch(new Request("https://api.example.com:8443/open"))).status, 200)
        assert.equal((await h.fetch(new Request("https://api.example.com/open"))).status, 403)
        assert.equal((await h.fetch(new Request("https://evil.example:8443/mcp", { method: "POST", body: "{}" }))).status, 403)
        assert.equal((await h.fetch(new Request("https://evil.example:8443/nope"))).status, 403)
        assert.deepEqual(hosts.slice(0, 2), ["api.example.com:8443", "api.example.com"])
      },
    )
    await withHandler({ allowedHosts: async () => Promise.reject(new Error("dns")) }, async (h, errors) => {
      const r = await h.fetch(new Request("https://api.example.com/open"))
      assert.equal(r.status, 403)
      assert.equal(((await r.json()) as { error: { reason: string } }).error.reason, "host")
      assert.equal(errors.length, 1)
    })
  })
})

test("mext.config.ts 형식: allowedOrigins · allowedHosts = 문자열 배열 또는 함수, 그 외 = 설정 오류", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mext-origin-fn-"))
  try {
    const bad: [string, RegExp][] = [
      ["allowedOrigins: 'https://app.example.com'", /server\.allowedOrigins/],
      ["allowedOrigins: [1]", /server\.allowedOrigins/],
      ["allowedHosts: 'api.example.com'", /server\.allowedHosts/],
    ]
    for (const [i, [value, error]] of bad.entries()) {
      const sub = join(dir, `bad${i}`)
      mkdirSync(sub)
      writeFileSync(join(sub, "mext.config.ts"), `export default { server: { ${value} } }\n`)
      await assert.rejects(loadConfig(sub), error, value)
    }
    const ok = join(dir, "ok")
    mkdirSync(ok)
    writeFileSync(join(ok, "mext.config.ts"), "export default { server: { allowedOrigins: (o) => o === 'x', allowedHosts: async () => true } }\n")
    const config = await loadConfig(ok)
    assert.equal(typeof config.server?.allowedOrigins, "function")
    assert.equal(typeof config.server?.allowedHosts, "function")
    const list = join(dir, "list")
    mkdirSync(list)
    writeFileSync(join(list, "mext.config.ts"), "export default { server: { allowedOrigins: ['loopback', 'chrome-extension://aaaa'] } }\n")
    assert.deepEqual((await loadConfig(list)).server?.allowedOrigins, ["loopback", "chrome-extension://aaaa"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("server.publicUrl 은 함수형 allowedOrigins · allowedHosts 판정에 영향 없음", () => {
  const forged = { "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "https", Forwarded: "host=evil.example;proto=https" }

  test("함수에 넘어가는 값 · 결과가 publicUrl 유무와 같고 위조 헤더에도 불변", async () => {
    const outcomes: unknown[] = []
    for (const publicUrl of [undefined, "https://api.example.com", "https://evil.example"]) {
      const origins: string[] = []
      const hosts: string[] = []
      const results: number[] = []
      const h = createMcpFetchHandler({
        registry,
        routes,
        server: {
          ...(publicUrl ? { publicUrl } : {}),
          allowedOrigins: (o) => (origins.push(o), o === "https://app.example.com"),
          allowedHosts: (host) => (hosts.push(host), host === "127.0.0.1:3100"),
        },
      })
      try {
        for (const extra of [{}, forged]) {
          results.push((await h.fetch(mcp({ origin: "https://app.example.com", ...extra }))).status)
          results.push((await h.fetch(mcp({ origin: "https://api.example.com", ...extra }))).status)
          results.push((await h.fetch(new Request(`${BASE}/open`, { headers: extra }))).status)
          results.push((await h.fetch(new Request("http://evil.example/open", { headers: { ...extra, host: "evil.example" } }))).status)
        }
      } finally {
        await h.close()
      }
      outcomes.push({ origins, hosts, results })
    }
    assert.deepEqual(outcomes[1], outcomes[0])
    assert.deepEqual(outcomes[2], outcomes[0])
    const { origins, hosts, results } = outcomes[0] as { origins: string[]; hosts: string[]; results: number[] }
    assert.ok(origins.every((o) => o.startsWith("https://")) && !origins.includes("https://evil.example"))
    assert.ok(hosts.every((x) => x === "127.0.0.1:3100" || x === "evil.example"))
    assert.ok(results.includes(200) && results.includes(403))
  })
})
