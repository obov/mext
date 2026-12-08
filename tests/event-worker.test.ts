import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { defineEvent, type Principal } from "@obov/mext"
import { memoryEventStore, type EventStore, type StoredSubscription } from "@obov/mext/testing"
import type { Callback, PostResult } from "../packages/mext/src/events/callback.ts"
import { eventHash } from "../packages/mext/src/events/hash.ts"
import { deliveryId } from "../packages/mext/src/events/store.ts"
import { createDeliveryWorker, leaseProblem, type WorkerOptions } from "../packages/mext/src/events/worker.ts"
import { sqliteEventStore } from "./support/sqlite-event-store.ts"

// 전달 worker (specs/mext.md §11.3 '전달' · 'Fan-out 대상' · '권한'). 시계 · callback = 주입. store = memory (durable = SQLite 참조 구현)

const ALICE: Principal = { id: "alice", kind: "token", scopes: [] }
const BOB: Principal = { id: "bob", kind: "token", scopes: [] }

/** 수신권 · 외부 표현 hook 동작을 시험마다 바꾼다 */
const hooks = { receive: "owner" as "owner" | "throw" | "false", external: "ok" as "ok" | "throw" | "invalid" }

const todoCreated = defineEvent({
  name: "todo.created",
  description: "d",
  payload: z.object({ id: z.string(), owner: z.string(), text: z.string() }),
  arguments: z.object({ keyword: z.string().optional() }),
  match: (args, payload) => args.keyword === undefined || payload.text.includes(args.keyword),
  canReceive: (payload, subscriber) => {
    if (hooks.receive === "throw") throw new Error("authz down")
    return hooks.receive === "owner" && payload.owner === subscriber.id
  },
  external: {
    schema: z.object({ id: z.string(), text: z.string() }),
    data: (payload) => {
      if (hooks.external === "throw") throw new Error("lookup failed")
      return hooks.external === "invalid" ? ({ id: 1 } as never) : { id: payload.id, text: payload.text }
    },
  },
})

interface Sent {
  url: string
  subscriptionId: string
  webhookId: string
  secret: Uint8Array
  body: Record<string, any>
}

/** 가짜 callback: problem = 표 (호스트 → 문제), post = 응답 상태 순서 (끝나면 204) */
function fakeCallback() {
  const sent: Sent[] = []
  const state = { statuses: [] as number[], problems: {} as Record<string, string> }
  const callback: Callback = {
    check: async (url) => (state.problems[url.hostname] ? { problem: state.problems[url.hostname]! } : { address: "93.184.216.34" }),
    post: async (target, webhookId, body): Promise<PostResult> => {
      sent.push({ url: target.url, subscriptionId: target.id, webhookId, secret: target.secret, body: JSON.parse(body) })
      const status = state.statuses.shift() ?? 204
      if (status === 0) return { ok: false, status: 0, reason: "connection_refused" }
      return status < 300 ? { ok: true, status } : { ok: false, status, reason: status >= 500 ? "http_5xx" : "http_4xx" }
    },
    verify: async () => undefined,
  }
  return { callback, sent, state }
}

function secret(): string {
  return `whsec_${randomBytes(32).toString("base64")}`
}

const T0 = 1_800_000_000_000

function setup(options: { store?: EventStore; retry?: WorkerOptions["retry"] } = {}) {
  hooks.receive = "owner"
  hooks.external = "ok"
  const clock = { now: T0 }
  const store = options.store ?? memoryEventStore()
  const { callback, sent, state } = fakeCallback()
  const errors: string[] = []
  const worker = (extra: Partial<WorkerOptions> = {}) =>
    createDeliveryWorker({
      store,
      defs: new Map([[todoCreated.name, todoCreated]]),
      callback,
      now: () => clock.now,
      random: () => 1,
      report: (message, cause) => errors.push(`${message}${cause instanceof Error ? ` (${cause.message})` : ""}`),
      ...(options.retry ? { retry: options.retry } : {}),
      ...extra,
    })
  async function subscribe(principal: Principal, extra: Partial<StoredSubscription> & { profile?: string; secret?: string } = {}) {
    const id = extra.id ?? `sub_${principal.id}_${randomUUID().slice(0, 8)}`
    const delivery = { mode: "webhook", url: `https://hooks.example.com/${id}`, secret: extra.secret ?? secret(), profile: extra.profile ?? "openai" }
    const sub: StoredSubscription = { id, owner: `token:${principal.id}`, name: "todo.created", args: extra.args ?? {}, principal, delivery, createdAt: 0, expiresAt: extra.expiresAt ?? clock.now + 900_000 }
    await store.upsertSubscription(sub, clock.now)
    return sub
  }
  async function emit(owner: string, text = "milk", id = `evt_${randomUUID()}`) {
    const payload = { id: "t1", owner, text }
    assert.equal(await store.appendEvent({ id, name: "todo.created", payload, hash: eventHash("todo.created", payload), at: clock.now }, clock.now), "appended")
    return id
  }
  const states = async (eventId: string, subscriptionId: string) => {
    // claim 할 수 없는 상태 확인용: 직접 조회 API 가 없으므로 delivery 를 lease 로 본다
    const leases = await store.claim(100, clock.now + 10 * 86_400_000, 60_000)
    return leases.find((l) => l.delivery.id === deliveryId(eventId, subscriptionId))?.delivery
  }
  return { clock, store, sent, state, errors, worker, subscribe, emit, states }
}

describe("worker: fan-out 대상", () => {
  test("이름 · match · createdAt ≤ E.at · 만료 안 됨 · canReceive 통과 구독만. envelope = external 결과, openai webhook-id = eventId", async () => {
    const { clock, sent, worker, subscribe, emit } = setup()
    const all = await subscribe(ALICE)
    const keyword = await subscribe(ALICE, { args: { keyword: "bread" } })
    await subscribe(ALICE, { expiresAt: clock.now + 1 }) // E.at 에 만료
    const bob = await subscribe(BOB)
    clock.now += 1
    const id = await emit("alice")
    clock.now += 1
    await subscribe(ALICE) // 이벤트 뒤에 생긴 구독 = 대상 아님
    await worker().tick()
    assert.deepEqual(sent.map((s) => s.subscriptionId), [all.id])
    const [s] = sent
    assert.deepEqual(s!.body, { eventId: id, name: "todo.created", timestamp: new Date(T0 + 1).toISOString(), data: { id: "t1", text: "milk" }, cursor: null })
    assert.equal(s!.webhookId, id)
    assert.ok(keyword && bob)
  })

  test("sep 프로필 webhook-id = eventId 와 다르고, 재시도에 같은 값", async () => {
    const { clock, sent, state, worker, subscribe, emit } = setup()
    await subscribe(ALICE, { profile: "sep" })
    const id = await emit("alice")
    state.statuses = [500]
    const w = worker()
    await w.tick()
    clock.now += 60_000
    await w.tick()
    assert.equal(sent.length, 2)
    assert.match(sent[0]!.webhookId, /^msg_/)
    assert.notEqual(sent[0]!.webhookId, id)
    assert.equal(sent[1]!.webhookId, sent[0]!.webhookId)
  })

  test("갱신 (refreshed) = createdAt 유지 → 이전 이벤트도 대상. 만료 뒤 재구독 (created) = 옛 세대 Delivery 는 전송 직전 검사로 cancelled(expired)", async () => {
    const { clock, store, sent, worker, subscribe, emit } = setup()
    const sub = await subscribe(ALICE, { expiresAt: T0 + 10_000 })
    const before = await emit("alice")
    // fan-out 만 하고 전송 전에 만료 → 같은 id 로 재구독 (created, createdAt 새 값)
    await store.fanout(before, [sub.id], clock.now)
    clock.now += 20_000
    await subscribe(ALICE, { id: sub.id })
    await worker().tick()
    assert.equal(sent.length, 0)
    const after = await emit("alice")
    await worker().tick()
    assert.deepEqual(sent.map((s) => s.body.eventId), [after])
  })
})

describe("worker: 권한 (fail-closed)", () => {
  test("canReceive false = cancelled(denied), POST 없음", async () => {
    const { sent, worker, subscribe, emit, states } = setup()
    const sub = await subscribe(BOB)
    // bob 은 alice 의 할 일을 볼 수 없다 → fan-out 은 되지만 수신권에서 막힌다
    const id = await emit("alice")
    await worker().tick()
    assert.equal(sent.length, 0)
    assert.equal(await states(id, sub.id), undefined)
  })

  test("canReceive throw = 재시도 (POST 없음), 한도 = failed(authz_error). 오류 기록에 payload 없음", async () => {
    const { clock, sent, errors, worker, subscribe, emit } = setup({ retry: { maxAttempts: 3 } })
    await subscribe(ALICE)
    await emit("alice", "secret-text")
    hooks.receive = "throw"
    const w = worker()
    for (let i = 0; i < 5; i++) {
      await w.tick()
      clock.now += 60_000
    }
    assert.equal(sent.length, 0)
    assert.equal(errors.filter((e) => /canReceive failed for sub_\S+ \(authz down\)/.test(e)).length, 3)
    assert.ok(errors.every((e) => !e.includes("secret-text")))
  })

  test("external.data throw = 재시도 · schema 불일치 = failed(external_invalid), POST 없음", async () => {
    const { clock, sent, worker, subscribe, emit } = setup()
    await subscribe(ALICE)
    await emit("alice")
    hooks.external = "throw"
    const w = worker()
    await w.tick()
    hooks.external = "ok"
    clock.now += 60_000
    await w.tick()
    assert.equal(sent.length, 1)
    hooks.external = "invalid"
    await emit("alice")
    await w.tick()
    clock.now += 60_000
    await w.tick()
    assert.equal(sent.length, 1)
  })
})

describe("worker: 재시도 · 종료", () => {
  test("5xx · 408 · 425 · 429 · 401 · 403 · 네트워크 = 재시도 (backoff 1s × 2^n, jitter 상한), 2xx = delivered", async () => {
    const { clock, sent, state, worker, subscribe, emit } = setup()
    await subscribe(ALICE)
    await emit("alice")
    state.statuses = [500, 408, 425, 429, 401, 403, 0]
    const w = worker()
    const delays = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000]
    for (const delay of delays) {
      const before = sent.length
      await w.tick()
      assert.equal(sent.length, before + 1)
      clock.now += delay - 1
      await w.tick()
      assert.equal(sent.length, before + 1, `not before ${delay}ms`)
      clock.now += 1
    }
    await w.tick()
    assert.equal(sent.length, 8)
    clock.now += 10 * 60_000
    await w.tick()
    assert.equal(sent.length, 8)
  })

  test("maxAttempts = failed(exhausted) · maxAgeMs (emit 기준) 도 먼저 닿으면 종료", async () => {
    const attempts = setup({ retry: { maxAttempts: 2 } })
    await attempts.subscribe(ALICE)
    await attempts.emit("alice")
    attempts.state.statuses = Array(10).fill(503)
    const w = attempts.worker()
    for (let i = 0; i < 5; i++) {
      await w.tick()
      attempts.clock.now += 10 * 60_000
    }
    assert.equal(attempts.sent.length, 2)

    const age = setup({ retry: { maxAttempts: 10, maxAgeMs: 2_500 } })
    await age.subscribe(ALICE)
    await age.emit("alice")
    age.state.statuses = Array(10).fill(503)
    const v = age.worker()
    for (let i = 0; i < 5; i++) {
      await v.tick()
      age.clock.now += 10 * 60_000
    }
    // 1차 (t0) · 2차 (t0+1s) 뒤 다음 예약 (t0+1s+2s) 이 maxAge 2.5s 를 넘는다
    assert.ok(age.sent.length <= 2, String(age.sent.length))
  })

  test("410 = 구독 삭제 + 그 구독의 대기 Delivery cancelled(gone) · 413 = failed(too_large) · 그 밖 4xx = failed(rejected)", async () => {
    const { clock, store, sent, state, worker, subscribe, emit } = setup()
    const sub = await subscribe(ALICE)
    await emit("alice")
    await emit("alice")
    state.statuses = [410]
    const w = worker()
    await w.tick()
    assert.equal(sent.length, 1)
    assert.equal(await store.getSubscription(sub.id), undefined)
    clock.now += 60_000
    await w.tick()
    assert.equal(sent.length, 1)

    for (const status of [413, 400]) {
      const s = setup()
      await s.subscribe(ALICE)
      await s.emit("alice")
      s.state.statuses = [status]
      const x = s.worker()
      await x.tick()
      s.clock.now += 60_000
      await x.tick()
      assert.equal(s.sent.length, 1, String(status))
    }
  })

  test("본문 256 KiB 초과 = failed(too_large), POST 없음", async () => {
    const { sent, worker, subscribe, emit } = setup()
    await subscribe(ALICE)
    await emit("alice", "x".repeat(300 * 1024))
    await worker().tick()
    assert.equal(sent.length, 0)
  })

  test("callback 재검사: 이름 해석 문제 = 재시도 · allowlist 밖 = failed(rejected)", async () => {
    const { clock, sent, state, errors, worker, subscribe, emit } = setup()
    await subscribe(ALICE)
    await emit("alice")
    state.problems["hooks.example.com"] = "delivery.url resolves to a non-public address"
    const w = worker()
    await w.tick()
    assert.equal(sent.length, 0)
    assert.match(errors[0]!, /non-public/)
    state.problems = {}
    clock.now += 60_000
    await w.tick()
    assert.equal(sent.length, 1)
  })
})

describe("worker: 해제 · 철회 · secret", () => {
  test("해제 뒤 시작하는 시도 = 나가지 않는다 (cancelled unsubscribed)", async () => {
    const { store, sent, worker, subscribe, emit } = setup()
    const sub = await subscribe(ALICE)
    const id = await emit("alice")
    await store.fanout(id, [sub.id], T0)
    await store.removeSubscription(sub.id)
    await worker().tick()
    assert.equal(sent.length, 0)
  })

  test("재시도 대기 중 secret 교체 = 다음 시도는 새 secret 으로 서명 (Delivery 에 secret 을 복사하지 않는다)", async () => {
    const { clock, sent, state, worker, subscribe, emit } = setup()
    const first = secret()
    const sub = await subscribe(ALICE, { secret: first })
    await emit("alice")
    state.statuses = [503]
    const w = worker()
    await w.tick()
    const rotated = secret()
    await subscribe(ALICE, { id: sub.id, secret: rotated })
    clock.now += 60_000
    await w.tick()
    assert.equal(sent.length, 2)
    const key = (s: string) => Buffer.from(s.slice(6), "base64")
    assert.deepEqual(Buffer.from(sent[0]!.secret), key(first))
    assert.deepEqual(Buffer.from(sent[1]!.secret), key(rotated))
  })

  test("canReceive 판정이 바뀌면 (권한 철회) 재시도 중인 Delivery 도 cancelled(denied)", async () => {
    const { clock, sent, state, worker, subscribe, emit } = setup()
    await subscribe(ALICE)
    await emit("alice")
    state.statuses = [503]
    const w = worker()
    await w.tick()
    hooks.receive = "false"
    clock.now += 60_000
    await w.tick()
    clock.now += 60_000
    await w.tick()
    assert.equal(sent.length, 1)
  })
})

describe("worker: lease · 동시성 · 복구", () => {
  test("lease 가 한 시도보다 짧으면 시작 오류", () => {
    assert.match(leaseProblem(10_000) ?? "", /shorter than one delivery attempt/)
    assert.equal(leaseProblem(60_000), undefined)
    assert.throws(() => setup().worker({ leaseMs: 1_000 }), /shorter/)
  })

  test("worker 둘이 같은 store 를 동시에 처리 = Delivery 마다 POST 1회", async () => {
    const { sent, worker, subscribe, emit } = setup()
    const subs = [await subscribe(ALICE), await subscribe(ALICE), await subscribe(ALICE)]
    for (let i = 0; i < 10; i++) await emit("alice")
    await Promise.all([worker().tick(), worker().tick()])
    assert.equal(sent.length, 30)
    assert.equal(new Set(sent.map((s) => `${s.subscriptionId}:${s.body.eventId}`)).size, 30)
    assert.equal(subs.length, 3)
  })

  test("2xx 뒤 settle 전 장애 = lease 만료 뒤 같은 webhook-id 로 재전송 (알려진 중복, 외부 중복은 막지 못한다)", async () => {
    const { clock, store, sent, worker, subscribe, emit } = setup()
    await subscribe(ALICE)
    const id = await emit("alice")
    // 장애 흉내: settle 이 store 에 닿지 않는다
    const crashing: EventStore = { ...store, settle: async () => Promise.reject(new Error("crashed")) }
    const a = createDeliveryWorker({ store: crashing, defs: new Map([[todoCreated.name, todoCreated]]), callback: fakeOf(sent), now: () => clock.now, report: () => {} })
    await a.tick()
    assert.equal(sent.length, 1)
    clock.now += 60_001
    await worker().tick()
    assert.equal(sent.length, 2)
    assert.equal(sent[1]!.webhookId, sent[0]!.webhookId)
    assert.equal(sent[0]!.webhookId, id)
  })

  test("늦은 worker 의 settle = false (lease 를 잃었다) → 보고만, 상태는 새 보유자의 것", async () => {
    const { clock, store, sent, errors, subscribe, emit } = setup()
    await subscribe(ALICE)
    await emit("alice")
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const slow: Callback = {
      check: async () => ({ address: "93.184.216.34" }),
      verify: async () => undefined,
      post: async (target, webhookId, body) => {
        sent.push({ url: target.url, subscriptionId: target.id, webhookId, secret: target.secret, body: JSON.parse(body) })
        await gate
        return { ok: true, status: 204 }
      },
    }
    const late = createDeliveryWorker({ store, defs: new Map([[todoCreated.name, todoCreated]]), callback: slow, now: () => clock.now, report: (m) => errors.push(m) })
    const running = late.tick()
    await new Promise((resolve) => setTimeout(resolve, 10))
    clock.now += 60_001
    const fresh = createDeliveryWorker({ store, defs: new Map([[todoCreated.name, todoCreated]]), callback: slow, now: () => clock.now, report: () => {} })
    const second = fresh.tick()
    await new Promise((resolve) => setTimeout(resolve, 10))
    release()
    await Promise.all([running, second])
    assert.equal(sent.length, 2)
    assert.ok(errors.some((e) => /lost its lease/.test(e)), JSON.stringify(errors))
  })

  test("durable (SQLite): fan-out 미완료 · pending 을 새 인스턴스 (재시작) 의 worker 가 이어서 보낸다", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mext-worker-"))
    const path = join(dir, "events.db")
    try {
      const first = sqliteEventStore(path)
      const s = setup({ store: first })
      await s.subscribe(ALICE)
      await s.emit("alice")
      await s.emit("alice")
      first.close()
      // 재시작: 같은 파일의 새 인스턴스
      const second = sqliteEventStore(path)
      const sent: Sent[] = []
      const w = createDeliveryWorker({ store: second, defs: new Map([[todoCreated.name, todoCreated]]), callback: fakeOf(sent), now: () => s.clock.now, report: () => {} })
      await w.tick()
      assert.equal(sent.length, 2)
      second.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** 항상 204 인 callback (sent 에 기록) */
function fakeOf(sent: Sent[]): Callback {
  return {
    check: async () => ({ address: "93.184.216.34" }),
    verify: async () => undefined,
    post: async (target, webhookId, body) => {
      sent.push({ url: target.url, subscriptionId: target.id, webhookId, secret: target.secret, body: JSON.parse(body) })
      return { ok: true, status: 204 }
    },
  }
}

describe("worker: 관측 (OTel span, MYA-96)", () => {
  interface Recorded {
    name: string
    attributes: Record<string, string>
    status?: number
  }

  function fakeOtel(spans: Recorded[]) {
    return {
      trace: {
        getTracer: () => ({
          startActiveSpan: (name: string, options: { attributes: Record<string, string> }, _ctx: unknown, fn: (span: unknown) => unknown) => {
            const record: Recorded = { name, attributes: { ...options.attributes } }
            spans.push(record)
            return fn({
              setAttribute: (k: string, v: string) => void (record.attributes[k] = v),
              setStatus: (s: { code: number }) => void (record.status = s.code),
              recordException: () => {},
              end: () => {},
            })
          },
        }),
      },
      context: { active: () => ({}) },
      propagation: { extract: (c: unknown) => c },
      SpanStatusCode: { ERROR: 2 },
    } as never
  }

  const deliverySpan = (spans: Recorded[], sub: string) =>
    spans.filter((s) => s.name === "mext.event.delivery" && s.attributes["mext.subscription.id"] === sub).at(-1)?.attributes ?? {}

  test("필터 불일치 = fan-out span 의 filtered 수", async () => {
    const spans: Recorded[] = []
    const { worker, subscribe, emit } = setup()
    await subscribe(ALICE)
    await subscribe(ALICE, { args: { keyword: "bread" } })
    await emit("alice")
    await worker({ otel: fakeOtel(spans) }).tick()
    const fanout = spans.find((s) => s.name === "mext.event.fanout")!.attributes
    assert.deepEqual([fanout["mext.fanout.candidates"], fanout["mext.fanout.targets"], fanout["mext.fanout.filtered"]], ["2", "1", "1"])
  })

  test("수신권 차단 · 해제 · 전송 실패 (상태 코드 · 시도 횟수) · 수신 (2xx) · 재시도 소진 = 서로 다른 판정 값. payload · secret 없음", async () => {
    const spans: Recorded[] = []
    const { clock, store, state, worker, subscribe, emit } = setup({ retry: { maxAttempts: 2 } })
    const w = worker({ otel: fakeOtel(spans) })
    const ok = await subscribe(ALICE)
    const denied = await subscribe(BOB)
    const gone = await subscribe(ALICE)
    const id = await emit("alice", "milk-secret")
    // fan-out 을 직접 해 두고 해제한다 (fan-out 뒤 해제된 구독의 판정)
    await store.fanout(id, [ok.id, denied.id, gone.id], clock.now)
    await store.removeSubscription(gone.id)
    state.statuses = [503]
    await w.tick()
    assert.equal(deliverySpan(spans, denied.id)["mext.delivery.reason"], "denied")
    assert.equal(deliverySpan(spans, gone.id)["mext.delivery.reason"], "unsubscribed")
    const failed = deliverySpan(spans, ok.id)
    assert.deepEqual([failed["mext.delivery.outcome"], failed["http.response.status_code"], failed["mext.delivery.attempt"]], ["pending", "503", "1"])
    clock.now += 60_000
    await w.tick()
    const delivered = deliverySpan(spans, ok.id)
    assert.deepEqual([delivered["mext.delivery.outcome"], delivered["http.response.status_code"], delivered["mext.delivery.attempt"]], ["delivered", "204", "2"])
    // 재시도 소진: 503 두 번 → failed(exhausted), span status ERROR
    const second = await emit("alice", "milk-secret")
    await store.fanout(second, [ok.id], clock.now)
    state.statuses = [503, 503]
    await w.tick()
    clock.now += 60_000
    await w.tick()
    const exhausted = spans.filter((s) => s.name === "mext.event.delivery" && s.attributes["mext.event.id"] === second).at(-1)!
    assert.deepEqual([exhausted.attributes["mext.delivery.outcome"], exhausted.attributes["mext.delivery.reason"]], ["failed", "exhausted"])
    assert.equal(exhausted.status, 2)
    assert.doesNotMatch(JSON.stringify(spans), /milk-secret|whsec_/)
  })
})
