import { after, describe, test } from "node:test"
import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { createClient, isCallError } from "@obov/mext/client"

// 전송 실패 세부값 (specs/client.md §2.3): REMOTE_ERROR 의 details.transport = { kind: connect | http | stream, status? } · CallError.status
// 실제 소켓으로: 닫힌 포트 · 502 HTML 응답 서버 · 응답 도중 끊는 서버

const servers: Server[] = []
async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
}
async function closedPort(): Promise<string> {
  const url = await listen(() => {})
  const server = servers.pop()!
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return url
}
const rejected = (p: Promise<unknown>) => p.then(() => assert.fail("resolved"), (e: unknown) => e)

after(() => {
  for (const server of servers) {
    server.closeAllConnections()
    server.close()
  }
})

describe("REMOTE_ERROR details.transport", () => {
  test("연결 거부 = kind connect (status 없음) — call · subscribe", async () => {
    const url = await closedPort()
    const client = createClient({ url })
    for (const error of [await rejected(client.call("users.get", { id: "a" })), await rejected(client.subscribe(["docs://readme"]))]) {
      assert.ok(isCallError(error, "REMOTE_ERROR"))
      assert.deepEqual(error.details.transport, { kind: "connect" })
      assert.equal(error.status, undefined)
    }
  })

  test("502 HTML 응답 = kind http · status 502 (details.transport · CallError.status) — call · subscribe", async () => {
    const url = await listen((_req, res) => {
      res.writeHead(502, { "content-type": "text/html" }).end("<html>Bad Gateway</html>")
    })
    const client = createClient({ url })
    for (const error of [await rejected(client.call("users.get", { id: "a" })), await rejected(client.subscribe(["docs://readme"]))]) {
      assert.ok(isCallError(error, "REMOTE_ERROR"))
      assert.deepEqual(error.details.transport, { kind: "http", status: 502 })
      assert.equal(error.status, 502)
      assert.equal(error.details.rpc, undefined)
    }
  })

  test("호출 응답 스트림이 끊김 = kind stream (status = 응답 상태)", async () => {
    const url = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(": keepalive\n\n")
      setTimeout(() => res.destroy(), 30)
    })
    const error = await rejected(createClient({ url }).call("users.get", { id: "a" }))
    assert.ok(isCallError(error, "REMOTE_ERROR"))
    assert.deepEqual(error.details.transport, { kind: "stream", status: 200 })
    assert.equal(error.status, 200)
  })

  test("ack 뒤 스트림 끊김 = closed error REMOTE_ERROR transport stream", async () => {
    const ack = { jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: { notifications: { resourceSubscriptions: ["docs://readme"] } } }
    const url = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(`data: ${JSON.stringify(ack)}\n\n`)
      setTimeout(() => res.destroy(), 50)
    })
    const sub = await createClient({ url }).subscribe(["docs://readme"])
    assert.deepEqual(sub.resources, ["docs://readme"])
    const end = await sub.closed
    assert.ok(end.reason === "error")
    assert.equal(end.error.code, "REMOTE_ERROR")
    assert.deepEqual(end.error.details.transport, { kind: "stream", status: 200 })
    assert.equal(end.error.status, 200)
  })
})
