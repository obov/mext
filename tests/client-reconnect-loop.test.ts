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
