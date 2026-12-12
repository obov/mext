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

describe("재시도 판정", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }))
  afterEach(() => mock.timers.reset())

  /** 끊김 error 한 번 뒤 재시도(open) 가 일어나는지 */
  async function retried(error: CallError, reconnect: ReconnectOptions | true = true): Promise<boolean> {
    const h = harness(reconnect === true ? { maxAttempts: 1 } : { maxAttempts: 1, ...reconnect }, [fake()])
    h.first.end({ reason: "error", error })
    await flush()
    mock.timers.tick(500)
    await flush()
    h.session.close()
    return h.opens.length === 1
  }

  test("기본: connect · stream · http 408 · 429 · 5xx 는 재시도", async () => {
    for (const e of [transportError("connect"), transportError("stream", 200), transportError("http", 408), transportError("http", 429), transportError("http", 500), transportError("http", 503)]) {
      assert.equal(await retried(e), true, JSON.stringify(e.details))
    }
  })

  test("기본: 401 · http 4xx · rpc 오류 · transport 없는 REMOTE_ERROR · 그 밖의 code 는 재시도 안 함 → closed 가 그 오류", async () => {
    const cases = [
      new CallError({ code: "UNAUTHENTICATED", message: "no" }, "", { status: 401 }),
      transportError("http", 400),
      transportError("http", 404),
      new CallError({ code: "REMOTE_ERROR", message: "rpc", rpc: { code: -32601, status: 200 } }, ""),
      new CallError({ code: "REMOTE_ERROR", message: "task", task: { taskId: "t" } }, ""),
      new CallError({ code: "REMOTE_ERROR", message: "plain" }, ""),
      new CallError({ code: "PERMISSION_DENIED", message: "x" }, ""),
    ]
    for (const e of cases) {
      assert.equal(await retried(e), false, JSON.stringify(e.body))
      const h = harness(true, [])
      h.first.end({ reason: "error", error: e })
      assert.deepEqual(await h.session.closed, { reason: "error", error: e })
    }
  })

  test("재구독 시도의 ack 전 실패에도 같은 판정: 401 = 그 시도에서 종료 (closed error), connect = 다음 시도", async () => {
    const auth = new CallError({ code: "UNAUTHENTICATED", message: "no" }, "", { status: 401 })
    const h = harness(true, [transportError("connect"), auth, fake()])
    h.first.end({ reason: "server" })
    await flush()
    mock.timers.tick(500)
    await flush()
    mock.timers.tick(1_000)
    await flush()
    assert.deepEqual(await h.session.closed, { reason: "error", error: auth })
    assert.equal(h.opens.length, 2)
  })

  test("shouldRetry 는 기본 판정을 대체: 401 도 true 면 재시도, 기본 재시도 대상도 false 면 종료", async () => {
    const auth = new CallError({ code: "UNAUTHENTICATED", message: "no" }, "", { status: 401 })
    assert.equal(await retried(auth, { shouldRetry: () => true }), true)
    assert.equal(await retried(transportError("connect"), { shouldRetry: () => false }), false)
  })

  test("shouldRetry 는 error 끊김의 CallError 를 받는다. server 종료는 항상 재시도 (호출 안 함)", async () => {
    const seen: CallError[] = []
    const e = transportError("stream", 200)
    await retried(e, { shouldRetry: (x) => (seen.push(x), true) })
    assert.deepEqual(seen, [e])
    const h = harness({ maxAttempts: 1, shouldRetry: () => assert.fail("server 종료는 판정 안 함") }, [fake()])
    h.first.end({ reason: "server" })
    await flush()
    mock.timers.tick(500)
    await flush()
    assert.equal(h.opens.length, 1)
    h.session.close()
  })

  test("shouldRetry 예외 = false 취급 (재시도 안 함, closed = 그 끊김)", async () => {
    const e = transportError("connect")
    const h = harness({ shouldRetry: () => { throw new Error("boom") } }, [fake()])
    h.first.end({ reason: "error", error: e })
    assert.deepEqual(await h.session.closed, { reason: "error", error: e })
    assert.equal(h.opens.length, 0)
  })
})

describe("훅 순서 · 격리 · target", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }))
  afterEach(() => mock.timers.reset())

  test("순서 (실제 호출열)", async () => {
    const log: string[] = []
    const first = fake()
    const second = fake(["docs://readme", "users://usr_1/profile"])
    let session!: ReturnType<typeof runReconnect>
    const rc = resolveReconnect({
      jitter: false,
      target: ({ attempt }: { attempt: number }) => (log.push(`target:${attempt}`), {}),
      onStatus: (s: ReconnectStatus) => log.push(`${s.state}:${session.resources.length}`),
      onResubscribe: (i: { resources: string[]; attempt: number }) => log.push(`resubscribe:${i.attempt}:${i.resources.length}`),
    })!
    session = runReconnect(first, {
      rc,
      open: async () => (log.push("open"), second),
      toCallError: (e) => new CallError({ code: "REMOTE_ERROR", message: String(e) }, ""),
      targetError: () => new CallError({ code: "REMOTE_ERROR", message: "t" }, ""),
    })
    first.end({ reason: "server" })
    await flush()
    log.push("-- wait")
    mock.timers.tick(500)
    await flush()
    // connected 시점에 sub.resources 는 이미 최신 ack (2건)
    assert.deepEqual(log, ["reconnecting:1", "-- wait", "target:1", "open", "connected:2", "resubscribe:1:2"])
    session.close()
  })

  test("onStatus · onResubscribe 예외는 격리: 재연결은 계속, closed 는 영향 없음", async () => {
    const second = fake()
    const h = harness(
      {
        onStatus: () => {
          throw new Error("status boom")
        },
        onResubscribe: () => {
          throw new Error("resub boom")
        },
      },
      [second],
    )
    h.first.end({ reason: "server" })
    await flush()
    mock.timers.tick(500)
    await flush()
    assert.equal(h.opens.length, 1)
    second.end({ reason: "server" })
    await flush()
    assert.equal(h.opens.length, 1) // 두 번째 끊김 뒤 재시도 대기 중 (open 은 타이머 뒤)
    mock.timers.tick(500)
    await flush()
    assert.equal(h.opens.length, 2)
    h.session.close()
  })

  test("target = 시도 직전마다 불리고 결과가 open 에 전달. 첫 subscribe 에는 부르지 않는다 · attempt = 곧 할 시도 번호", async () => {
    const seen: number[] = []
    const h = harness(
      { target: ({ attempt }) => (seen.push(attempt), { url: `http://s${attempt}/mcp`, headers: { "x-try": String(attempt) } }) },
      [transportError(), transportError(), fake()],
    )
    assert.deepEqual(seen, [])
    h.first.end({ reason: "server" })
    await flush()
    mock.timers.tick(500)
    await flush()
    mock.timers.tick(1_000)
    await flush()
    mock.timers.tick(2_000)
    await flush()
    assert.deepEqual(seen, [1, 2, 3])
    assert.deepEqual(h.opens.map((o) => o.target), [
      { url: "http://s1/mcp", headers: { "x-try": "1" } },
      { url: "http://s2/mcp", headers: { "x-try": "2" } },
      { url: "http://s3/mcp", headers: { "x-try": "3" } },
    ])
    h.session.close()
  })

  test("target 예외 = 재시도 중단, closed error REMOTE_ERROR details.reconnect.phase target (cause = 던진 값). shouldRetry 에 넘기지 않는다", async () => {
    const boom = new Error("no address")
    let judged = 0
    const h = harness({ target: () => Promise.reject(boom), shouldRetry: () => (judged++, true) }, [])
    h.first.end({ reason: "server" })
    await flush()
    mock.timers.tick(500)
    const end = await h.session.closed
    assert.equal(end.reason, "error")
    const error = (end as { error: CallError }).error
    assert.equal(error.code, "REMOTE_ERROR")
    assert.deepEqual(error.details.reconnect, { phase: "target" })
    assert.equal(error.cause, boom)
    assert.equal(error.details.transport, undefined)
    assert.equal(judged, 0)
    assert.equal(h.opens.length, 0)
  })
})
