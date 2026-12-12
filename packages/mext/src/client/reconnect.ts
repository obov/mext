import type { CallError } from "./typed.ts"
import type { ReconnectOptions, ReconnectStatus } from "./types.ts"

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
