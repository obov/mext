import { describe, test } from "node:test"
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
} from "@obov/mext"
import { createClient, isCallError, type ReconnectStatus, type ResourceUpdate } from "@obov/mext/client"

// 구독 선택적 재연결 (specs/client.md §2.4 reconnect) — 옵션 검증 (요청 전 TypeError)

describe("subscribe reconnect 옵션 검증", () => {
  // 닿지 않는 주소: 검증이 요청 전이면 연결 오류가 아니라 TypeError
  let requested = 0
  const client = createClient({
    url: "http://127.0.0.1:1/mcp",
    fetch: (async () => {
      requested++
      throw new Error("must not be called")
    }) as typeof fetch,
  })
  const bad: Array<[string, unknown]> = [
    ["reconnect 문자열", "yes"],
    ["reconnect 배열", []],
    ["reconnect null", null],
    ["initialDelayMs 0", { initialDelayMs: 0 }],
    ["initialDelayMs 음수", { initialDelayMs: -1 }],
    ["initialDelayMs NaN", { initialDelayMs: Number.NaN }],
    ["initialDelayMs Infinity", { initialDelayMs: Infinity }],
    ["initialDelayMs 2^31", { initialDelayMs: 2 ** 31 }],
    ["initialDelayMs 문자열", { initialDelayMs: "1" }],
    ["maxDelayMs 0", { maxDelayMs: 0 }],
    ["maxDelayMs 2^31", { maxDelayMs: 2 ** 31 }],
    ["maxDelayMs < initialDelayMs", { initialDelayMs: 1000, maxDelayMs: 999 }],
    ["maxDelayMs < 기본 initialDelayMs", { maxDelayMs: 100 }],
    ["multiplier < 1", { multiplier: 0.5 }],
    ["multiplier NaN", { multiplier: Number.NaN }],
    ["multiplier Infinity", { multiplier: Infinity }],
    ["jitter 숫자", { jitter: 1 }],
    ["maxAttempts 음수", { maxAttempts: -1 }],
    ["maxAttempts 소수", { maxAttempts: 1.5 }],
    ["maxAttempts NaN", { maxAttempts: Number.NaN }],
    ["maxAttempts 문자열", { maxAttempts: "3" }],
    ["shouldRetry 비함수", { shouldRetry: true }],
    ["target 비함수", { target: {} }],
    ["onResubscribe 비함수", { onResubscribe: "x" }],
    ["onStatus 비함수", { onStatus: 1 }],
  ]
  for (const [name, reconnect] of bad) {
    test(`무효 ${name} = TypeError, 요청 전`, async () => {
      await assert.rejects(client.subscribe(["docs://readme"], { reconnect: reconnect as never }), TypeError)
      assert.equal(requested, 0)
    })
  }

  test("유효 값은 검증을 통과해 요청까지 간다 (true · false · 경계값 · Infinity · 0)", async () => {
    const ok: unknown[] = [
      true,
      false,
      {},
      { initialDelayMs: 1, maxDelayMs: 1, multiplier: 1, jitter: false, maxAttempts: 0 },
      { initialDelayMs: 2 ** 31 - 1, maxDelayMs: 2 ** 31 - 1, maxAttempts: Infinity },
      { shouldRetry: () => true, target: () => ({}), onResubscribe() {}, onStatus() {} },
    ]
    for (const reconnect of ok) {
      const before = requested
      await assert.rejects(client.subscribe(["docs://readme"], { reconnect: reconnect as never }), (e: unknown) => !(e instanceof TypeError))
      assert.equal(requested, before + 1)
    }
  })
})

// 통합: 실제 서버 재시작 · 강제 끊김 뒤 재구독

const touch = defineCommand({
  description: "Mark a resource as updated",
  input: z.object({ uri: z.string() }),
  readOnly: true,
  async execute({ uri }, ctx) {
    await ctx.resourceUpdated(uri)
    return { ok: true }
  },
})
const resources = createResourceSet([
  { resource: defineResource({ uri: "docs://readme", description: "Readme", subscribe: true, read: () => "x" }) },
])
const registry = withResources(createRegistry({ commands: [{ id: "touch", command: touch }] }), resources)
const auth = () => ({ id: "u", kind: "token" as const, scopes: [] })

const start = (port: number): Promise<McpHttpServer> =>
  startMcpHttpServer({ registry, auth, state: memoryState(), server: { port } })

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timeout")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe("subscribe reconnect (서버 재시작)", () => {
  test("서버가 내려갔다 올라오면 자동 재구독 → 새 서버의 알림을 받는다. 중간 끊김은 closed 가 아니라 onStatus", async () => {
    let server = await start(0)
    const port = new URL(server.url).port
    const client = createClient({ url: server.url })
    const updates: ResourceUpdate[] = []
    const statuses: ReconnectStatus[] = []
    const resubs: Array<{ resources: string[]; attempt: number }> = []
    const sub = await client.subscribe(["docs://readme"], {
      onUpdate: (u) => updates.push(u),
      reconnect: { initialDelayMs: 20, maxDelayMs: 50, onStatus: (s) => statuses.push(s), onResubscribe: (i) => resubs.push(i) },
    })
    let ended = false
    void sub.closed.then(() => (ended = true))
    await server.close()
    await until(() => statuses.some((s) => s.state === "reconnecting"))
    server = await start(Number(port))
    await until(() => resubs.length === 1)
    assert.deepEqual(sub.resources, ["docs://readme"])
    assert.ok((resubs[0]?.attempt ?? 0) >= 1)
    assert.equal(statuses.at(-1)?.state, "connected")
    await client.call("touch", { uri: "docs://readme" })
    await until(() => updates.length === 1)
    assert.equal(ended, false)
    sub.close()
    assert.deepEqual(await sub.closed, { reason: "client" })
    await server.close()
  })

  test("reconnect 미지정 = 서버가 내려가면 closed server (기존 계약)", async () => {
    const server = await start(0)
    const client = createClient({ url: server.url })
    const sub = await client.subscribe(["docs://readme"])
    await server.close()
    assert.equal((await sub.closed).reason, "server")
  })

  test("재연결 대기 중 signal abort = closed client, 이후 요청 · 콜백 없음 (서버가 돌아와도 재구독 안 함)", async () => {
    let server = await start(0)
    const port = Number(new URL(server.url).port)
    let requests = 0
    const base = globalThis.fetch
    const client = createClient({ url: server.url, fetch: ((i, init) => (requests++, base(i, init))) as typeof fetch })
    const ctrl = new AbortController()
    const statuses: ReconnectStatus[] = []
    const sub = await client.subscribe(["docs://readme"], {
      signal: ctrl.signal,
      reconnect: { initialDelayMs: 100, maxDelayMs: 100, onStatus: (s) => statuses.push(s) },
    })
    await server.close()
    await until(() => statuses.some((s) => s.state === "reconnecting"))
    ctrl.abort()
    assert.deepEqual(await sub.closed, { reason: "client" })
    const seen = requests
    server = await start(port)
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(requests, seen)
    assert.equal(statuses.filter((s) => s.state === "connected").length, 0)
    await server.close()
  })

  test("첫 subscribe 의 ack 전 실패는 reconnect 여도 reject 유지 (재시도 없음): 401 = UNAUTHENTICATED, 연결 실패 = REMOTE_ERROR", async () => {
    const server = await startMcpHttpServer({
      registry,
      auth: ({ authorization }) => {
        if (authorization !== "Bearer ok") throw unauthenticated("invalid_token")
        return { id: "u", kind: "token", scopes: [] }
      },
      state: memoryState(),
      server: { port: 0 },
    })
    let requests = 0
    const base = globalThis.fetch
    const counting = ((i, init) => (requests++, base(i, init))) as typeof fetch
    const denied = createClient({ url: server.url, token: "bad", fetch: counting })
    await assert.rejects(denied.subscribe(["docs://readme"], { reconnect: true }), (e: unknown) => isCallError(e, "UNAUTHENTICATED"))
    assert.equal(requests, 1)
    const url = server.url
    await server.close()
    requests = 0
    const down = createClient({ url, token: "ok", fetch: counting })
    await assert.rejects(down.subscribe(["docs://readme"], { reconnect: true }), (e: unknown) => isCallError(e, "REMOTE_ERROR"))
    assert.equal(requests, 1)
  })

  test("target = 시도마다 url · headers 재평가: 죽은 서버 A → 시도 1 (A, 실패) → 시도 2 (B 로 이동) → B 의 알림 수신. token · headers 함수도 시도마다 다시 불린다", async () => {
    const a = await start(0)
    const b = await start(0)
    const aUrl = a.url
    const seenHeaders: Array<{ url: string; extra: string | null }> = []
    let tokenCalls = 0
    const base = globalThis.fetch
    const client = createClient({
      url: aUrl,
      token: () => `t${++tokenCalls}`,
      headers: () => ({ "x-client": "c" }),
      fetch: ((input, init) => {
        const h = new Headers(init?.headers)
        seenHeaders.push({ url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, extra: h.get("x-extra") })
        assert.equal(h.get("x-client"), "c")
        return base(input, init)
      }) as typeof fetch,
    })
    const targets: number[] = []
    const resubs: number[] = []
    const updates: ResourceUpdate[] = []
    const sub = await client.subscribe(["docs://readme"], {
      onUpdate: (u) => updates.push(u),
      reconnect: {
        initialDelayMs: 10,
        maxDelayMs: 20,
        target: ({ attempt }) => {
          targets.push(attempt)
          return attempt === 1 ? { headers: { "x-extra": "one" } } : { url: b.url, headers: { "x-extra": "two" } }
        },
        onResubscribe: ({ attempt }) => resubs.push(attempt),
      },
    })
    const before = tokenCalls
    await a.close()
    await until(() => resubs.length === 1)
    assert.deepEqual(targets, [1, 2])
    assert.deepEqual(resubs, [2])
    assert.ok(tokenCalls >= before + 2)
    const tries = seenHeaders.filter((h) => h.extra !== null)
    assert.deepEqual(tries.map((h) => [h.url, h.extra]), [[aUrl, "one"], [b.url, "two"]])
    await client.call("touch", { uri: "docs://readme" }) // client.call 은 A (기본 url) 로 간다 → 실패해도 무방
      .catch(() => {})
    const viaB = createClient({ url: b.url })
    await viaB.call("touch", { uri: "docs://readme" })
    await until(() => updates.length === 1)
    sub.close()
    await b.close()
  })

  test("idleTimeoutMs: idle 초과 = closed error 와 같은 끊김 → 기본 재시도 대상. 타이머는 스트림마다 새로 시작, 대기 중 lastActivityAt 갱신 없음", async () => {
    // keepalive 주석이 오지 않도록 idle 을 짧게 (서버 keepalive 는 15초)
    const server = await start(0)
    const client = createClient({ url: server.url })
    const statuses: ReconnectStatus[] = []
    const resubs: number[] = []
    let atReconnecting = 0
    let during = 0
    const sub = await client.subscribe(["docs://readme"], {
      idleTimeoutMs: 150,
      reconnect: {
        initialDelayMs: 300,
        maxDelayMs: 300,
        jitter: false,
        onStatus: (s) => {
          statuses.push(s)
          if (s.state === "reconnecting") {
            atReconnecting = sub.lastActivityAt
            setTimeout(() => (during = sub.lastActivityAt), 100)
          }
        },
        onResubscribe: ({ attempt }) => resubs.push(attempt),
      },
    })
    await until(() => resubs.length >= 2) // 첫 idle → 재구독 → 새 스트림도 idle → 재구독
    const first = statuses.find((s) => s.state === "reconnecting")
    assert.equal(first?.state === "reconnecting" && first.cause.reason, "error")
    const cause = first?.state === "reconnecting" && first.cause.reason === "error" ? first.cause.error : undefined
    assert.equal(cause?.code, "REMOTE_ERROR")
    assert.deepEqual((cause?.details.transport as { kind: string } | undefined)?.kind, "stream")
    assert.ok(atReconnecting > 0)
    assert.equal(during, atReconnecting)
    assert.deepEqual(resubs.slice(0, 2), [1, 1]) // ack 마다 attempt 초기화
    sub.close()
    await server.close()
  })

  test("idleTimeoutMs: 재구독 시도의 ack 전 idle 초과 = 그 시도 실패 → 다음 시도 (maxAttempts 소진 시 closed = 마지막 오류)", async () => {
    const server = await start(0)
    const base = globalThis.fetch
    let calls = 0
    const stalled = (): Response => new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "text/event-stream" } })
    const client = createClient({
      url: server.url,
      fetch: ((i, init) => (++calls === 1 ? base(i, init) : Promise.resolve(stalled()))) as typeof fetch,
    })
    const statuses: ReconnectStatus[] = []
    const sub = await client.subscribe(["docs://readme"], {
      idleTimeoutMs: 100,
      reconnect: { initialDelayMs: 10, maxDelayMs: 10, jitter: false, maxAttempts: 2, onStatus: (s) => statuses.push(s) },
    })
    await server.close() // 첫 스트림 종료 → 재구독 (모두 ack 없이 멈춤)
    const end = await sub.closed
    assert.equal(end.reason, "error")
    assert.equal(end.reason === "error" && (end.error.details.transport as { kind: string }).kind, "stream")
    assert.equal(calls, 3) // 첫 subscribe + 시도 2회
    assert.deepEqual(
      statuses.map((s) => (s.state === "reconnecting" ? s.attempt : s.state)),
      [1, 2],
    )
  })
})
