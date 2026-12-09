import type { StoredSubscription } from "./store.ts"

/**
 * 전달 관측 레코드 (specs/mext.md §11.3 '관측 (dev tap)'). mext dev 의 이벤트 tap 이 감독 프로세스로 넘긴다.
 * payload · secret · callback URL · 서명은 싣지 않는다. 값은 JSON 으로 그대로 직렬화된다
 */
export type EventObservation =
  | {
      type: "subscription"
      at: number
      id: string
      name: string
      principalId: string
      principalKind: string
      createdAt: number
      expiresAt: number
      change: "created" | "renewed" | "unsubscribed" | "gone"
    }
  | { type: "fanout"; at: number; eventId: string; name: string; candidates: number; targets: number; filtered: number }
  | {
      type: "delivery"
      at: number
      eventId: string
      subscriptionId: string
      deliveryId: string
      attempt: number
      outcome: "delivered" | "pending" | "failed" | "cancelled"
      reason?: string
      status?: number
      error?: string
      nextAt?: number
      settled: boolean
    }

export type SubscriptionChange = Extract<EventObservation, { type: "subscription" }>["change"]
export type DeliveryObservation = Omit<Extract<EventObservation, { type: "delivery" }>, "type" | "at">

export interface EventObserver {
  subscription(sub: StoredSubscription, change: SubscriptionChange): void
  fanout(info: { eventId: string; name: string; candidates: number; targets: number }): void
  delivery(info: DeliveryObservation): void
  /** 시도가 시작됐다: 더 이상 '대기 중' 이 아니다 */
  started(deliveryId: string): void
  /** cancelPending 이 취소한, 이 프로세스가 대기 중으로 본 Delivery 의 레코드 (store 조회 없음). except = 따로 기록하는 시도 */
  cancelled(subscriptionId: string, reason: string, except?: string): void
}

/**
 * emit 이 없으면 관측하지 않는다 (undefined). emit 의 예외는 삼키고 반환값을 기다리지 않는다:
 * 응답 · 전달 결과 · span 은 관측 유무와 무관하게 같다
 */
export function createEventObserver(emit: ((record: EventObservation) => void) | undefined, now: () => number): EventObserver | undefined {
  if (!emit) return undefined
  const send = (record: EventObservation): void => {
    try {
      emit(record)
    } catch {
      // 관측의 예외는 동작에 영향을 주지 않는다
    }
  }
  /** 재시도 대기 (pending) 로 본 Delivery: 구독 → Delivery id → 이벤트 · 시도 */
  const waiting = new Map<string, Map<string, { eventId: string; attempt: number }>>()
  const forget = (subscriptionId: string, deliveryId: string): void => {
    const list = waiting.get(subscriptionId)
    if (!list) return
    list.delete(deliveryId)
    if (list.size === 0) waiting.delete(subscriptionId)
  }
  const owner = new Map<string, string>()
  return {
    subscription(sub, change) {
      const principal = (typeof sub.principal === "object" && sub.principal !== null ? sub.principal : {}) as { id?: unknown; kind?: unknown }
      send({
        type: "subscription",
        at: now(),
        id: sub.id,
        name: sub.name,
        principalId: typeof principal.id === "string" ? principal.id : "",
        principalKind: typeof principal.kind === "string" ? principal.kind : "",
        createdAt: sub.createdAt,
        expiresAt: sub.expiresAt,
        change,
      })
    },
    fanout(info) {
      send({ type: "fanout", at: now(), ...info, filtered: info.candidates - info.targets })
    },
    delivery(info) {
      if (info.outcome === "pending") {
        let list = waiting.get(info.subscriptionId)
        if (!list) waiting.set(info.subscriptionId, (list = new Map()))
        list.set(info.deliveryId, { eventId: info.eventId, attempt: info.attempt })
        owner.set(info.deliveryId, info.subscriptionId)
      } else {
        const sub = owner.get(info.deliveryId)
        if (sub !== undefined) forget(sub, info.deliveryId)
        owner.delete(info.deliveryId)
      }
      send({ type: "delivery", at: now(), ...info })
    },
    started(deliveryId) {
      const sub = owner.get(deliveryId)
      if (sub !== undefined) forget(sub, deliveryId)
      owner.delete(deliveryId)
    },
    cancelled(subscriptionId, reason, except) {
      const list = waiting.get(subscriptionId)
      if (!list) return
      waiting.delete(subscriptionId)
      for (const [deliveryId, entry] of list) {
        owner.delete(deliveryId)
        if (deliveryId === except) continue
        send({ type: "delivery", at: now(), eventId: entry.eventId, subscriptionId, deliveryId, attempt: entry.attempt, outcome: "cancelled", reason, settled: true })
      }
    },
  }
}
