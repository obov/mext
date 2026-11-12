import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { connect, type Socket } from "node:net"
import { createRegistry, startMcpHttpServer, type McpHttpServer, type RouteEntry } from "@obov/mext"

// node:http 어댑터 (startMcpHttpServer): 조기 거부 (413 · 403) 뒤 읽지 않은 요청 본문 = 버리며 읽는다.
// 클라이언트는 응답을 받고 본문 쓰기를 끝내며, 같은 keep-alive 연결의 다음 요청이 처리된다. 선언 길이가 상한 (64 MiB) 초과 = 응답 후 연결 종료

/** 소켓 버퍼보다 큰 본문 */
const BODY = 8 * 1024 * 1024

const read = async (request: Request) => new Response(String((await request.text()).length))
const routes: RouteEntry[] = [
  { path: "/upload", methods: ["POST"], load: async () => ({ maxBodyBytes: 1024, POST: read }) },
  { path: "/guarded", methods: ["POST"], load: async () => ({ origin: true, POST: read }) },
  { path: "/ignore", methods: ["POST"], load: async () => ({ POST: () => new Response("ignored") }) },
  { path: "/ok", methods: ["GET"], load: async () => ({ GET: () => new Response("ok") }) },
]

/** raw 소켓 HTTP/1.1 클라이언트: 응답 상태 줄을 차례로 */
class RawClient {
  private data = ""
  private waiters: (() => void)[] = []
  error: string | undefined
  closed = false
  readonly socket: Socket

  constructor(socket: Socket) {
    this.socket = socket
    socket.setEncoding("utf8")
    socket.on("data", (chunk: string) => {
      this.data += chunk
      this.wake()
    })
    socket.on("error", (e: NodeJS.ErrnoException) => (this.error ??= e.code ?? e.message))
    socket.on("close", () => {
      this.closed = true
      this.wake()
    })
  }

  private wake(): void {
    for (const w of this.waiters.splice(0)) w()
  }

  statuses(): string[] {
    return [...this.data.matchAll(/HTTP\/1\.1 (\d{3})/g)].map((m) => m[1]!)
  }

  head(): string {
    return this.data.slice(0, this.data.indexOf("\r\n\r\n")).toLowerCase()
  }

  /** n 번째 응답 상태 (없으면 시간 초과 · 연결 종료 = undefined) */
  async status(n: number, ms = 5_000): Promise<string | undefined> {
    const deadline = Date.now() + ms
    while (this.statuses().length < n && !this.closed && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, deadline - Date.now())
        this.waiters.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    return this.statuses()[n - 1]
  }

  /** 본문 쓰기 (backpressure). 끝까지 썼으면 true, 시간 초과 · 연결 종료 · 오류 = false */
  async writeBody(size: number, chunked: boolean, ms = 5_000): Promise<boolean> {
    const chunk = Buffer.alloc(64 * 1024, 120)
    const deadline = Date.now() + ms
    for (let sent = 0; sent < size; sent += chunk.length) {
      if (this.closed || this.error !== undefined || Date.now() > deadline) return false
      const piece = chunked ? Buffer.concat([Buffer.from(`${chunk.length.toString(16)}\r\n`), chunk, Buffer.from("\r\n")]) : chunk
      if (!this.socket.write(piece)) {
        const drained = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), deadline - Date.now())
          this.socket.once("drain", () => {
            clearTimeout(timer)
            resolve(true)
          })
        })
        if (!drained) return false
      }
    }
    if (chunked) this.socket.write("0\r\n\r\n")
    return this.error === undefined
  }
}

async function open(server: McpHttpServer): Promise<RawClient> {
  const socket = connect(server.port, "127.0.0.1")
  await new Promise<void>((resolve, reject) => socket.once("connect", resolve).once("error", reject))
  return new RawClient(socket)
}

function header(server: McpHttpServer, path: string, headers: Record<string, string>, framing: Record<string, string>): string {
  const all = { Host: `127.0.0.1:${server.port}`, ...headers, ...framing }
  return `POST ${path} HTTP/1.1\r\n${Object.entries(all).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`
}

describe("node:http 어댑터: 조기 거부 뒤 남은 요청 본문", () => {
  let server: McpHttpServer
  before(async () => {
    server = await startMcpHttpServer({
      registry: createRegistry({ commands: [] }),
      routes,
      server: { port: 0, maxBodyBytes: 1024, allowedHosts: ["127.0.0.1"] },
    })
  })
  after(() => server.close())

  const cases: [string, string, Record<string, string>, boolean, string][] = [
    ["route export maxBodyBytes 413 (Content-Length)", "/upload", {}, false, "413"],
    ["route export maxBodyBytes 413 (chunked)", "/upload", {}, true, "413"],
    ["/mcp server.maxBodyBytes 413", "/mcp", { "Content-Type": "application/json" }, false, "413"],
    ["/mcp Origin 403", "/mcp", { Origin: "https://evil.example" }, false, "403"],
    ["route export origin 403", "/guarded", { Origin: "https://evil.example" }, true, "403"],
    ["server.allowedHosts 403", "/upload", { Host: "evil.example" }, false, "403"],
    ["본문을 읽지 않는 핸들러 200", "/ignore", {}, false, "200"],
  ]
  for (const [name, path, headers, chunked, expected] of cases) {
    test(`${name}: 응답 수신 · 본문 쓰기 완료 · 같은 연결의 다음 요청 200`, async () => {
      const client = await open(server)
      try {
        client.socket.write(header(server, path, headers, chunked ? { "Transfer-Encoding": "chunked" } : { "Content-Length": String(BODY) }))
        const [written, status] = await Promise.all([client.writeBody(BODY, chunked), client.status(1)])
        assert.equal(status, expected)
        assert.equal(written, true, `body write did not finish (error ${client.error ?? "-"}, closed ${client.closed})`)
        client.socket.write(`GET /ok HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n\r\n`)
        assert.equal(await client.status(2), "200")
      } finally {
        client.socket.destroy()
      }
    })
  }

  test("선언 길이가 버림 상한 (64 MiB) 초과 = 응답 (Connection: close) 후 연결 종료, 서버는 계속 응답", async () => {
    const client = await open(server)
    try {
      client.socket.write(header(server, "/mcp", { Origin: "https://evil.example" }, { "Content-Length": String(100 * 1024 * 1024) }))
      client.socket.write(Buffer.alloc(64 * 1024, 120))
      assert.equal(await client.status(1), "403")
      assert.match(client.head(), /connection: close/)
      const deadline = Date.now() + 5_000
      while (!client.closed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
      assert.equal(client.closed, true)
    } finally {
      client.socket.destroy()
    }
    assert.equal(await (await fetch(new URL("/ok", server.url))).text(), "ok")
  })
})
