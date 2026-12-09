import { SdkError, SdkErrorCode } from "@modelcontextprotocol/server"
import { AbortReason, isAbortReason } from "../errors.ts"

export interface CommandSignal {
  signal: AbortSignal
  /** 핸들러가 끝나면 부른다. 이후의 abort (응답을 쓴 뒤의 연결 정리) 는 signal 에 전하지 않는다 */
  dispose(): void
}

/**
 * SDK 의 요청 signal → 명령어 ctx.signal (specs/mext.md §4 ctx.signal). reason 을 AbortReason 으로 맞춘다.
 * mext 가 직접 abort 한 것 (연결 끊김 · 서버 종료) 은 이미 AbortReason 이라 그대로 두고, SDK 가 만드는 것만 바꾼다:
 *   notifications/cancelled = params.reason (문자열 · 없으면 기본 AbortError) → cancelled
 *   연결 종료 = SdkError ConnectionClosed → HTTP 는 요청 signal (original) 에 mext 가 준 AbortReason, 그 밖 (stdio close · EOF 상한) 은 shutdown
 * 그 밖의 값 (InputRequiredSignal 등) 은 그대로 둔다
 */
export function commandSignal(source: AbortSignal, original?: AbortSignal): CommandSignal {
  const convert = (reason: unknown): unknown => {
    if (isAbortReason(reason)) return reason
    if (reason instanceof SdkError && reason.code === SdkErrorCode.ConnectionClosed) {
      return original?.aborted && isAbortReason(original.reason) ? original.reason : new AbortReason("shutdown")
    }
    if (typeof reason === "string" && reason !== "") return new AbortReason("cancelled", reason)
    if (reason instanceof DOMException && reason.name === "AbortError") return new AbortReason("cancelled")
    return reason
  }
  const controller = new AbortController()
  if (source.aborted) {
    controller.abort(convert(source.reason))
    return { signal: controller.signal, dispose() {} }
  }
  const forward = (): void => controller.abort(convert(source.reason))
  source.addEventListener("abort", forward, { once: true })
  return { signal: controller.signal, dispose: () => source.removeEventListener("abort", forward) }
}
