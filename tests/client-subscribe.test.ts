import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { z } from "zod"
import {
  createRegistry,
  createResourceSet,
  defineCommand,
  defineResource,
  memoryState,
  startMcpHttpServer,
  unauthenticated,
  withResources,
  type McpHttpServer,
  type Principal,
} from "@obov/mext"
import { CallError, createClient, isCallError, type ResourceUpdate } from "@obov/mext/client"

// 타입 client 의 자원 갱신 구독 (specs/client.md §2.4): client.subscribe = subscriptions/listen (mext.md §12.5)

const touch = defineCommand({
  description: "Mark a resource as updated",
  input: z.object({ uri: z.string() }),
  readOnly: true,
  async execute({ uri }, ctx) {
    await ctx.resourceUpdated(uri)
    return { ok: true }
  },
})

const read = () => "x"
const resources = createResourceSet([
  { resource: defineResource({ uri: "docs://readme", description: "Readme", subscribe: true, read }) },
  { resource: defineResource({ uri: "users://{id}/profile", description: "Profile", subscribe: true, scopes: ["users:read"], read }) },
  { resource: defineResource({ uri: "app://static", description: "Not subscribable", read }) },
])
const registry = withResources(createRegistry({ commands: [{ id: "touch", command: touch }] }), resources)

const PRINCIPALS: Record<string, Principal> = {
  reader: { id: "u_reader", kind: "token", scopes: ["users:read"] },
  plain: { id: "u_plain", kind: "token", scopes: [] },
}
const auth = ({ authorization }: { authorization: string | undefined }): Principal => {
  const principal = PRINCIPALS[authorization?.replace(/^Bearer /, "") ?? ""]
  if (!principal) throw unauthenticated(authorization ? "invalid_token" : "missing_token")
  return principal
}

const REQUESTED = ["docs://readme", "users://usr_1/profile", "app://static", "nope://x", "docs://readme"]

/** 조건이 참이 될 때까지 (최대 ms) */
async function until(check: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timeout")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms))

describe("client.subscribe (memoryState + subscribe 자원)", () => {
  let server: McpHttpServer
  before(async () => {
    server = await startMcpHttpServer({ registry, auth, state: memoryState(), server: { port: 0 } })
  })
  after(() => server.close())

  test("resources = 허용 URI 만 (subscribe 아님 · 없는 자원 · 중복 제외) → call 의 ctx.resourceUpdated = onUpdate, ack 밖 URI 는 전달 없음", async () => {
    const client = createClient({ url: server.url, token: "reader" })
    const updates: ResourceUpdate[] = []
    const sub = await client.subscribe(REQUESTED, { onUpdate: (u) => updates.push(u) })
    assert.deepEqual(sub.resources, ["docs://readme", "users://usr_1/profile"])
    await client.call("touch", { uri: "users://usr_1/profile" })
    await client.call("touch", { uri: "app://static" })
    await client.call("touch", { uri: "users://usr_2/profile" })
    await client.call("touch", { uri: "docs://readme" })
    await until(() => updates.length === 2)
    await settle()
    assert.deepEqual(updates, [{ uri: "users://usr_1/profile" }, { uri: "docs://readme" }])
    sub.close()
    assert.deepEqual(await sub.closed, { reason: "client" })
  })

  test("scopes 없는 URI 제외 (주체 = token)", async () => {
    const client = createClient({ url: server.url, token: () => "plain" })
    const sub = await client.subscribe(REQUESTED)
    assert.deepEqual(sub.resources, ["docs://readme"])
    sub.close()
    assert.deepEqual(await sub.closed, { reason: "client" })
  })

  test("close 뒤 onUpdate 없음 · close 여러 번 = 1회", async () => {
    const client = createClient({ url: server.url, token: "plain" })
    const updates: string[] = []
    const sub = await client.subscribe(["docs://readme"], { onUpdate: ({ uri }) => updates.push(uri) })
    sub.close()
    sub.close()
    await client.call("touch", { uri: "docs://readme" })
    await settle()
    assert.deepEqual(updates, [])
    assert.deepEqual(await sub.closed, { reason: "client" })
  })

  test("onUpdate 예외 = 스트림 유지 (다음 알림도 받는다)", async () => {
    const client = createClient({ url: server.url, token: "plain" })
    const updates: string[] = []
    const sub = await client.subscribe(["docs://readme"], {
      onUpdate: ({ uri }) => {
        updates.push(uri)
        throw new Error("render failed")
      },
    })
    await client.call("touch", { uri: "docs://readme" })
    await client.call("touch", { uri: "docs://readme" })
    await until(() => updates.length === 2)
    sub.close()
    assert.deepEqual(await sub.closed, { reason: "client" })
  })

  test("signal abort (ack 뒤) = closed client · onUpdate 없음", async () => {
    const client = createClient({ url: server.url, token: "plain" })
    const controller = new AbortController()
    const updates: string[] = []
    const sub = await client.subscribe(["docs://readme"], { signal: controller.signal, onUpdate: ({ uri }) => updates.push(uri) })
    controller.abort()
    assert.deepEqual(await sub.closed, { reason: "client" })
    await client.call("touch", { uri: "docs://readme" })
    await settle()
    assert.deepEqual(updates, [])
  })

  test("이미 abort 된 signal = 요청 없이 signal.reason 으로 reject", async () => {
    let requests = 0
    const client = createClient({
      url: server.url,
      token: "plain",
      fetch: (input, init) => {
        requests++
        return fetch(input, init)
      },
    })
    const controller = new AbortController()
    const reason = new Error("stop")
    controller.abort(reason)
    await assert.rejects(client.subscribe(["docs://readme"], { signal: controller.signal }), (error) => error === reason)
    assert.equal(requests, 0)
  })

  test("401 = CallError UNAUTHENTICATED (reason missing_token · invalid_token)", async () => {
    await assert.rejects(createClient({ url: server.url }).subscribe(["docs://readme"]), (error) => {
      assert.ok(isCallError(error, "UNAUTHENTICATED"))
      assert.equal(error.details.reason, "missing_token")
      assert.equal(error.status, 401)
      return true
    })
    await assert.rejects(createClient({ url: server.url, token: "nope" }).subscribe(["docs://readme"]), (error) => {
      assert.ok(isCallError(error, "UNAUTHENTICATED"))
      assert.equal(error.details.reason, "invalid_token")
      return true
    })
  })

  test("listen 요청 = token · headers · clientInfo 를 싣는다", async () => {
    const seen: Headers[] = []
    const bodies: any[] = []
    const client = createClient({
      url: server.url,
      token: async () => "plain",
      headers: () => ({ "X-Tenant": "t1" }),
      clientInfo: { name: "studio-web", version: "1.0.0" },
      fetch: (input, init) => {
        seen.push(new Headers(init?.headers))
        bodies.push(JSON.parse(init?.body as string))
        return fetch(input, init)
      },
    })
    const sub = await client.subscribe(["docs://readme"])
    assert.equal(seen.length, 1)
    assert.equal(seen[0]!.get("authorization"), "Bearer plain")
    assert.equal(seen[0]!.get("x-tenant"), "t1")
    assert.equal(seen[0]!.get("mcp-method"), "subscriptions/listen")
    assert.equal(bodies[0].method, "subscriptions/listen")
    assert.deepEqual(bodies[0].params.notifications, { resourceSubscriptions: ["docs://readme"] })
    assert.deepEqual(bodies[0].params._meta["io.modelcontextprotocol/clientInfo"], { name: "studio-web", version: "1.0.0" })
    sub.close()
    await sub.closed
  })
})

describe("client.subscribe (서버 종료 · 구독 불가 서버 · 연결 오류)", () => {
  test("서버 close = closed server (완료 result), 이후 onUpdate 없음", async () => {
    const server = await startMcpHttpServer({ registry, auth, state: memoryState(), server: { port: 0 } })
    const client = createClient({ url: server.url, token: "plain" })
    const sub = await client.subscribe(["docs://readme"])
    assert.deepEqual(sub.resources, ["docs://readme"])
    await server.close()
    assert.deepEqual(await sub.closed, { reason: "server" })
  })

  test("state 없는 서버 = resources [] · closed server", async () => {
    const server = await startMcpHttpServer({ registry, auth, server: { port: 0 } })
    try {
      const sub = await createClient({ url: server.url, token: "plain" }).subscribe(["docs://readme"])
      assert.deepEqual(sub.resources, [])
      assert.deepEqual(await sub.closed, { reason: "server" })
    } finally {
      await server.close()
    }
  })

  test("연결 실패 = CallError REMOTE_ERROR", async () => {
    const client = createClient({ url: "http://127.0.0.1:1/mcp", token: "plain" })
    await assert.rejects(client.subscribe(["docs://readme"]), (error) => {
      assert.ok(isCallError(error, "REMOTE_ERROR"))
      assert.deepEqual(error.details.transport, { kind: "connect" })
      assert.equal(error.status, undefined)
      return true
    })
  })

  test("ack 전 비 JSON-RPC HTTP 응답 (502) = REMOTE_ERROR transport http · status 502", async () => {
    const client = createClient({ url: "http://mext.test/mcp", fetch: async () => new Response("<html>Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } }) })
    await assert.rejects(client.subscribe(["docs://readme"]), (error) => {
      assert.ok(isCallError(error, "REMOTE_ERROR"))
      assert.deepEqual(error.details.transport, { kind: "http", status: 502 })
      assert.equal(error.status, 502)
      return true
    })
  })

  test("ack 전 스트림 종료 = REMOTE_ERROR transport stream", async () => {
    const client = createClient({ url: "http://mext.test/mcp", fetch: async () => new Response("", { headers: { "content-type": "text/event-stream" } }) })
    await assert.rejects(client.subscribe(["docs://readme"]), (error) => {
      assert.ok(isCallError(error, "REMOTE_ERROR"))
      assert.deepEqual(error.details.transport, { kind: "stream", status: 200 })
      return true
    })
  })

  test("ack 뒤 스트림 오류 = closed error (CallError REMOTE_ERROR, reject 없음)", async () => {
    const encoder = new TextEncoder()
    let fail!: (error: Error) => void
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: { notifications: { resourceSubscriptions: ["docs://readme"] } } })}\n\n`))
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri: "docs://readme" } })}\n\n`))
        fail = (error) => controller.error(error)
      },
    })
    const client = createClient({
      url: "http://mext.test/mcp",
      fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    })
    const updates: string[] = []
    const sub = await client.subscribe(["docs://readme"], { onUpdate: ({ uri }) => updates.push(uri) })
    assert.deepEqual(sub.resources, ["docs://readme"])
    await until(() => updates.length === 1)
    fail(new Error("socket hang up"))
    const end = await sub.closed
    assert.equal(end.reason, "error")
    assert.ok(end.reason === "error" && end.error instanceof CallError && end.error.code === "REMOTE_ERROR")
    assert.deepEqual(end.error.details.transport, { kind: "stream", status: 200 })
    assert.equal(end.error.status, 200)
  })

  test("ack 전 JSON-RPC 오류 = CallError REMOTE_ERROR (rpc)", async () => {
    const client = createClient({
      url: "http://mext.test/mcp",
      fetch: async (_input, init) => {
        const { id } = JSON.parse(init?.body as string) as { id: number }
        return Response.json({ jsonrpc: "2.0", id, error: { code: -32_601, message: "Method not found" } })
      },
    })
    await assert.rejects(client.subscribe(["docs://readme"]), (error) => {
      assert.ok(isCallError(error, "REMOTE_ERROR"))
      assert.deepEqual((error.details.rpc as { code: number }).code, -32_601)
      return true
    })
  })
})

describe("client.subscribe lastActivityAt · idleTimeoutMs (가짜 타이머)", () => {
  const encoder = new TextEncoder()
  const ACK = `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: { notifications: { resourceSubscriptions: ["docs://readme"] } } })}\n\n`
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

  /** 시험이 직접 보내는 SSE 응답 */
  function stream(opts: { ack?: boolean } = {}) {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
        if (opts.ack !== false) c.enqueue(encoder.encode(ACK))
      },
    })
    const fetch = (async () => new Response(body, { headers: { "content-type": "text/event-stream" } })) as typeof globalThis.fetch
    return { fetch, send: (text: string) => controller.enqueue(encoder.encode(text)) }
  }

  test("keepalive 주석만 오는 동안에도 lastActivityAt 갱신", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 })
    const s = stream()
    const sub = await createClient({ url: "http://mext.test/mcp", fetch: s.fetch }).subscribe(["docs://readme"])
    assert.equal(sub.lastActivityAt, 1_000)
    t.mock.timers.tick(15_000)
    s.send(": keepalive\n\n")
    await flush()
    assert.equal(sub.lastActivityAt, 16_000)
    t.mock.timers.tick(15_000)
    s.send(": keepalive\n\n")
    await flush()
    assert.equal(sub.lastActivityAt, 31_000)
    sub.close()
    assert.deepEqual(await sub.closed, { reason: "client" })
  })

  test("idleTimeoutMs 미지정 = 아무것도 오지 않아도 끝나지 않는다", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })
    const s = stream()
    const sub = await createClient({ url: "http://mext.test/mcp", fetch: s.fetch }).subscribe(["docs://readme"])
    let ended = false
    void sub.closed.then(() => (ended = true))
    t.mock.timers.tick(3_600_000)
    await flush()
    assert.equal(ended, false)
    sub.close()
  })

  test("idleTimeoutMs 초과 (ack 뒤 무수신) = closed error REMOTE_ERROR transport stream", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })
    const s = stream()
    const sub = await createClient({ url: "http://mext.test/mcp", fetch: s.fetch }).subscribe(["docs://readme"], { idleTimeoutMs: 40_000 })
    t.mock.timers.tick(39_000)
    s.send(": keepalive\n\n") // 활동 → 제한 시간 다시 시작
    await flush()
    t.mock.timers.tick(39_000)
    await flush()
    assert.equal(sub.lastActivityAt, 39_000)
    t.mock.timers.tick(1_000)
    const end = await sub.closed
    assert.ok(end.reason === "error")
    assert.ok(end.error instanceof CallError && end.error.code === "REMOTE_ERROR")
    assert.deepEqual(end.error.details.transport, { kind: "stream", status: 200 })
    assert.equal(end.error.status, 200)
  })

  test("idleTimeoutMs 안에 주석이 계속 오면 끝나지 않는다", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })
    const s = stream()
    const sub = await createClient({ url: "http://mext.test/mcp", fetch: s.fetch }).subscribe(["docs://readme"], { idleTimeoutMs: 20_000 })
    let ended = false
    void sub.closed.then(() => (ended = true))
    for (let i = 0; i < 5; i++) {
      t.mock.timers.tick(15_000)
      s.send(": keepalive\n\n")
      await flush()
    }
    assert.equal(ended, false)
    sub.close()
  })

  test("ack 전 idle 초과 = subscribe reject (REMOTE_ERROR transport stream)", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })
    const s = stream({ ack: false })
    const pending = createClient({ url: "http://mext.test/mcp", fetch: s.fetch }).subscribe(["docs://readme"], { idleTimeoutMs: 5_000 })
    const result = pending.then(() => assert.fail("resolved"), (e: unknown) => e)
    await flush()
    t.mock.timers.tick(5_000)
    const error = await result
    assert.ok(isCallError(error, "REMOTE_ERROR"))
    assert.deepEqual(error.details.transport, { kind: "stream", status: 200 })
  })

  test("idleTimeoutMs 구독을 close() 하면 타이머 해제 = 제한 시간을 넘겨도 closed client", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })
    const s = stream()
    const sub = await createClient({ url: "http://mext.test/mcp", fetch: s.fetch }).subscribe(["docs://readme"], { idleTimeoutMs: 5_000 })
    sub.close()
    t.mock.timers.tick(60_000)
    await flush()
    assert.deepEqual(await sub.closed, { reason: "client" })
  })

  test("ack 전 idle 대기 중 signal abort = signal.reason 으로 reject (REMOTE_ERROR 아님)", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })
    const s = stream({ ack: false })
    const controller = new AbortController()
    const reason = new Error("stop")
    const result = createClient({ url: "http://mext.test/mcp", fetch: s.fetch })
      .subscribe(["docs://readme"], { idleTimeoutMs: 5_000, signal: controller.signal })
      .then(() => assert.fail("resolved"), (e: unknown) => e)
    await flush()
    controller.abort(reason)
    assert.equal(await result, reason)
    t.mock.timers.tick(60_000)
  })

  test("idleTimeoutMs 가 양수 · 2^31-1 이하가 아니면 TypeError", async () => {
    const client = createClient({ url: "http://mext.test/mcp", fetch: stream().fetch })
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31]) {
      await assert.rejects(client.subscribe(["docs://readme"], { idleTimeoutMs: bad }), TypeError)
    }
  })
})
