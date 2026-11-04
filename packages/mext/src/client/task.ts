import {
  isRecord,
  RemoteTransportError,
  type CallToolOptions,
  type CallToolResult,
  type InputRequestObject,
  type InputResponses,
  type RemoteClient,
} from "../remote/client.ts"

/**
 * CLI 원격의 tasks 확장 (§12.6): tools/call 이 CreateTaskResult (resultType "task") 를 돌려주면 종료까지 tasks/get 폴링.
 * 간격 = 서버 pollIntervalMs (매 응답의 최신 값). 진행 표시 = statusMessage (바뀔 때만 onStatus).
 * input_required = 동기 MRTR 과 같은 입력 처리 (onInputRequired) → tasks/update. 답한 키는 다시 묻지 않는다
 * (실행 프로세스가 답을 읽기 전까지 tasks/get 이 같은 요청을 돌려준다).
 * completed = result (동기 tools/call 결과와 같은 형태) 반환. failed · cancelled = RemoteTaskError.
 * 종료 상태 전에 빠져나가면 (SIGINT · 입력 실패 · 연결 오류) tasks/cancel 1회 (best effort, 상한 cancelTimeoutMs) 후 원래 오류.
 *
 * 이 모듈은 고객 CLI 번들에 들어간다 (서버 SDK · Zod import 금지).
 */

/** pollIntervalMs 가 없거나 형식이 아닐 때 (서버 기본과 같은 값) */
export const DEFAULT_POLL_INTERVAL_MS = 2_000

/** 빠져나갈 때 보내는 tasks/cancel 의 상한 */
export const CANCEL_TIMEOUT_MS = 5_000

const TERMINAL = new Set(["completed", "failed", "cancelled"])

/** 종료 상태가 failed · cancelled (이 CLI 가 취소하지 않음). failed = error (TASK_LOST 같은 프로토콜 오류) */
export class RemoteTaskError extends Error {
  readonly taskId: string
  readonly status: string
  readonly error: Record<string, unknown> | undefined
  constructor(message: string, taskId: string, status: string, error?: Record<string, unknown>) {
    super(message)
    this.name = "RemoteTaskError"
    this.taskId = taskId
    this.status = status
    this.error = error
  }
}

export interface AwaitTaskOptions {
  client: RemoteClient
  /** 요청 래퍼 (401 refresh 1회 규칙 등). signal = 실행 중단 신호 (SIGINT) */
  call<T>(fn: (options: { signal: AbortSignal }) => Promise<T>): Promise<T>
  /** 실행 중단 신호. abort = tasks/cancel 후 abort reason throw */
  signal: AbortSignal
  /** input_required 처리 (동기 MRTR 과 같은 handler) */
  onInputRequired: NonNullable<CallToolOptions["onInputRequired"]>
  /** statusMessage 가 바뀔 때 */
  onStatus?: (message: string) => void
  /** 빠져나갈 때 tasks/cancel 상한 (기본 CANCEL_TIMEOUT_MS) */
  cancelTimeoutMs?: number
}

/** tools/call 결과가 CreateTaskResult 인지 */
export function isTaskResult(result: CallToolResult): result is CallToolResult & { taskId: string } {
  return result.resultType === "task" && typeof result.taskId === "string"
}

/** CreateTaskResult → 종료까지 폴링 → completed 의 result */
export async function awaitTask(created: CallToolResult & { taskId: string }, options: AwaitTaskOptions): Promise<CallToolResult> {
  const { client, signal } = options
  const { taskId } = created
  let terminal = false
  try {
    const answered = new Set<string>()
    let lastMessage: string | undefined
    let view: Record<string, unknown> = created
    let round = 0
    for (;;) {
      const status = typeof view.status === "string" ? view.status : "working"
      if (typeof view.statusMessage === "string" && view.statusMessage !== lastMessage) {
        lastMessage = view.statusMessage
        if (lastMessage !== "") options.onStatus?.(lastMessage)
      }
      if (TERMINAL.has(status)) {
        terminal = true
        return terminalResult(taskId, status, view)
      }
      if (status === "input_required" && isRecord(view.inputRequests)) {
        const pending: Record<string, InputRequestObject> = {}
        for (const [key, request] of Object.entries(view.inputRequests)) {
          if (!answered.has(key) && isRecord(request)) pending[key] = request as unknown as InputRequestObject
        }
        if (Object.keys(pending).length > 0) {
          const responses: InputResponses = await options.onInputRequired({ inputRequests: pending }, round++)
          for (const key of Object.keys(pending)) answered.add(key)
          await options.call((o) => client.updateTask(taskId, responses, o))
          view = await options.call((o) => client.getTask(taskId, o))
          continue
        }
      }
      await sleep(pollInterval(view), signal)
      view = await options.call((o) => client.getTask(taskId, o))
    }
  } catch (error) {
    if (!terminal) await cancelQuietly(client, taskId, options.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS)
    if (signal.aborted) throw signal.reason
    throw error
  }
}

/** D4: 진행 표시 = statusMessage 그대로 stderr 한 줄 (동기 formatProgress 의 [p/t] 는 숫자가 없어 쓰지 않는다) */
export function formatTaskStatus(message: string): string {
  return `${message}\n`
}

function terminalResult(taskId: string, status: string, view: Record<string, unknown>): CallToolResult {
  if (status === "completed") {
    if (!isRecord(view.result)) throw new RemoteTransportError(`Task ${taskId} completed without a result.`)
    return view.result as CallToolResult
  }
  if (status === "failed") {
    const error = isRecord(view.error) ? view.error : undefined
    const message = typeof error?.message === "string" ? error.message : `Task ${taskId} failed.`
    throw new RemoteTaskError(message, taskId, status, error)
  }
  throw new RemoteTaskError(`Task ${taskId} was cancelled.`, taskId, status)
}

function pollInterval(view: Record<string, unknown>): number {
  const ms = view.pollIntervalMs
  return typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_POLL_INTERVAL_MS
}

/** 중단 신호 (SIGINT) 와 무관한 별도 signal 로 1회. 실패는 무시 (원래 오류가 우선) */
async function cancelQuietly(client: RemoteClient, taskId: string, timeoutMs: number): Promise<void> {
  try {
    await client.cancelTask(taskId, { signal: AbortSignal.timeout(timeoutMs) })
  } catch {
    // 이미 종료 · 만료 · 연결 실패 = 무시
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}
