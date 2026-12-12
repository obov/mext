import { afterEach, beforeEach, describe, mock, test } from "node:test"
import assert from "node:assert/strict"
import { CallError } from "@obov/mext/client"
import type { ReconnectOptions, ReconnectStatus, SubscriptionEnd } from "@obov/mext/client"
import { resolveReconnect, runReconnect, type ReconnectStream } from "../packages/mext/src/client/reconnect.ts"

// 구독 재연결 루프 (specs/client.md §2.4 reconnect) — 가짜 타이머 · 가짜 스트림

interface Fake extends ReconnectStream {
  end(end: SubscriptionEnd): void
  closeCount: number
}
function fake(resources: string[] = ["docs://readme"]): Fake {
  let finish!: (end: SubscriptionEnd) => void
  const done = new Promise<SubscriptionEnd>((resolve) => (finish = resolve))
  const s: Fake = {
    resources,
    lastActivityAt: 0,
    done,
    closeCount: 0,
    close() {
      s.closeCount++
      finish({ reason: "client" })
    },
    end: (end) => finish(end),
  }
  return s
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
const transportError = (kind: "connect" | "stream" | "http" = "connect", status?: number) =>
  new CallError({ code: "REMOTE_ERROR", message: "x", transport: { kind, ...(status === undefined ? {} : { status }) } }, "")

/** open 시도 결과를 순서대로: 스트림 = 성공, Error · CallError = 실패 */
function harness(reconnect: ReconnectOptions | true, script: Array<Fake | CallError>, first: Fake = fake()) {
  const statuses: ReconnectStatus[] = []
  const resub: Array<{ resources: string[]; attempt: number }> = []
  const opens: Array<{ target: unknown }> = []
  const rc = resolveReconnect({
    jitter: false,
    ...(reconnect === true ? {} : reconnect),
    onStatus: (s: ReconnectStatus) => statuses.push(s),
    onResubscribe: (i: { resources: string[]; attempt: number }) => resub.push(i),
  } satisfies ReconnectOptions)!
  const session = runReconnect(first, {
    rc,
    random: () => 0,
    open: async (target) => {
      opens.push({ target })
      const next = script.shift()
      if (next === undefined) throw transportError()
      if (next instanceof CallError) throw next
      return next
    },
    toCallError: (e) => (e instanceof CallError ? e : new CallError({ code: "REMOTE_ERROR", message: String(e) }, "")),
    targetError: (cause) => new CallError({ code: "REMOTE_ERROR", message: "target", reconnect: { phase: "target" } }, "", { cause }),
  })
  return { session, first, statuses, resub, opens }
}
const delays = (statuses: ReconnectStatus[]) => statuses.flatMap((s) => (s.state === "reconnecting" ? [s.delayMs] : []))
const attempts = (statuses: ReconnectStatus[]) => statuses.flatMap((s) => (s.state === "reconnecting" ? [s.attempt] : []))

describe("재연결 루프", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }))
  afterEach(() => mock.timers.reset())

  test("백오프 = 500 × 2^(n-1), 상한 maxDelayMs (jitter 끔). 시도마다 대기 시작에 reconnecting", async () => {
    const h = harness({ maxDelayMs: 4_000 }, [transportError(), transportError(), transportError(), transportError(), transportError()])
    h.first.end({ reason: "server" })
    for (let i = 0; i < 6; i++) {
      await flush()
      mock.timers.tick(4_000)
    }
    await flush()
    assert.deepEqual(delays(h.statuses).slice(0, 6), [500, 1000, 2000, 4000, 4000, 4000])
    assert.deepEqual(attempts(h.statuses).slice(0, 6), [1, 2, 3, 4, 5, 6])
    h.session.close()
  })

  test("equal jitter = 기본값의 50~100% (random 0 → 50%, 1 → 100%)", async () => {
    const lo = harness({ jitter: true }, [])
    lo.first.end({ reason: "server" })
    await flush()
    assert.deepEqual(delays(lo.statuses), [250]) // random () => 0
    lo.session.close()
    const rc = resolveReconnect({ jitter: true })!
    const { backoffDelay } = await import("../packages/mext/src/client/reconnect.ts")
    assert.equal(backoffDelay(rc, 1, () => 1), 500)
    assert.equal(backoffDelay(rc, 3, () => 0.5), 1500) // 2000 × 0.75
    assert.equal(backoffDelay(rc, 20, () => 1), 30_000)
  })

  test("ack 성공 시 attempt 초기화 → 다음 끊김은 다시 attempt 1 · 500ms", async () => {
    const second = fake()
    const h = harness(true, [transportError(), second, transportError()])
    h.first.end({ reason: "server" })
    await flush()
    mock.timers.tick(500) // attempt 1 실패
    await flush()
    mock.timers.tick(1_000) // attempt 2 성공
    await flush()
    assert.deepEqual(h.resub, [{ resources: ["docs://readme"], attempt: 2 }])
    second.end({ reason: "server" })
    await flush()
    assert.deepEqual(attempts(h.statuses), [1, 2, 1])
    assert.deepEqual(delays(h.statuses), [500, 1000, 500])
    h.session.close()
  })

  test("maxAttempts = 시도 n 직전 n > maxAttempts 면 종료 (reconnecting 안 냄), closed = 마지막 끊김", async () => {
    const h = harness({ maxAttempts: 2 }, [transportError("connect"), transportError("stream")])
    h.first.end({ reason: "server" })
    await flush()
    mock.timers.tick(500)
    await flush()
    mock.timers.tick(1_000)
    await flush()
    const end = await h.session.closed
    assert.equal(h.opens.length, 2)
    assert.deepEqual(attempts(h.statuses), [1, 2]) // 3 은 내지 않는다
    assert.equal(end.reason, "error")
    assert.equal((end as { error: CallError }).error.details.transport && ((end as { error: CallError }).error.details.transport as { kind: string }).kind, "stream")
  })

  test("maxAttempts 0 = 재시도 안 함: 첫 끊김의 reason 으로 즉시 closed, reconnecting 없음", async () => {
    const h = harness({ maxAttempts: 0 }, [])
    h.first.end({ reason: "server" })
    assert.deepEqual(await h.session.closed, { reason: "server" })
    assert.equal(h.statuses.length, 0)
    assert.equal(h.opens.length, 0)
  })

  test("빈 ack (첫 ack) = 재시도 없이 closed server", async () => {
    const h = harness(true, [], fake([]))
    h.first.end({ reason: "server" })
    assert.deepEqual(await h.session.closed, { reason: "server" })
    assert.equal(h.opens.length, 0)
    assert.equal(h.statuses.length, 0)
  })

  test("재구독 ack 가 [] 이면 거기서 재시도 없이 closed server (connected · onResubscribe 는 불린다)", async () => {
    const empty = fake([])
    const h = harness(true, [empty])
    h.first.end({ reason: "server" })
    await flush()
    mock.timers.tick(500)
    await flush()
    assert.deepEqual(h.resub, [{ resources: [], attempt: 1 }])
    empty.end({ reason: "server" })
    assert.deepEqual(await h.session.closed, { reason: "server" })
    assert.equal(h.opens.length, 1)
  })

  test("sub.resources 는 최신 ack", async () => {
    const second = fake(["docs://readme", "users://usr_1/profile"])
    const h = harness(true, [second])
    assert.deepEqual(h.session.resources, ["docs://readme"])
    h.first.end({ reason: "server" })
    await flush()
    mock.timers.tick(500)
    await flush()
    assert.deepEqual(h.session.resources, ["docs://readme", "users://usr_1/profile"])
    h.session.close()
  })
})

/** open · target 을 테스트가 직접 풀어 주는 경합용 */
function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)))
  return { promise, resolve, reject }
}

describe("closed 의미 · 취소 (경합)", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }))
  afterEach(() => mock.timers.reset())

  function raced(opts: { target?: () => Promise<{}> } = {}) {
    const open = deferred<ReconnectStream>()
    const signals: AbortSignal[] = []
    const calls: string[] = []
    const first = fake()
    const rc = resolveReconnect({
      jitter: false,
      ...(opts.target ? { target: opts.target } : {}),
      onStatus: (s: ReconnectStatus) => calls.push(`status:${s.state}`),
      onResubscribe: () => calls.push("resubscribe"),
    })!
    const session = runReconnect(first, {
      rc,
      open: (_t, signal) => {
        signals.push(signal)
        calls.push("open")
        return open.promise
      },
      toCallError: (e) => new CallError({ code: "REMOTE_ERROR", message: String(e) }, ""),
      targetError: (cause) => new CallError({ code: "REMOTE_ERROR", message: "target", reconnect: { phase: "target" } }, "", { cause }),
    })
    return { session, first, open, signals, calls }
  }

  test("백오프 대기 중 close = 즉시 closed client, 타이머 해제 (시간이 지나도 open 없음)", async () => {
    const r = raced()
    r.first.end({ reason: "server" })
    await flush()
    assert.deepEqual(r.calls, ["status:reconnecting"])
    r.session.close()
    assert.deepEqual(await r.session.closed, { reason: "client" })
    mock.timers.tick(60_000)
    await flush()
    assert.deepEqual(r.calls, ["status:reconnecting"])
  })

  test("target 대기 중 close = 즉시 closed client, 늦게 온 target 결과는 버린다 (open 안 함)", async () => {
    const t = deferred<{}>()
    const r = raced({ target: () => t.promise })
    r.first.end({ reason: "server" })
    await flush()
    mock.timers.tick(500)
    await flush()
    r.session.close()
    assert.deepEqual(await r.session.closed, { reason: "client" })
    t.resolve({ url: "http://late/mcp" })
    await flush()
    assert.ok(!r.calls.includes("open"))
  })

  test("target 대기 중 close 뒤 target 이 던져도 closed 는 client (target 오류로 덮지 않는다)", async () => {
    const t = deferred<{}>()
    const r = raced({ target: () => t.promise })
    r.first.end({ reason: "server" })
    await flush()
    mock.timers.tick(500)
    await flush()
    r.session.close()
    t.reject(new Error("late"))
    await flush()
    assert.deepEqual(await r.session.closed, { reason: "client" })
  })

  test("재구독 요청 중 close = 즉시 closed client, 진행 요청 abort, 늦은 ack 의 스트림은 닫는다 · 콜백 없음", async () => {
    const r = raced()
    r.first.end({ reason: "server" })
    await flush()
    mock.timers.tick(500)
    await flush()
    assert.equal(r.signals.length, 1)
    r.session.close()
    assert.equal(r.signals[0]?.aborted, true)
    assert.deepEqual(await r.session.closed, { reason: "client" })
    const late = fake()
    r.open.resolve(late)
    await flush()
    assert.equal(late.closeCount, 1)
    assert.deepEqual(r.calls, ["status:reconnecting", "open"]) // connected · resubscribe 없음
  })

  test("재구독 요청 중 close 뒤 요청이 실패해도 closed 는 client, 재시도 없음", async () => {
    const r = raced()
    r.first.end({ reason: "server" })
    await flush()
    mock.timers.tick(500)
    await flush()
    r.session.close()
    r.open.reject(new Error("aborted"))
    await flush()
    mock.timers.tick(60_000)
    await flush()
    assert.deepEqual(await r.session.closed, { reason: "client" })
    assert.deepEqual(r.calls, ["status:reconnecting", "open"])
  })

  test("연결 중 (정상 스트림) close = 스트림을 닫고 closed client. 이후 콜백 없음", async () => {
    const r = raced()
    r.session.close()
    assert.equal(r.first.closeCount, 1)
    assert.deepEqual(await r.session.closed, { reason: "client" })
    r.first.end({ reason: "server" })
    await flush()
    assert.deepEqual(r.calls, [])
  })

  test("close 는 멱등 · 최종 종료 뒤 close 는 closed 를 바꾸지 않는다 (reason 유지)", async () => {
    const h = harness({ maxAttempts: 0 }, [])
    h.first.end({ reason: "server" })
    assert.deepEqual(await h.session.closed, { reason: "server" })
    h.session.close()
    h.session.close()
    assert.deepEqual(await h.session.closed, { reason: "server" })
  })

  test("closed reason 3가지 유지: server · error (재시도 대상 아님) · client", async () => {
    const authFail = new CallError({ code: "UNAUTHENTICATED", message: "no" }, "", { status: 401 })
    const e = harness(true, [])
    e.first.end({ reason: "error", error: authFail })
    assert.deepEqual(await e.session.closed, { reason: "error", error: authFail })
    assert.equal(e.opens.length, 0)
    const c = harness(true, [])
    c.session.close()
    assert.deepEqual(await c.session.closed, { reason: "client" })
    const s = harness({ maxAttempts: 0 }, [])
    s.first.end({ reason: "server" })
    assert.deepEqual(await s.session.closed, { reason: "server" })
  })
})
