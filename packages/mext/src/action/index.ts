import { CallError, isCallError, type MextClient } from "../client/typed.ts"
import type { AnyCommands, CallOptions, CommandMap, InputAnswer, InputRequestInfo, ProgressUpdate, TaskStatus } from "../client/types.ts"

/**
 * UI 코어 (specs/http.md §12): 명령어 하나의 호출 상태 기계. 프레임워크 무의존, 입력 = 어떤 MextClient 든 (MCP · HTTP 모드).
 * 상태 = 화면 표시용. 권한 · 승인 판정은 서버. 이 모듈은 브라우저 번들에 들어간다: Node 내장 모듈 · Zod · MCP SDK · react import 금지
 */

export type ActionStatus = "idle" | "running" | "needsApproval" | "needsInput" | "error" | "done"

export interface ActionSnapshot<I = Record<string, unknown>, O = unknown> {
  readonly status: ActionStatus
  /** 마지막 run 입력 */
  readonly input?: I
  /** running 중 마지막 진행률 */
  readonly progress?: ProgressUpdate
  /** needsApproval. client = APPROVAL_REQUIRED unconfirmed (확인 표시를 실어 다시 호출), ask = kind confirm 입력 요청 */
  readonly approval?: { readonly via: "client" | "ask"; readonly message?: string }
  /** needsInput (form · url 입력 요청) */
  readonly request?: InputRequestInfo
  /** done */
  readonly value?: O
  /** error. APPROVAL_REQUIRED human_required 포함 (확인으로 풀 수 없다) */
  readonly error?: CallError
  /** task 로 실행 중일 때 마지막 상태 (MCP 모드) */
  readonly task?: TaskStatus
}

/** run 옵션. confirmed = 사람이 미리 확인했다 (manifest requiresConfirmation 으로 확인 창을 먼저 띄운 뒤만) */
export type ActionRunOptions = Pick<CallOptions, "confirmed" | "onContent">

/** 메서드 = 분리해서 넘겨도 되는 함수 (onClick={action.confirm}) */
export interface Action<I = Record<string, unknown>, O = unknown> {
  readonly id: string
  /** 불변 스냅샷. 바뀔 때만 새 객체 (useSyncExternalStore 호환) */
  getSnapshot: () => ActionSnapshot<I, O>
  /** 변경 알림 등록. 반환 = 해제 함수 */
  subscribe: (listener: () => void) => () => void
  /** 호출. 거부하지 않는다 (결과 · 오류 = 상태). running 중 = 이전 호출 취소 후 새 호출. 반환 = 이 호출이 끝나거나 멈출 때 */
  run: (...args: {} extends I ? [input?: I, options?: ActionRunOptions] : [input: I, options?: ActionRunOptions]) => Promise<void>
  /** needsApproval → running (client = 확인 표시를 실어 다시 호출, ask = 확인 요청 승인). 그 외 상태 = 무시 */
  confirm: () => void
  /** needsInput → running (입력 요청의 답). 그 외 상태 = 무시 */
  answer: (answer: InputAnswer) => void
  /** running · needsApproval · needsInput → idle (요청 취소). 그 외 상태 = 무시 */
  cancel: () => void
  /** done · error → idle. 그 외 상태 = 무시 */
  reset: () => void
}

const IDLE: ActionSnapshot<never, never> = Object.freeze({ status: "idle" })

export function createAction<C extends CommandMap<C> = AnyCommands, K extends keyof C & string = keyof C & string>(
  client: MextClient<C>,
  id: K,
): Action<C[K]["input"], C[K]["output"]> {
  type I = C[K]["input"]
  type O = C[K]["output"]
  type Snapshot = ActionSnapshot<I, O>

  let snapshot: Snapshot = IDLE
  const listeners = new Set<() => void>()
  /** 현재 호출 (마지막 호출만 반영) */
  let current: AbortController | undefined
  /** 마지막 run 옵션 (client 방식 확인 = 같은 옵션 + confirmed) */
  let lastOptions: ActionRunOptions = {}
  /** needsApproval (ask) · needsInput 의 대기 중인 답 */
  let pending: ((answer: InputAnswer) => void) | undefined

  const set = (next: Omit<Snapshot, "input"> & { input?: I }): void => {
    snapshot = next === IDLE ? IDLE : (Object.freeze({ ...next }) as Snapshot)
    for (const listener of [...listeners]) listener()
  }
  const settlePending = (answer: InputAnswer): void => {
    const resolve = pending
    pending = undefined
    resolve?.(answer)
  }

  const start = async (input: I | undefined, options: ActionRunOptions): Promise<void> => {
    current?.abort()
    settlePending({ action: "cancel" })
    const controller = new AbortController()
    current = controller
    lastOptions = options
    const live = (): boolean => current === controller
    const base = { ...(input !== undefined ? { input } : {}) }
    set({ status: "running", ...base })
    try {
      const value = (await client.call(id, (input ?? {}) as never, {
        ...options,
        signal: controller.signal,
        onProgress: (progress) => {
          if (live() && snapshot.status === "running") set({ ...snapshot, progress })
        },
        onTask: (task) => {
          if (live()) set({ ...snapshot, task })
        },
        onInput: (request) =>
          new Promise<InputAnswer>((resolve) => {
            if (!live()) return resolve({ action: "cancel" })
            settlePending({ action: "cancel" })
            pending = resolve
            const task = snapshot.task ? { task: snapshot.task } : {}
            if (request.kind === "confirm") set({ status: "needsApproval", ...base, ...task, approval: { via: "ask", message: request.message } })
            else set({ status: "needsInput", ...base, ...task, request })
          }),
      } as CallOptions)) as O
      if (live()) {
        current = undefined
        set({ status: "done", ...base, value })
      }
    } catch (error) {
      if (!live()) return
      current = undefined
      if (isCallError(error, "APPROVAL_REQUIRED") && error.details.reason === "unconfirmed") {
        set({ status: "needsApproval", ...base, approval: { via: "client" } })
        return
      }
      if (isCallError(error)) {
        set({ status: "error", ...base, error })
        return
      }
      // 호출 코드 콜백 · 네트워크 밖 예외 (CallError 아님) 도 상태로 (거부하지 않는다)
      const message = error instanceof Error ? error.message : "Unexpected error"
      set({ status: "error", ...base, error: new CallError({ code: "UNEXPECTED_ERROR", message }, id, { cause: error }) })
    }
  }

  return {
    id,
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    run: ((input?: I, options: ActionRunOptions = {}) => start(input, options)) as Action<I, O>["run"],
    confirm: () => {
      if (snapshot.status !== "needsApproval") return
      if (snapshot.approval?.via === "client") {
        void start(snapshot.input, { ...lastOptions, confirmed: true })
        return
      }
      const { approval: _a, ...rest } = snapshot
      set({ ...rest, status: "running" })
      settlePending({ action: "accept", content: { confirm: true } })
    },
    answer: (answer) => {
      if (snapshot.status !== "needsInput") return
      const { request: _r, ...rest } = snapshot
      set({ ...rest, status: "running" })
      settlePending(answer)
    },
    cancel: () => {
      if (snapshot.status !== "running" && snapshot.status !== "needsApproval" && snapshot.status !== "needsInput") return
      const controller = current
      current = undefined
      controller?.abort()
      settlePending({ action: "cancel" })
      set(IDLE)
    },
    reset: () => {
      if (snapshot.status === "done" || snapshot.status === "error") set(IDLE)
    },
  }
}
