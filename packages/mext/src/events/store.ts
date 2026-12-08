import { createHash, randomUUID } from "node:crypto"

/**
 * EventStore (specs/mext.md §11.3 'EventStore 계약'). MCP Events 의 구독 · 이벤트 · 전달 큐 저장소.
 * 특정 DB · ORM 을 강제하지 않는다: 이 인터페이스의 행위 계약 (G1 ~ G12) 을 지키는 구현이면 된다.
 * 계약 검증 = @obov/mext/testing 의 eventStoreConformance.
 *
 * 시각은 호출마다 now (ms) 로 받는다 (store 에 자체 시계 없음): worker · 어댑터 · conformance 가 같은 시계를 쓴다.
 */

export type DeliveryState = "pending" | "processing" | "delivered" | "failed" | "cancelled"

/** 구독 1건. id = mext 가 (principal, url, name, canonical arguments) 에서 결정적으로 만든다 (G2) */
export interface StoredSubscription {
  id: string
  /** 소유 주체 키 (구독 상한 계산) */
  owner: string
  /** 이벤트 이름 */
  name: string
  /** 구독 인자 (클라이언트가 보낸 값) */
  args: Record<string, unknown>
  /** 구독 · 갱신 때의 principal 스냅숏 (JSON). 수신권 판정 재료 */
  principal: unknown
  /** 전달 정보 (url · secret · profile 등). store 에는 불투명 값. secret 은 로그에 싣지 않는다 (G9) */
  delivery: Record<string, unknown>
  /** upsert 가 정한다 (G1). 입력 값은 무시된다 */
  createdAt: number
  expiresAt: number
}

/** 이벤트 1건 */
export interface StoredEvent {
  /** 유일 (store 전체 범위, G11) */
  id: string
  name: string
  payload: unknown
  /** sha256(canonical(name, payload)). 같은 id 재 append 의 duplicate · conflict 판정 (G11) */
  hash: string
  /** emit 시각 (ms). fan-out 대상 = createdAt ≤ at 인 구독 */
  at: number
  /** 발행 정보 (origin · source · principal 스냅숏 등). store 에는 불투명 값 */
  meta?: Record<string, unknown>
}

/** 전달 작업 1건. id = (eventId, subscriptionId) 에서 결정 (G3) */
export interface StoredDelivery {
  id: string
  eventId: string
  subscriptionId: string
  state: DeliveryState
  /** claim 횟수 (claim 할 때 1 증가: 진행 중이던 시도도 센다) */
  attempts: number
  /** pending 이 claim 될 수 있는 시각 */
  nextAt: number
  /** processing 의 lease 만료 시각 */
  leaseUntil?: number
  /** failed · cancelled 의 이유 */
  reason?: string
  /** 마지막 실패 설명 (secret · payload 없음) */
  lastError?: string
  /** 마지막 상태 변경 시각 (보존 기한 계산) */
  updatedAt: number
}

/** settle 결과. pending = 재시도 예약 */
export type Outcome =
  | { state: "delivered" }
  | { state: "pending"; nextAt: number; error?: string }
  | { state: "failed"; reason: string; error?: string }
  | { state: "cancelled"; reason: string }

/** claim 결과: token = fencing token (G6) */
export interface Lease {
  delivery: StoredDelivery
  token: string
}

/** purge 정책 (G8 · G11) */
export interface PurgePolicy {
  /** 종결 Delivery · 이벤트 본문 보존 기한 */
  retentionMs: number
  /** 본문을 지운 뒤 (id, hash) 를 기억하는 기간 */
  dedupWindowMs: number
}

export interface EventStore {
  /** true = G1 · G3 · G5 · G6 · G11 이 여러 프로세스에서 성립 (conformance durable 시나리오 통과) */
  readonly durable: boolean
  /** G1. 없음 · 만료 = created (createdAt = now), 만료 전 = refreshed (createdAt 유지). 나머지 필드는 한 번에 바꾼다 */
  upsertSubscription(sub: StoredSubscription, now: number): Promise<{ status: "created" | "refreshed"; createdAt: number }>
  getSubscription(id: string): Promise<StoredSubscription | undefined>
  removeSubscription(id: string): Promise<boolean>
  /** 만료 안 된 구독 수 (expiresAt > now) */
  countSubscriptions(owner: string, now: number): Promise<number>
  /** name 이 같고 createdAt ≤ at < expiresAt 인 구독 */
  findSubscriptions(name: string, at: number): Promise<StoredSubscription[]>
  /** G11. 새 id = appended (fan-out 미완료) · 같은 id 같은 hash = duplicate · 다른 hash = conflict. duplicate · conflict 는 아무것도 바꾸지 않는다 */
  appendEvent(event: StoredEvent, now: number): Promise<"appended" | "duplicate" | "conflict">
  /** 본문이 있는 이벤트. purge 된 본문 = undefined */
  getEvent(id: string): Promise<StoredEvent | undefined>
  /** G3 · G4. 구독마다 Delivery (pending, nextAt = now) 를 멱등으로 만들고 이벤트를 fan-out 완료로 표시. 없는 이벤트 = 무시 */
  fanout(eventId: string, subscriptionIds: readonly string[], now: number): Promise<void>
  /** fan-out 미완료 이벤트 (at 순) */
  pendingFanouts(limit: number): Promise<StoredEvent[]>
  /** G5. pending ∧ nextAt ≤ now 또는 processing ∧ leaseUntil ≤ now → processing (attempts + 1, leaseUntil = now + leaseMs, 새 token) */
  claim(limit: number, now: number, leaseMs: number): Promise<Lease[]>
  /** G6. token 이 현재 lease 이고 lease 가 만료 전일 때만 반영 (true). 아니면 false · 변경 없음 */
  settle(token: string, outcome: Outcome, now: number): Promise<boolean>
  /** G6. 그 구독의 pending 과 lease 만료 processing 을 cancelled(reason) 로. 유효 lease 는 건드리지 않는다 */
  cancelPending(subscriptionId: string, reason: string, now: number): Promise<void>
  /** G8 · G11. 만료 구독 · 보존 기한 지난 종결 Delivery · 살아 있는 Delivery 가 없는 이벤트 본문 · dedupWindow 지난 (id, hash) 를 지운다 */
  purge(now: number, policy: PurgePolicy): Promise<void>
}

/** Delivery id = (eventId, subscriptionId) 에서 결정 (G3) */
export function deliveryId(eventId: string, subscriptionId: string): string {
  return `dlv_${createHash("sha256").update(`${eventId}\n${subscriptionId}`).digest("hex").slice(0, 32)}`
}

const TERMINAL: ReadonlySet<DeliveryState> = new Set(["delivered", "failed", "cancelled"])

/** 종결 상태 (delivered · failed · cancelled) 인가 */
export function isTerminal(state: DeliveryState): boolean {
  return TERMINAL.has(state)
}

interface MemoryEvent {
  event: StoredEvent | undefined
  hash: string
  storedAt: number
  fannedOut: boolean
  purgedAt?: number
}

interface MemoryDelivery extends StoredDelivery {
  token?: string
}

/**
 * 단일 프로세스용 EventStore (durable: false). 프로세스가 끝나면 사라진다. 테스트 · 개발 · store 미설정 서버의 기본값.
 * 각 메서드는 await 없이 끝나므로 한 프로세스 안의 동시 호출에서 원자적이다
 */
export function memoryEventStore(): EventStore {
  const subscriptions = new Map<string, StoredSubscription>()
  const events = new Map<string, MemoryEvent>()
  const deliveries = new Map<string, MemoryDelivery>()

  const copy = <T>(value: T): T => structuredClone(value)
  const publicDelivery = (d: MemoryDelivery): StoredDelivery => {
    const { token: _token, ...rest } = d
    return copy(rest)
  }

  return {
    durable: false,
    async upsertSubscription(sub, now) {
      const existing = subscriptions.get(sub.id)
      const refreshed = existing !== undefined && existing.expiresAt > now
      const createdAt = refreshed ? existing.createdAt : now
      subscriptions.set(sub.id, { ...copy(sub), createdAt })
      return { status: refreshed ? "refreshed" : "created", createdAt }
    },
    async getSubscription(id) {
      const sub = subscriptions.get(id)
      return sub === undefined ? undefined : copy(sub)
    },
    async removeSubscription(id) {
      return subscriptions.delete(id)
    },
    async countSubscriptions(owner, now) {
      let n = 0
      for (const sub of subscriptions.values()) if (sub.owner === owner && sub.expiresAt > now) n++
      return n
    },
    async findSubscriptions(name, at) {
      const out: StoredSubscription[] = []
      for (const sub of subscriptions.values()) if (sub.name === name && sub.createdAt <= at && at < sub.expiresAt) out.push(copy(sub))
      return out
    },
    async appendEvent(event, now) {
      const existing = events.get(event.id)
      if (existing !== undefined) return existing.hash === event.hash ? "duplicate" : "conflict"
      events.set(event.id, { event: copy(event), hash: event.hash, storedAt: now, fannedOut: false })
      return "appended"
    },
    async getEvent(id) {
      const entry = events.get(id)
      return entry?.event === undefined ? undefined : copy(entry.event)
    },
    async fanout(eventId, subscriptionIds, now) {
      const entry = events.get(eventId)
      if (entry?.event === undefined) return
      for (const subscriptionId of subscriptionIds) {
        const id = deliveryId(eventId, subscriptionId)
        if (!deliveries.has(id)) deliveries.set(id, { id, eventId, subscriptionId, state: "pending", attempts: 0, nextAt: now, updatedAt: now })
      }
      entry.fannedOut = true
    },
    async pendingFanouts(limit) {
      const out: StoredEvent[] = []
      for (const entry of events.values()) if (!entry.fannedOut && entry.event !== undefined) out.push(entry.event)
      return out
        .sort((a, b) => a.at - b.at)
        .slice(0, limit)
        .map(copy)
    },
    async claim(limit, now, leaseMs) {
      const ready = [...deliveries.values()]
        .filter((d) => (d.state === "pending" && d.nextAt <= now) || (d.state === "processing" && (d.leaseUntil ?? 0) <= now))
        .sort((a, b) => a.nextAt - b.nextAt)
        .slice(0, Math.max(0, limit))
      return ready.map((d) => {
        d.state = "processing"
        d.attempts += 1
        d.leaseUntil = now + leaseMs
        d.token = randomUUID()
        d.updatedAt = now
        return { delivery: publicDelivery(d), token: d.token }
      })
    },
    async settle(token, outcome, now) {
      let target: MemoryDelivery | undefined
      for (const d of deliveries.values()) {
        if (d.token === token) {
          target = d
          break
        }
      }
      if (target === undefined || target.state !== "processing" || (target.leaseUntil ?? 0) <= now) return false
      applyOutcome(target, outcome, now)
      delete target.token
      delete target.leaseUntil
      return true
    },
    async cancelPending(subscriptionId, reason, now) {
      for (const d of deliveries.values()) {
        if (d.subscriptionId !== subscriptionId) continue
        if (d.state === "pending" || (d.state === "processing" && (d.leaseUntil ?? 0) <= now)) {
          d.state = "cancelled"
          d.reason = reason
          d.updatedAt = now
          delete d.token
          delete d.leaseUntil
        }
      }
    },
    async purge(now, policy) {
      for (const [id, sub] of subscriptions) if (sub.expiresAt <= now) subscriptions.delete(id)
      for (const [id, d] of deliveries) if (isTerminal(d.state) && d.updatedAt + policy.retentionMs <= now) deliveries.delete(id)
      const live = new Set<string>()
      for (const d of deliveries.values()) if (!isTerminal(d.state)) live.add(d.eventId)
      for (const [id, entry] of events) {
        if (entry.event !== undefined) {
          if (entry.fannedOut && !live.has(id) && entry.storedAt + policy.retentionMs <= now) {
            entry.event = undefined
            entry.purgedAt = now
          }
        }
        if (entry.event === undefined && (entry.purgedAt ?? now) + policy.dedupWindowMs <= now) events.delete(id)
      }
    },
  }
}

function applyOutcome(d: StoredDelivery, outcome: Outcome, now: number): void {
  d.state = outcome.state
  d.updatedAt = now
  switch (outcome.state) {
    case "delivered":
      delete d.lastError
      return
    case "pending":
      d.nextAt = outcome.nextAt
      if (outcome.error !== undefined) d.lastError = outcome.error
      return
    case "failed":
      d.reason = outcome.reason
      if (outcome.error !== undefined) d.lastError = outcome.error
      return
    case "cancelled":
      d.reason = outcome.reason
      return
  }
}
