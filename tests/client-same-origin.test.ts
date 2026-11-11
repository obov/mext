import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { Readable } from "node:stream"
import { z } from "zod"
import { ANONYMOUS, createMcpFetchHandler, createRegistry, defineCommand, startMcpHttpServer, type McpHttpOptions, type McpHttpServer, type Principal } from "@obov/mext"
import { CallError, createClient } from "@obov/mext/client"

// 같은 출처 연결 (specs/client.md §5): 웹 서버가 /mcp 를 mext 서버로 프록시하거나, mext 의 fetch 처리기를 웹 서버에 마운트한다.
// 두 연결 모두에서 Authorization 전달 · SSE 진행률이 버퍼링 없이 도착 · 취소 전달 · Origin 검사 (server.allowedOrigins) 를 확인한다.
// 웹 서버 = node:http 위의 Web 표준 (Request → Response) 처리기. 브라우저가 붙이는 Origin 은 client 의 headers 로 흉내 낸다

const ran: string[] = []
/** jobs.gated 가 첫 진행률 뒤에 기다리는 문 */
let gate: { open: () => void; opened: Promise<void> }
const newGate = (): void => {
  let open!: () => void
  const opened = new Promise<void>((resolve) => (open = resolve))
  gate = { open, opened }
}

const registry = createRegistry({
  commands: [
    {
      id: "whoami",
      command: defineCommand({ description: "Who is calling", input: z.object({}), readOnly: true, execute: (_i, ctx) => ({ id: ctx.principal.id }) }),
    },
    {
      id: "jobs.gated",
      command: defineCommand({
        description: "Reports progress, then waits for the gate",
        input: z.object({}),
        readOnly: true,
        async execute(_input, ctx) {
          ctx.progress({ progress: 1, total: 2, message: "first" })
          await gate.opened
          return { done: true }
        },
      }),
    },
    {
      id: "jobs.wait",
      command: defineCommand({
        description: "Wait until cancelled",
        input: z.object({}),
        readOnly: true,
        execute: (_input, ctx) =>
          new Promise((_resolve, reject) => {
            ran.push("wait:started")
            ctx.signal.addEventListener("abort", () => {
              ran.push("wait:aborted")
              reject(new Error("aborted"))
            })
          }),
      }),
    },
  ],
})

const auth = ({ authorization }: { authorization: string | undefined }): Principal =>
  authorization === "Bearer alice" ? { id: "alice", kind: "token", scopes: ["*"] } : ANONYMOUS

type WebHandler = (request: Request) => Promise<Response>

/** node:http 위의 Web 표준 처리기 (웹 앱 서버 역할). 응답 본문을 받는 대로 쓴다 · 연결 종료 = request.signal abort */
async function serveWeb(handler: WebHandler): Promise<{ origin: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const controller = new AbortController()
    res.on("close", () => {
      if (!res.writableFinished) controller.abort()
    })
    const headers = new Headers()
    for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value)
    const hasBody = req.method !== "GET" && req.method !== "HEAD"
    const request = new Request(`http://${req.headers.host}${req.url}`, {
      method: req.method ?? "GET",
      headers,
      ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: "half" as const } : {}),
      signal: controller.signal,
    })
    void handler(request).then(
      async (response) => {
        res.writeHead(response.status, Object.fromEntries(response.headers))
        res.flushHeaders()
        if (response.body) {
          const reader = response.body.getReader()
          res.on("close", () => void reader.cancel().catch(() => {}))
          try {
            for (;;) {
              const { done, value } = await reader.read()
              if (done || res.destroyed) break
              res.write(value)
            }
          } catch {
            // 취소된 스트림
          }
        }
        res.end()
      },
      () => res.destroy(),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** specs/client.md §5 의 프록시: 요청을 그대로 mext 서버로 다시 보낸다 (헤더 · 본문 · 취소 신호), 응답 스트림 그대로 반환 */
const proxyTo =
  (upstream: string): WebHandler =>
  async (request) => {
    if (new URL(request.url).pathname !== "/mcp") return new Response("app", { status: 200 })
    return fetch(upstream, {
      method: request.method,
      headers: request.headers,
      body: await request.arrayBuffer(),
      signal: request.signal,
    })
  }

interface Connection {
  /** 웹 앱 출처의 /mcp */
  url: string
  close(): Promise<void>
}

/** 연결 방법별: mext 옵션 → 웹 앱 출처의 /mcp */
const CONNECTIONS: Record<string, (options: Partial<McpHttpOptions>) => Promise<Connection>> = {
  "프록시 (웹 서버 → mext 서버)": async (options) => {
    const mext: McpHttpServer = await startMcpHttpServer({ registry, auth, server: { port: 0, ...options.server } })
    const web = await serveWeb(proxyTo(mext.url))
    return { url: `${web.origin}/mcp`, close: async () => void (await Promise.all([web.close(), mext.close()])) }
  },
  "마운트 (fetch 처리기를 웹 서버 안에서)": async (options) => {
    // handler.js (mext build) = 같은 처리기 (createFetchHandler → createMcpFetchHandler, mext.config.ts 의 server.allowedOrigins)
    const mext = createMcpFetchHandler({ registry, auth, ...(options.server ? { server: options.server } : {}) })
    const web = await serveWeb(async (request) => (new URL(request.url).pathname === "/mcp" ? mext.fetch(request) : new Response("app")))
    return { url: `${web.origin}/mcp`, close: async () => void (await Promise.all([web.close(), mext.close()])) }
  },
}

for (const [name, connect] of Object.entries(CONNECTIONS)) {
  describe(`같은 출처 연결: ${name}`, () => {
    let conn: Connection
    before(async () => {
      conn = await connect({})
    })
    after(() => conn.close())

    test("Authorization 이 그대로 전달된다 (없으면 anonymous)", async () => {
      assert.deepEqual(await createClient({ url: conn.url, token: "alice" }).call("whoami"), { id: "alice" })
      assert.deepEqual(await createClient({ url: conn.url }).call("whoami"), { id: "anonymous" })
    })

    test("SSE 진행률이 버퍼링 없이 도착한다 (호출이 끝나기 전에)", async () => {
      newGate()
      const seen: unknown[] = []
      let first!: () => void
      const gotFirst = new Promise<void>((resolve) => (first = resolve))
      const sse: Array<string | null> = []
      const capture: typeof fetch = async (input, init) => {
        const response = await fetch(input, init)
        if (response.headers.get("content-type")?.startsWith("text/event-stream")) sse.push(response.headers.get("x-accel-buffering"))
        return response
      }
      const pending = createClient({ url: conn.url, fetch: capture }).call("jobs.gated", {}, { onProgress: (u) => (seen.push(u), first()) })
      // 핸들러가 문 앞에서 기다리는 동안 첫 진행률이 와야 한다
      await gotFirst
      assert.deepEqual(seen, [{ progress: 1, total: 2, message: "first" }])
      gate.open()
      assert.deepEqual(await pending, { done: true })
      // nginx 용 버퍼링 끄기 헤더가 프록시를 거쳐도 남는다
      assert.deepEqual(sse, ["no"])
    })

    test("취소가 mext 핸들러까지 전달된다 (signal abort → ctx.signal)", async () => {
      ran.length = 0
      const controller = new AbortController()
      const pending = createClient({ url: conn.url }).call("jobs.wait", {}, { signal: controller.signal, onProgress: () => {} })
      await until(() => ran.includes("wait:started"))
      controller.abort(new Error("stop"))
      await assert.rejects(pending, /stop/)
      await until(() => ran.includes("wait:aborted"))
    })

    test("Origin 검사: 웹 앱 출처가 그대로 전달된다. loopback = 통과, 그 외 = 403 (allowedOrigins 에 적으면 통과)", async () => {
      const from = (origin: string | undefined, url = conn.url) =>
        createClient({ url, ...(origin ? { headers: { Origin: origin } } : {}) }).safeCall("whoami")
      // 개발: loopback 출처는 설정 없이 통과. Origin 없음 (브라우저가 아닌 호출 · 프록시가 지운 경우) = 검사 없음
      assert.equal((await from("http://localhost:5173")).ok, true)
      assert.equal((await from(undefined)).ok, true)
      // 배포: 웹 앱 출처가 loopback 이 아니면 같은 출처 요청이어도 403
      const blocked = await from("https://app.example.com")
      assert.ok(!blocked.ok && blocked.error instanceof CallError)
      assert.deepEqual(
        { code: blocked.error.code, status: blocked.error.status, message: blocked.error.message },
        { code: "REMOTE_ERROR", status: 403, message: "Forbidden: origin https://app.example.com is not allowed." },
      )
      const allowed = await connect({ server: { allowedOrigins: ["https://app.example.com"] } })
      try {
        assert.equal((await from("https://app.example.com", allowed.url)).ok, true)
        // 목록을 적으면 loopback 도 목록에 있어야 한다
        assert.equal((await from("http://localhost:5173", allowed.url)).ok, false)
      } finally {
        await allowed.close()
      }
    })

    test("mext 서버는 CORS 응답을 보내지 않는다 (preflight OPTIONS = 405 · Access-Control-* 없음)", async () => {
      const preflight = await fetch(conn.url, {
        method: "OPTIONS",
        headers: { Origin: "http://localhost:5173", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type" },
      })
      assert.equal(preflight.status, 405)
      assert.equal(preflight.headers.get("access-control-allow-origin"), null)
      await preflight.body?.cancel()
    })
  })
}

async function until(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
