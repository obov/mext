import { createHmac } from "node:crypto"
import { RETRY_DEFAULTS } from "../events.ts"
import { CALLBACK_TIMEOUT_MS, MAX_BODY_BYTES, parseSecret, type Callback } from "./callback.ts"
import type { EventDef } from "./define.ts"
import type { OtelApi, OtelSpan as Span } from "../instrumentation.ts"
import type { Principal } from "../principal.ts"
import type { EventObserver } from "./observe.ts"
import type { EventStore, Lease, Outcome, StoredEvent, StoredSubscription } from "./store.ts"

/**
 * 전달 worker (spec §11.3 '전달'). fan-out (구독 시간 범위 · match) → claim (lease) → 전송 직전 재검사 → canReceive → external →
 * 본문 크기 → callback 재검사 → 서명 (그 시점 구독 secret) → POST → settle(token). 상태 일관성 = store fencing (G6).
 * 외부 중복 전송은 막지 못한다 (lease 만료 뒤 늦은 POST 는 이미 나갔다). 수신자는 webhook-id 로 거른다
 */

/** hook (canReceive · external.data) 시간 제한 */
export const HOOK_TIMEOUT_MS = 5_000
/** lease 기본값. 처리 전체 (hook 2개 + DNS + POST + 상태 기록) 보다 길어야 한다 (G12) */
export const LEASE_MS = 60_000
const DNS_TIMEOUT_MS = 5_000
const SETTLE_MARGIN_MS = 5_000
const BACKOFF_BASE_MS = 1_000
const BACKOFF_MAX_MS = 600_000
const BATCH = 50
/** 종결 Delivery · 이벤트 본문 보존 (G8) */
const RETENTION_MS = 7 * 86_400_000
const PURGE_EVERY_MS = 3_600_000

/** 재시도할 응답 상태 (401 · 403 = secret 교체 경쟁 대비 잠정, T9 실측 뒤 확정) */
const RETRY_STATUS = new Set([408, 425, 429, 401, 403])

export interface WorkerOptions {
  store: EventStore
  /** 노출 이벤트 정의 (이름 → 정의). 없는 이름의 이벤트 = fan-out 대상 없음 */
  defs: ReadonlyMap<string, EventDef<string, any, any, any>>
  callback: Callback
  retry?: { maxAttempts?: number; maxAgeMs?: number }
  leaseMs?: number
  /** 빈 순간의 확인 간격. 같은 프로세스의 append 는 notify 로 바로 깨운다 */
  intervalMs?: number
  now?: () => number
  random?: () => number
  /** 오류 보고 (payload · secret 없음) */
  report: (message: string, cause?: unknown) => void
  /** 관측 (§11.3 '관측'): fan-out · 전달 시도마다 span. payload · secret · 서명 없음 */
  otel?: OtelApi
  /** dev tap (§10 이벤트 tap): span 과 같은 시점의 관측 레코드. 없음 = 관측 안 함 */
  observer?: EventObserver
}

/** span 이름 · tracer (instrumentation.ts 와 같은 tracer 이름) */
const TRACER = "@obov/mext"

export interface DeliveryWorker {
  /** 한 번: fan-out · claim · 처리. 처리 중 다시 부르면 그 회차가 끝날 때까지 기다린다 */
  tick(): Promise<void>
  /** 곧 tick (같은 프로세스에서 append 직후) */
  notify(): void
  start(): void
  /** 진행 중 시도를 마무리하고 멈춘다 (lease 로 회수 가능) */
  stop(): Promise<void>
}

/** G12: lease 가 처리 전체보다 짧으면 시작 오류 */
export function leaseProblem(leaseMs: number): string | undefined {
  const needed = HOOK_TIMEOUT_MS * 2 + DNS_TIMEOUT_MS + CALLBACK_TIMEOUT_MS + SETTLE_MARGIN_MS
  return leaseMs < needed ? `events lease ${leaseMs}ms is shorter than one delivery attempt (${needed}ms)` : undefined
}

export function createDeliveryWorker(options: WorkerOptions): DeliveryWorker {
  const { store, defs, callback, report } = options
  const now = options.now ?? Date.now
  const random = options.random ?? Math.random
  const leaseMs = options.leaseMs ?? LEASE_MS
  const problem = leaseProblem(leaseMs)
  if (problem) throw new TypeError(problem)
  const retry = { ...RETRY_DEFAULTS, ...options.retry }
  const intervalMs = options.intervalMs ?? 1_000
  let running: Promise<void> | undefined
  let again = false
  let timer: ReturnType<typeof setInterval> | undefined
  let stopped = false
  let lastPurge = 0

  async function fanoutPending(): Promise<void> {
    for (const event of await store.pendingFanouts(BATCH)) {
      await observe("mext.event.fanout", { "mext.event.id": event.id, "mext.event.name": event.name }, async (span) => {
        const def = defs.get(event.name)
        const targets: string[] = []
        let candidates = 0
        if (def) {
          // 대상 = createdAt ≤ E.at < expiresAt (store) ∧ match. match 판정 실패 = 대상 아님 (fail-closed)
          const subs = await store.findSubscriptions(event.name, event.at)
          candidates = subs.length
          for (const sub of subs) if (await matches(def, sub, event)) targets.push(sub.id)
        }
        await store.fanout(event.id, targets, now())
        options.observer?.fanout({ eventId: event.id, name: event.name, candidates, targetIds: targets })
        // 필터 불일치 = candidates − targets
        span?.setAttribute("mext.fanout.candidates", String(candidates))
        span?.setAttribute("mext.fanout.targets", String(targets.length))
        span?.setAttribute("mext.fanout.filtered", String(candidates - targets.length))
      })
    }
  }

  /** span 하나 (otel 없음 = fn 만) */
  async function observe<T>(name: string, attributes: Record<string, string>, fn: (span?: Span) => Promise<T>): Promise<T> {
    const otel = options.otel
    if (!otel) return fn()
    return otel.trace.getTracer(TRACER).startActiveSpan(name, { attributes }, otel.context.active(), async (span) => {
      try {
        return await fn(span)
      } finally {
        span.end()
      }
    })
  }

  async function matches(def: EventDef<string, any, any, any>, sub: StoredSubscription, event: StoredEvent): Promise<boolean> {
    if (!def.match) return true
    try {
      const args = def.arguments ? def.arguments.parse(sub.args) : undefined
      return def.match(args, event.payload) === true
    } catch (error) {
      report(`${event.name} match failed for ${sub.id}`, error)
      return false
    }
  }

  async function process(lease: Lease): Promise<void> {
    const delivery = lease.delivery
    const attributes = {
      "mext.event.id": delivery.eventId,
      "mext.subscription.id": delivery.subscriptionId,
      "mext.delivery.id": delivery.id,
      "mext.delivery.attempt": String(delivery.attempts),
    }
    options.observer?.started(delivery.id)
    await observe("mext.event.delivery", attributes, async (span) => {
      const seen: { status?: number } = {}
      const outcome = await attempt(lease, seen)
      const settled = await store.settle(lease.token, outcome, now())
      options.observer?.delivery({
        eventId: delivery.eventId,
        subscriptionId: delivery.subscriptionId,
        deliveryId: delivery.id,
        attempt: delivery.attempts,
        outcome: outcome.state,
        ...("reason" in outcome ? { reason: outcome.reason } : {}),
        ...(seen.status !== undefined ? { status: seen.status } : {}),
        ...("error" in outcome && outcome.error !== undefined ? { error: outcome.error } : {}),
        ...(outcome.state === "pending" ? { nextAt: outcome.nextAt } : {}),
        settled,
      })
      // 판정 값 = outcome (delivered · pending · failed · cancelled) + reason. 재시도 예약 = pending + mext.delivery.error
      span?.setAttribute("mext.delivery.outcome", outcome.state)
      if ("reason" in outcome) span?.setAttribute("mext.delivery.reason", outcome.reason)
      if ("error" in outcome && outcome.error !== undefined) span?.setAttribute("mext.delivery.error", outcome.error)
      if (seen.status !== undefined) span?.setAttribute("http.response.status_code", String(seen.status))
      span?.setAttribute("mext.delivery.settled", String(settled))
      if (outcome.state === "failed" && options.otel) span?.setStatus({ code: options.otel.SpanStatusCode.ERROR, message: outcome.reason })
      // false = lease 를 잃었다 (늦은 worker). 상태는 현재 lease 보유자의 것
      if (!settled) report(`delivery ${delivery.id} lost its lease before settle (${outcome.state})`)
    })
  }

  async function attempt(lease: Lease, seen: { status?: number }): Promise<Outcome> {
    const delivery = lease.delivery
    const event = await store.getEvent(delivery.eventId)
    if (event === undefined) return { state: "cancelled", reason: "expired" }
    const def = defs.get(event.name)
    if (def === undefined) return { state: "cancelled", reason: "expired" }
    if (now() - event.at >= retry.maxAgeMs) return { state: "failed", reason: "exhausted" }
    // 전송 직전 재검사: 구독 존재 · 만료 · 세대 (createdAt ≤ E.at)
    const sub = await store.getSubscription(delivery.subscriptionId)
    if (sub === undefined) return { state: "cancelled", reason: "unsubscribed" }
    if (sub.expiresAt <= now() || sub.createdAt > event.at) return { state: "cancelled", reason: "expired" }
    const fail = (reason: string, error: string): Outcome => retryOrFail(delivery.attempts, event, reason, error)

    // 수신권 (fail-closed): true 만 다음 단계
    let allowed: unknown
    try {
      allowed = await withTimeout(Promise.resolve(def.canReceive!(event.payload, sub.principal as Principal)), HOOK_TIMEOUT_MS)
    } catch (error) {
      report(`${event.name} canReceive failed for ${sub.id}`, error)
      return fail("authz_error", "canReceive failed")
    }
    if (allowed !== true) return { state: "cancelled", reason: "denied" }

    // 외부 범위
    let data: unknown = event.payload
    if (def.external) {
      try {
        data = await withTimeout(Promise.resolve(def.external.data(event.payload, sub.principal as Principal)), HOOK_TIMEOUT_MS)
      } catch (error) {
        report(`${event.name} external.data failed for ${sub.id}`, error)
        return fail("exhausted", "external.data failed")
      }
      const checked = def.external.schema.safeParse(data)
      if (!checked.success) {
        report(`${event.name} external.data does not match external.schema for ${sub.id}`)
        return { state: "failed", reason: "external_invalid" }
      }
      data = checked.data
    }

    const body = JSON.stringify({ eventId: event.id, name: event.name, timestamp: new Date(event.at).toISOString(), data, cursor: null })
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) return { state: "failed", reason: "too_large" }

    const target = sub.delivery as { url?: unknown; secret?: unknown; profile?: unknown }
    const secret = parseSecret(target.secret)
    if (typeof target.url !== "string" || !URL.canParse(target.url) || secret === undefined) return { state: "failed", reason: "rejected" }
    // callback 재검사 (allowlist · 공개 IP). allowlist · 형식 = 영구 거부, 이름 해석 = 재시도
    let checked: Awaited<ReturnType<Callback["check"]>>
    try {
      checked = await withTimeout(callback.check(new URL(target.url)), DNS_TIMEOUT_MS)
    } catch {
      checked = { problem: "delivery.url host does not resolve" }
    }
    if ("problem" in checked) {
      const problem = checked.problem
      report(`${sub.id} not delivered: ${problem}`)
      return /resolve/.test(problem) ? fail("exhausted", problem) : { state: "failed", reason: "rejected", error: problem }
    }

    // webhook-id: OpenAI = eventId, SEP = 메시지별 (eventId 에서 만들지 않는다: 구독 secret 의 HMAC, 재시도에 같은 값)
    const webhookId = target.profile === "sep" ? `msg_${createHmac("sha256", secret).update(delivery.id).digest("base64url").slice(0, 32)}` : event.id
    const result = await callback.post({ id: sub.id, url: target.url, secret }, webhookId, body, { address: checked.address })
    seen.status = result.status
    if (result.ok) return { state: "delivered" }
    const described = `${result.reason}${result.status ? ` ${result.status}` : ""}`
    report(`delivery of ${event.name} ${event.id} to ${sub.id} (${new URL(target.url).host}) failed: ${described}`)
    if (result.status === 410) {
      // 410 = 구독 삭제 + 대기 Delivery cancelled(gone). 이 시도 = 아래 settle
      await store.removeSubscription(sub.id)
      await store.cancelPending(sub.id, "gone", now())
      options.observer?.subscription(sub, "gone")
      options.observer?.cancelled(sub.id, "gone", delivery.id)
      return { state: "cancelled", reason: "gone" }
    }
    if (result.status === 413) return { state: "failed", reason: "too_large", error: described }
    if (result.status === 0 || result.status >= 500 || RETRY_STATUS.has(result.status)) return fail("exhausted", described)
    return { state: "failed", reason: "rejected", error: described }
  }

  /** 재시도 예약 또는 한도 (maxAttempts · maxAgeMs, 먼저 닿는 쪽) = failed(reason) */
  function retryOrFail(attempts: number, event: StoredEvent, reason: string, error: string): Outcome {
    if (attempts >= retry.maxAttempts) return { state: "failed", reason, error }
    const nextAt = now() + backoff(attempts)
    if (nextAt - event.at >= retry.maxAgeMs) return { state: "failed", reason, error }
    return { state: "pending", nextAt, error }
  }

  /** 1s × 2^(n-1), 최대 10분, jitter (50 ~ 100%) */
  function backoff(attempts: number): number {
    const base = Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1), BACKOFF_MAX_MS)
    return Math.round(base * (0.5 + random() * 0.5))
  }

  async function once(): Promise<void> {
    await fanoutPending()
    for (;;) {
      const leases = await store.claim(BATCH, now(), leaseMs)
      if (leases.length === 0) break
      // store 가 processing 으로 잡은 건 = 더 이상 취소 대상이 아니다 (cancelPending 은 유효 lease 를 건드리지 않는다)
      for (const lease of leases) options.observer?.started(lease.delivery.id)
      // 구독끼리 병렬, 한 구독 안은 순서대로 (410 · 해제 뒤의 시도는 전송 직전 검사에서 멈춘다)
      const bySubscription = new Map<string, Lease[]>()
      for (const lease of leases) {
        const list = bySubscription.get(lease.delivery.subscriptionId)
        if (list) list.push(lease)
        else bySubscription.set(lease.delivery.subscriptionId, [lease])
      }
      await Promise.all(
        [...bySubscription.values()].map(async (list) => {
          for (const lease of list) await process(lease).catch((error) => report(`delivery ${lease.delivery.id} failed`, error))
        }),
      )
      if (stopped) break
    }
    if (now() - lastPurge >= PURGE_EVERY_MS) {
      lastPurge = now()
      await store.purge(now(), { retentionMs: RETENTION_MS, dedupWindowMs: Math.max(RETENTION_MS, retry.maxAgeMs) })
    }
  }

  function tick(): Promise<void> {
    if (running) {
      again = true
      return running
    }
    running = (async () => {
      try {
        do {
          again = false
          await once().catch((error) => report("delivery worker tick failed", error))
        } while (again && !stopped)
      } finally {
        running = undefined
      }
    })()
    return running
  }

  return {
    tick,
    notify() {
      if (!stopped && timer !== undefined) void tick()
    },
    start() {
      if (timer !== undefined || stopped) return
      timer = setInterval(() => void tick(), intervalMs)
      timer.unref?.()
      void tick()
    },
    async stop() {
      stopped = true
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
      await running
    },
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
      timer.unref?.()
    }),
  ]).finally(() => clearTimeout(timer))
}
