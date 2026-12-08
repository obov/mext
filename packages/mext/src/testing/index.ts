import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { deliveryId, type EventStore, type Lease, type Outcome, type StoredEvent, type StoredSubscription } from "../events/store.ts"

/**
 * EventStore conformance (specs/mext.md §11.3 'Conformance'). 실행기 무관: 각 run 이 계약 위반 시 throw 한다.
 *
 *   for (const c of eventStoreConformance((name) => myStore(name), { durable: true })) test(c.name, () => c.run())
 *
 * createStore(name) = 같은 name 이면 같은 저장소를 가리키는 새 인스턴스 (재시작 · 다중 인스턴스 흉내).
 * name 없음 = 시나리오마다 새 저장소. durable 시나리오는 options.durable 일 때만 포함한다.
 */
export interface ConformanceCase {
  name: string
  run(): Promise<void>
}

export interface ConformanceOptions {
  /** true = 재시작 복구 · 두 인스턴스 동시성 시나리오 포함 (store.durable 도 true 여야 한다) */
  durable?: boolean
}

export type CreateEventStore = (name?: string) => EventStore | Promise<EventStore>

const T0 = 1_700_000_000_000
const LEASE = 60_000
const POLICY = { retentionMs: 1_000, dedupWindowMs: 10_000 }

function sub(id: string, overrides: Partial<StoredSubscription> = {}): StoredSubscription {
  return {
    id,
    owner: "token:alice",
    name: "todo.created",
    args: { keyword: "milk" },
    principal: { kind: "token", id: "alice", scopes: ["todos:read"] },
    delivery: { url: "https://hooks.example.com/a", secret: "whsec_c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0", profile: "openai" },
    createdAt: 0,
    expiresAt: T0 + 900_000,
    ...overrides,
  }
}

function evt(id: string, overrides: Partial<StoredEvent> = {}): StoredEvent {
  return { id, name: "todo.created", payload: { id: "t1", text: "milk" }, hash: `h-${id}`, at: T0, meta: { origin: "command" }, ...overrides }
}

/** 이벤트 1건 + 구독 n 개에 fan-out → Delivery n 건 */
async function seed(store: EventStore, n: number, prefix = "e"): Promise<{ eventIds: string[] }> {
  const eventIds: string[] = []
  for (let i = 0; i < n; i++) {
    const id = `${prefix}${i}`
    assert.equal(await store.appendEvent(evt(id), T0), "appended")
    await store.upsertSubscription(sub(`sub-${prefix}${i}`), T0)
    await store.fanout(id, [`sub-${prefix}${i}`], T0)
    eventIds.push(id)
  }
  return { eventIds }
}

const OUTCOMES: readonly Outcome[] = [
  { state: "delivered" },
  { state: "pending", nextAt: T0 + 5_000, error: "http_5xx 503" },
  { state: "failed", reason: "exhausted" },
  { state: "cancelled", reason: "denied" },
]

export function eventStoreConformance(createStore: CreateEventStore, options: ConformanceOptions = {}): ConformanceCase[] {
  const fresh = async () => createStore()
  const cases: ConformanceCase[] = [
    {
      name: "G1 같은 id 동시 upsert = 레코드 1개 · created 1번",
      async run() {
        const store = await fresh()
        const results = await Promise.all(Array.from({ length: 20 }, (_, i) => store.upsertSubscription(sub("s1", { expiresAt: T0 + 1_000 + i }), T0)))
        assert.equal(results.filter((r) => r.status === "created").length, 1)
        assert.ok(results.every((r) => r.createdAt === T0))
        assert.equal(await store.countSubscriptions("token:alice", T0), 1)
      },
    },
    {
      name: "G1 만료 전 = refreshed (createdAt 유지, 나머지 필드 교체) · 만료 뒤 = created (createdAt 새 값)",
      async run() {
        const store = await fresh()
        assert.deepEqual(await store.upsertSubscription(sub("s1", { createdAt: 123, expiresAt: T0 + 1_000 }), T0), { status: "created", createdAt: T0 })
        const refreshed = sub("s1", { expiresAt: T0 + 5_000, principal: { kind: "token", id: "alice", scopes: [] }, delivery: { url: "https://hooks.example.com/a", secret: "whsec_new", profile: "openai" } })
        assert.deepEqual(await store.upsertSubscription(refreshed, T0 + 500), { status: "refreshed", createdAt: T0 })
        const got = await store.getSubscription("s1")
        assert.deepEqual(got, { ...refreshed, createdAt: T0 })
        // 만료 (expiresAt ≤ now) 뒤 같은 id = 새 구독
        assert.deepEqual(await store.upsertSubscription(sub("s1", { expiresAt: T0 + 20_000 }), T0 + 5_000), { status: "created", createdAt: T0 + 5_000 })
        assert.equal((await store.getSubscription("s1"))?.createdAt, T0 + 5_000)
      },
    },
    {
      name: "G2 · G9 주체별 격리 · 전달 정보 (secret) 왕복 보존",
      async run() {
        const store = await fresh()
        await store.upsertSubscription(sub("a1"), T0)
        await store.upsertSubscription(sub("a2", { expiresAt: T0 + 10 }), T0)
        await store.upsertSubscription(sub("b1", { owner: "token:bob", principal: { kind: "token", id: "bob" } }), T0)
        assert.equal(await store.countSubscriptions("token:alice", T0), 2)
        assert.equal(await store.countSubscriptions("token:alice", T0 + 10), 1, "만료 구독은 세지 않는다")
        assert.equal(await store.countSubscriptions("token:bob", T0), 1)
        assert.equal(await store.removeSubscription("a1"), true)
        assert.equal(await store.removeSubscription("a1"), false)
        assert.equal((await store.getSubscription("b1"))?.owner, "token:bob")
        assert.equal((await store.getSubscription("a2"))?.delivery.secret, sub("x").delivery.secret)
      },
    },
    {
      name: "findSubscriptions = 이름 일치 · createdAt ≤ at < expiresAt",
      async run() {
        const store = await fresh()
        await store.upsertSubscription(sub("early", { expiresAt: T0 + 1_000 }), T0)
        await store.upsertSubscription(sub("late", { expiresAt: T0 + 9_000 }), T0 + 2_000)
        await store.upsertSubscription(sub("other", { name: "todo.deleted" }), T0)
        const ids = async (at: number) => (await store.findSubscriptions("todo.created", at)).map((s) => s.id).sort()
        assert.deepEqual(await ids(T0 - 1), [])
        assert.deepEqual(await ids(T0), ["early"])
        assert.deepEqual(await ids(T0 + 1_000), [], "expiresAt 은 포함하지 않는다")
        assert.deepEqual(await ids(T0 + 2_000), ["late"])
        assert.deepEqual(await ids(T0 + 999), ["early"])
      },
    },
    {
      name: "G11 같은 id = duplicate · 다른 hash = conflict (아무것도 바꾸지 않음) · 동시 append = appended 1번",
      async run() {
        const store = await fresh()
        assert.equal(await store.appendEvent(evt("e1"), T0), "appended")
        assert.equal(await store.appendEvent(evt("e1"), T0 + 1), "duplicate")
        assert.equal(await store.appendEvent(evt("e1", { hash: "other", payload: { id: "t2" } }), T0 + 1), "conflict")
        assert.deepEqual(await store.getEvent("e1"), evt("e1"))
        assert.deepEqual((await store.pendingFanouts(10)).map((e) => e.id), ["e1"])
        const results = await Promise.all(Array.from({ length: 20 }, () => store.appendEvent(evt("e2"), T0)))
        assert.equal(results.filter((r) => r === "appended").length, 1)
        assert.equal(results.filter((r) => r === "duplicate").length, 19)
      },
    },
    {
      name: "G3 · G4 fan-out 일부 뒤 재실행 = Delivery 중복 없음 · 완료 전까지 pendingFanouts",
      async run() {
        const store = await fresh()
        await store.appendEvent(evt("e1", { at: T0 }), T0)
        await store.appendEvent(evt("e0", { at: T0 - 5 }), T0)
        assert.deepEqual((await store.pendingFanouts(10)).map((e) => e.id), ["e0", "e1"], "at 순")
        assert.deepEqual((await store.pendingFanouts(1)).map((e) => e.id), ["e0"])
        // 일부 Delivery 를 만든 뒤 장애 → 재실행: 이미 있는 Delivery 는 그대로 (attempts · 상태 보존)
        await store.fanout("e1", ["s1"], T0)
        const [lease] = await store.claim(10, T0, LEASE)
        assert.equal(lease?.delivery.id, deliveryId("e1", "s1"))
        await Promise.all([store.fanout("e1", ["s1", "s2", "s3"], T0 + 1), store.fanout("e1", ["s1", "s2", "s3"], T0 + 1)])
        const claimed = await store.claim(10, T0 + 1, LEASE)
        assert.deepEqual(claimed.map((l) => l.delivery.subscriptionId).sort(), ["s2", "s3"], "s1 은 이미 lease 중")
        assert.deepEqual((await store.pendingFanouts(10)).map((e) => e.id), ["e0"])
        await store.fanout("missing", ["s1"], T0)
        assert.equal(await store.getEvent("missing"), undefined)
      },
    },
    {
      name: "G5 같은 인스턴스 동시 claim = Delivery 당 lease 1",
      async run() {
        const store = await fresh()
        await seed(store, 30)
        const batches = await Promise.all(Array.from({ length: 10 }, () => store.claim(5, T0, LEASE)))
        const ids = batches.flat().map((l) => l.delivery.id)
        assert.equal(ids.length, 30)
        assert.equal(new Set(ids).size, 30)
        assert.ok(batches.flat().every((l) => l.delivery.state === "processing" && l.delivery.attempts === 1 && l.delivery.leaseUntil === T0 + LEASE))
        assert.deepEqual(await store.claim(10, T0 + LEASE - 1, LEASE), [], "유효 lease 는 다시 잡히지 않는다")
      },
    },
    {
      name: "G6 lease 만료 · 재 claim 뒤 이전 token 의 모든 outcome 거부 · 새 token 은 반영",
      async run() {
        for (const outcome of OUTCOMES) {
          const store = await fresh()
          await seed(store, 1)
          const [first] = await store.claim(1, T0, LEASE)
          // 만료 전 · 아무도 다시 잡지 않았어도 만료 시각 이후 settle = 거부 (안전한 쪽)
          assert.equal(await store.settle(first!.token, outcome, T0 + LEASE), false, `만료 뒤 ${outcome.state}`)
          const [second] = await store.claim(1, T0 + LEASE, LEASE)
          assert.equal(second?.delivery.id, first!.delivery.id)
          assert.equal(second?.delivery.attempts, 2)
          assert.notEqual(second!.token, first!.token)
          assert.equal(await store.settle(first!.token, outcome, T0 + LEASE + 1), false, `늦은 worker 의 ${outcome.state}`)
          assert.equal(await store.settle(second!.token, outcome, T0 + LEASE + 1), true)
          assert.equal(await store.settle(second!.token, outcome, T0 + LEASE + 2), false, "같은 token 두 번 = 거부")
        }
      },
    },
    {
      name: "재시도 예약 (pending + nextAt) · 종결 상태는 다시 claim 되지 않는다",
      async run() {
        const store = await fresh()
        await seed(store, 4)
        const leases = await store.claim(4, T0, LEASE)
        const byState = new Map<string, Lease>()
        leases.forEach((l, i) => byState.set(OUTCOMES[i]!.state, l))
        for (const [i, l] of leases.entries()) assert.equal(await store.settle(l.token, OUTCOMES[i]!, T0 + 1), true)
        assert.deepEqual(await store.claim(10, T0 + 4_999, LEASE), [], "nextAt 전")
        const retried = await store.claim(10, T0 + 5_000, LEASE)
        assert.equal(retried.length, 1)
        assert.equal(retried[0]!.delivery.id, byState.get("pending")!.delivery.id)
        assert.equal(retried[0]!.delivery.attempts, 2)
        assert.equal(retried[0]!.delivery.lastError, "http_5xx 503")
        assert.deepEqual(await store.claim(10, T0 + 10_000_000, LEASE).then((r) => r.filter((l) => l.delivery.id !== retried[0]!.delivery.id)), [])
      },
    },
    {
      name: "G6 cancelPending = pending · 만료 lease 만 취소, 유효 lease 는 그 worker 가 settle",
      async run() {
        const store = await fresh()
        await store.upsertSubscription(sub("s1"), T0)
        for (const id of ["e1", "e2", "e3"]) {
          await store.appendEvent(evt(id), T0)
          await store.fanout(id, ["s1"], T0)
        }
        await store.appendEvent(evt("e4"), T0)
        await store.fanout("e4", ["s2"], T0)
        const [held] = await store.claim(1, T0, LEASE) // e1 (유효 lease)
        const [stale] = await store.claim(1, T0, 1) // lease 1ms = T0 + 1 에 만료
        assert.ok(held && stale)
        await store.cancelPending("s1", "unsubscribed", T0 + 1)
        assert.equal(await store.settle(stale.token, { state: "delivered" }, T0 + 2), false, "만료 lease 는 취소됐다")
        assert.equal(await store.settle(held.token, { state: "delivered" }, T0 + 2), true, "유효 lease 는 건드리지 않는다")
        const rest = await store.claim(10, T0 + 3, LEASE)
        assert.deepEqual(rest.map((l) => l.delivery.subscriptionId), ["s2"], "s1 의 pending 은 cancelled")
      },
    },
    {
      name: "G8 · G11 purge: 종결 뒤 보존 기한 · 본문 삭제 후 dedupWindow 안 duplicate/conflict · 창 뒤 appended",
      async run() {
        const store = await fresh()
        await seed(store, 1)
        await store.appendEvent(evt("open"), T0) // fan-out 미완료 = 남는다
        await store.appendEvent(evt("busy"), T0)
        await store.fanout("busy", ["sub-e0"], T0) // pending Delivery = 본문 유지
        await store.upsertSubscription(sub("gone", { expiresAt: T0 + 100 }), T0)
        const lease = (await store.claim(10, T0, LEASE)).find((l) => l.delivery.eventId === "e0")
        assert.ok(lease)
        assert.equal(await store.settle(lease.token, { state: "delivered" }, T0 + 10), true)
        await store.purge(T0 + 500, POLICY)
        assert.ok(await store.getEvent("e0"), "보존 기한 전")
        assert.equal(await store.getSubscription("gone"), undefined, "만료 구독은 지운다")
        await store.purge(T0 + 1_010, POLICY)
        assert.equal(await store.getEvent("e0"), undefined, "본문 삭제")
        assert.ok(await store.getEvent("open"), "fan-out 미완료 이벤트는 남는다")
        assert.ok(await store.getEvent("busy"), "살아 있는 Delivery 가 있으면 남는다")
        assert.ok(await store.getSubscription("sub-e0"))
        assert.equal(await store.appendEvent(evt("e0"), T0 + 2_000), "duplicate")
        assert.equal(await store.appendEvent(evt("e0", { hash: "different" }), T0 + 2_000), "conflict")
        await store.purge(T0 + 1_010 + POLICY.dedupWindowMs - 1, POLICY)
        assert.equal(await store.appendEvent(evt("e0"), T0 + 20_000), "duplicate", "dedupWindow 안")
        await store.purge(T0 + 1_010 + POLICY.dedupWindowMs, POLICY)
        assert.equal(await store.appendEvent(evt("e0"), T0 + 20_000), "appended", "dedupWindow 뒤 = 새 이벤트")
      },
    },
  ]

  if (options.durable) {
    const shared = async () => {
      const name = `conformance-${randomUUID()}`
      const a = await createStore(name)
      const b = await createStore(name)
      assert.equal(a.durable, true, "durable 시나리오에는 durable: true store 가 필요하다")
      return { name, a, b }
    }
    cases.push(
      {
        name: "durable 새 인스턴스에서 구독 · fan-out 미완료 · pending · 만료 lease 복구",
        async run() {
          const { name, a } = await shared()
          await a.upsertSubscription(sub("s1"), T0)
          await a.appendEvent(evt("unfanned"), T0)
          await a.appendEvent(evt("e1"), T0)
          await a.fanout("e1", ["s1", "s2"], T0)
          const [lease] = await a.claim(1, T0, LEASE) // 이 인스턴스가 "죽는다"
          const restarted = await createStore(name)
          assert.equal((await restarted.getSubscription("s1"))?.createdAt, T0)
          assert.deepEqual((await restarted.pendingFanouts(10)).map((e) => e.id), ["unfanned"])
          assert.equal((await restarted.claim(10, T0 + 1, LEASE)).length, 1, "남은 pending 1건")
          const reclaimed = await restarted.claim(10, T0 + LEASE, LEASE)
          assert.deepEqual(reclaimed.map((l) => l.delivery.id), [lease!.delivery.id], "만료 lease 회수")
          assert.equal(await a.settle(lease!.token, { state: "delivered" }, T0 + LEASE + 1), false, "죽은 인스턴스의 늦은 settle")
          assert.equal(await restarted.appendEvent(evt("e1"), T0 + 2), "duplicate")
        },
      },
      {
        name: "durable 두 인스턴스 동시 claim = Delivery 당 lease 1",
        async run() {
          const { a, b } = await shared()
          await seed(a, 30)
          const batches = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? a : b).claim(4, T0, LEASE)))
          const ids = batches.flat().map((l) => l.delivery.id)
          assert.equal(ids.length, 30)
          assert.equal(new Set(ids).size, 30)
        },
      },
      {
        name: "durable 두 인스턴스 동시 upsert · append = created 1번 · appended 1번",
        async run() {
          const { a, b } = await shared()
          const subs = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? a : b).upsertSubscription(sub("s1"), T0)))
          assert.equal(subs.filter((r) => r.status === "created").length, 1)
          const appends = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? a : b).appendEvent(evt("e1"), T0)))
          assert.equal(appends.filter((r) => r === "appended").length, 1)
          await Promise.all([a.fanout("e1", ["s1"], T0), b.fanout("e1", ["s1"], T0)])
          assert.equal((await b.claim(10, T0, LEASE)).length, 1)
        },
      },
      {
        name: "durable 두 인스턴스 fencing = 다른 인스턴스가 회수한 뒤 이전 token 거부",
        async run() {
          const { a, b } = await shared()
          await seed(a, 1)
          const [first] = await a.claim(1, T0, LEASE)
          const [second] = await b.claim(1, T0 + LEASE, LEASE)
          assert.equal(second?.delivery.id, first?.delivery.id)
          for (const outcome of OUTCOMES) assert.equal(await a.settle(first!.token, outcome, T0 + LEASE + 1), false)
          assert.equal(await b.settle(second!.token, { state: "delivered" }, T0 + LEASE + 1), true)
        },
      },
    )
  }
  return cases
}

export type { EventStore, Lease, Outcome, StoredDelivery, StoredEvent, StoredSubscription, DeliveryState, PurgePolicy } from "../events/store.ts"
export { memoryEventStore } from "../events/store.ts"
