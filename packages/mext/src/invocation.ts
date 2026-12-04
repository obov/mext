import type { CommandContext } from "./command.ts"
import type { Registry } from "./registry.ts"

/**
 * 실행 중인 호출의 내부 맥락. invoke 가 ctx 마다 기록하고 mext 내장 명령어 (feedback, specs/feedback.md) 만 읽는다.
 * 사용자 명령어의 ctx 에는 드러나지 않는다 (WeakMap)
 */
export interface Invocation {
  /** 전체 Registry (노출 판정 전, 자원 · 프롬프트 포함) */
  registry: Registry
  /** 이 호출자에게 보이는 Registry (expose 적용) */
  view: Registry
  /** 요청 traceparent 의 traceId. 없음 = 없음 */
  traceId?: string
}

const invocations = new WeakMap<CommandContext, Invocation>()

export function recordInvocation(ctx: CommandContext, invocation: Invocation): void {
  invocations.set(ctx, invocation)
}

export function invocationOf(ctx: CommandContext): Invocation | undefined {
  return invocations.get(ctx)
}

/** traceparent ("00-<traceId 32 hex>-<parent 16 hex>-<flags>") 의 traceId */
export function traceIdOf(carrier: Record<string, unknown> | undefined): string | undefined {
  const value = carrier?.traceparent
  if (typeof value !== "string") return undefined
  const match = /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}/.exec(value)
  return match && !/^0+$/.test(match[1]!) ? match[1] : undefined
}
