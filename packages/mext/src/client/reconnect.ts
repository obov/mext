import type { CallError } from "./typed.ts"
import type { ReconnectOptions, ReconnectStatus, ReconnectTarget, SubscriptionEnd } from "./types.ts"

/**
 * 구독 선택적 재연결 (specs/client.md §2.4 reconnect). 옵션 해석 · 검증.
 * 백오프 · 재구독 루프는 typed.ts 의 subscribe 가 이 설정으로 돈다
 */

/** setTimeout 상한. 넘으면 타이머가 1ms 로 바뀐다 */
export const MAX_TIMER_MS = 2 ** 31 - 1

export interface ResolvedReconnect {
  initialDelayMs: number
  maxDelayMs: number
  multiplier: number
  jitter: boolean
  maxAttempts: number
  shouldRetry: ((error: CallError) => boolean) | undefined
  target: ReconnectOptions["target"]
  onResubscribe: ReconnectOptions["onResubscribe"]
  onStatus: ((status: ReconnectStatus) => void) | undefined
}

export const RECONNECT_DEFAULTS = { initialDelayMs: 500, maxDelayMs: 30_000, multiplier: 2, jitter: true, maxAttempts: Infinity } as const

const isTimerMs = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= MAX_TIMER_MS

/** reconnect 옵션 → 기본값을 채운 설정. 미지정 · false = undefined (재연결 없음). 무효 = TypeError (요청 전) */
export function resolveReconnect(input: unknown): ResolvedReconnect | undefined {
  if (input === undefined || input === false) return undefined
  if (input !== true && (typeof input !== "object" || input === null || Array.isArray(input))) {
    throw new TypeError("reconnect must be a boolean or an options object.")
  }
  const o = (input === true ? {} : input) as Record<string, unknown>
  const initialDelayMs = o.initialDelayMs ?? RECONNECT_DEFAULTS.initialDelayMs
  const maxDelayMs = o.maxDelayMs ?? RECONNECT_DEFAULTS.maxDelayMs
  const multiplier = o.multiplier ?? RECONNECT_DEFAULTS.multiplier
  const jitter = o.jitter ?? RECONNECT_DEFAULTS.jitter
  const maxAttempts = o.maxAttempts ?? RECONNECT_DEFAULTS.maxAttempts
  if (!isTimerMs(initialDelayMs)) throw new TypeError(`reconnect.initialDelayMs must be a positive number up to ${MAX_TIMER_MS}.`)
  if (!isTimerMs(maxDelayMs) || maxDelayMs < initialDelayMs) {
    throw new TypeError(`reconnect.maxDelayMs must be a positive number up to ${MAX_TIMER_MS} and at least initialDelayMs.`)
  }
  if (typeof multiplier !== "number" || !Number.isFinite(multiplier) || multiplier < 1) throw new TypeError("reconnect.multiplier must be a finite number >= 1.")
  if (typeof jitter !== "boolean") throw new TypeError("reconnect.jitter must be a boolean.")
  if (typeof maxAttempts !== "number" || !(maxAttempts === Infinity || (Number.isInteger(maxAttempts) && maxAttempts >= 0))) {
    throw new TypeError("reconnect.maxAttempts must be a non-negative integer or Infinity.")
  }
  for (const key of ["shouldRetry", "target", "onResubscribe", "onStatus"] as const) {
    if (o[key] !== undefined && typeof o[key] !== "function") throw new TypeError(`reconnect.${key} must be a function.`)
  }
  return {
    initialDelayMs,
    maxDelayMs,
    multiplier,
    jitter,
    maxAttempts,
    shouldRetry: o.shouldRetry as ResolvedReconnect["shouldRetry"],
    target: o.target as ResolvedReconnect["target"],
    onResubscribe: o.onResubscribe as ResolvedReconnect["onResubscribe"],
    onStatus: o.onStatus as ResolvedReconnect["onStatus"],
  }
}

/* 재구독 루프 */

/** 스트림 하나. ack 를 받은 뒤의 모양 (typed.ts 가 remote.listen 결과로 만든다) */
export interface ReconnectStream {
  readonly resources: string[]
  readonly lastActivityAt: number
  /** 종료 (reject 하지 않는다). error 는 CallError 로 정규화된 값 */
  readonly done: Promise<SubscriptionEnd>
  close(): void
}

export interface ReconnectDeps {
  rc: ResolvedReconnect
  /** 재구독 시도 1회 = 처음 URI 전체 요청. ack 전 실패 = reject. signal = 이 시도 취소용, target = 이 시도의 덮어쓰기 */
  open(target: ReconnectTarget | undefined, signal: AbortSignal): Promise<ReconnectStream>
  /** 시도 실패 값 → CallError */
  toCallError(error: unknown): CallError
  /** target 예외 → CallError (REMOTE_ERROR, details.reconnect.phase "target", cause = 던진 값) */
  targetError(cause: unknown): CallError
  random?: () => number
}

export interface ReconnectSession {
  readonly resources: string[]
  readonly lastActivityAt: number
  readonly closed: Promise<SubscriptionEnd>
  close(): void
}

/** attempt 번째 시도 전 대기 (ms). equal jitter = 50~100% */
export function backoffDelay(rc: Pick<ResolvedReconnect, "initialDelayMs" | "maxDelayMs" | "multiplier" | "jitter">, attempt: number, random: () => number = Math.random): number {
  const base = Math.min(rc.maxDelayMs, rc.initialDelayMs * rc.multiplier ** (attempt - 1))
  return rc.jitter ? base * (0.5 + 0.5 * random()) : base
}

/** 기본 재시도 규칙: REMOTE_ERROR 중 details.transport 가 있는 것 (http 는 408 · 429 · 5xx 만) */
export function defaultShouldRetry(error: CallError): boolean {
  if (error.code !== "REMOTE_ERROR") return false
  const transport = error.details.transport
  if (typeof transport !== "object" || transport === null) return false
  const { kind, status } = transport as { kind?: unknown; status?: unknown }
  if (kind !== "http") return true
  return typeof status === "number" && (status === 408 || status === 429 || status >= 500)
}

/** 첫 ack 를 받은 스트림에서 시작하는 재구독 루프. closed = 최종 종료만 */
export function runReconnect(first: ReconnectStream, deps: ReconnectDeps): ReconnectSession {
  const { rc } = deps
  const random = deps.random ?? Math.random
  let current = first
  let finished = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let wake: (() => void) | undefined
  let attemptCtrl: AbortController | undefined
  let resolveClosed!: (end: SubscriptionEnd) => void
  const closed = new Promise<SubscriptionEnd>((resolve) => (resolveClosed = resolve))

  const finish = (end: SubscriptionEnd): void => {
    if (finished) return
    finished = true
    clearTimeout(timer)
    wake?.()
    attemptCtrl?.abort()
    current.close()
    resolveClosed(end)
  }

  /** 콜백 예외는 스트림 · 재연결에 영향 없음. 종료 뒤에는 부르지 않는다 */
  const emit = (fn: () => void): void => {
    if (finished) return
    try {
      fn()
    } catch {
      // 호출 코드 콜백의 예외는 삼킨다
    }
  }

  const retryable = (end: SubscriptionEnd): boolean => {
    if (end.reason === "server") return true
    if (end.reason !== "error") return false
    if (rc.shouldRetry === undefined) return defaultShouldRetry(end.error)
    try {
      return rc.shouldRetry(end.error) === true
    } catch {
      return false
    }
  }

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      wake = resolve
      timer = setTimeout(resolve, ms)
    })

  const run = async (): Promise<void> => {
    for (;;) {
      let end = await current.done
      if (finished) return
      if (end.reason === "client") return finish(end)
      if (current.resources.length === 0) return finish({ reason: "server" })
      // 이 끊김 뒤 재구독 시도. attempt = 이번 시도 번호 (ack 성공 시 초기화)
      for (let attempt = 1; ; attempt++) {
        if (!retryable(end) || attempt > rc.maxAttempts) return finish(end)
        const delayMs = backoffDelay(rc, attempt, random)
        const cause = end
        emit(() => rc.onStatus?.({ state: "reconnecting", attempt, delayMs, cause }))
        await sleep(delayMs)
        if (finished) return
        let target: ReconnectTarget | undefined
        if (rc.target) {
          try {
            target = await rc.target({ attempt })
          } catch (cause) {
            if (finished) return
            return finish({ reason: "error", error: deps.targetError(cause) })
          }
          if (finished) return
        }
        const ctrl = new AbortController()
        attemptCtrl = ctrl
        let next: ReconnectStream
        try {
          next = await deps.open(target, ctrl.signal)
        } catch (error) {
          if (finished) return
          end = { reason: "error", error: deps.toCallError(error) }
          continue
        }
        if (finished) {
          next.close()
          return
        }
        current = next
        emit(() => rc.onStatus?.({ state: "connected" }))
        emit(() => rc.onResubscribe?.({ resources: [...next.resources], attempt }))
        break
      }
    }
  }
  void run()

  return {
    get resources() {
      return current.resources
    },
    get lastActivityAt() {
      return current.lastActivityAt
    },
    closed,
    close: () => finish({ reason: "client" }),
  }
}
