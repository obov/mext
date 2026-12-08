import type { ApprovalSignal } from "./approval.ts"
import { callerOf, type BuiltinSurface, type ReportedClient, type Surface } from "./caller.ts"
import type { Command } from "./command.ts"
import { isDeclaredError, isMextError } from "./errors.ts"
import type { TraceIds, Transport } from "./instrumentation.ts"
import type { Actor, Principal } from "./principal.ts"
import type { RegisteredCommand } from "./registry.ts"

/**
 * 감사 (spec §11.1). invoke 경계에서 호출 1건 = AuditEvent 1건을 config.audit.sink 로 넘긴다.
 * mext 는 저장소에 의존하지 않는다. sink 미설정 = startAudit 가 undefined (이벤트 · 측정 없음).
 * span (§11) 과 달리 표본이 아니다: 대상 명령어의 모든 호출을 sink 에 넘긴다
 */

/** mext.config.ts 의 audit */
export interface AuditConfig {
  /** 이벤트 1건 전달. 응답 전에 await 한다. 예외 = onerror (응답 불변) */
  sink: (event: AuditEvent) => unknown
  /** readOnly 명령어도 기록. 기본 false = 변경 명령어만 */
  includeReadOnly?: boolean
  /**
   * expose (§4) 로 숨긴 명령어를 그 표면에서 호출하려 한 시도도 기록 (outcome "hidden", 입력 없음). 기본 false.
   * 호출자가 받는 응답은 기록 여부와 무관하게 없는 명령어와 같다. 실제로 없는 ID 는 기록하지 않는다
   */
  includeHidden?: boolean
  /** false = 입력을 기록하지 않는다. 기본 true (명령어 audit.input 으로 가림) */
  input?: boolean
  /** sink · 명령어 audit 함수 (target · summary · input) 의 예외 보고. 기본 stderr 1줄 */
  onerror?: (error: unknown) => void
}

/** hidden = expose 로 숨긴 명령어의 호출 시도 (includeHidden). 실행 · 권한 판정 전이라 denied 와 구분한다 */
export type AuditOutcome = "success" | "error" | "denied" | "hidden"

/** 대상. type · id 외 값 (버전 해시 등) 을 자유롭게 싣는다 */
export interface AuditTarget {
  type: string
  id?: string
  [key: string]: unknown
}

export interface AuditEvent {
  /** 정식 명령어 ID (별칭으로 호출해도) */
  command: string
  readOnly: boolean
  /** 시작 시각 (ISO 8601) */
  at: string
  /** 종료까지 (ms). task = 분리 실행 종료까지. hidden = 0 */
  durationMs: number
  /** ctx.caller.surface 와 같은 값: 서버가 정한 논리 표면 */
  surface: Surface
  /** 핸들러를 실행한 어댑터 */
  transport: Transport
  /** 서버 (auth · localPrincipal) 가 정한 행위자. 없음 = 미확정 */
  actor?: Actor
  /** 자가 신고 clientInfo. 검증되지 않은 값 */
  client?: ReportedClient
  /** scopes · claims · 토큰은 넣지 않는다 */
  principal: { id: string; kind: Principal["kind"] }
  outcome: AuditOutcome
  /** error · denied 의 code (MextError · CommandError code · EXECUTION_ERROR · INTERRUPTED) · message */
  error?: { code: string; message: string }
  /**
   * 승인 신호 (§4 승인). 승인 대상 명령어 (needsApproval · requiresConfirmation) 의 승인 판정까지 간 호출에만 있다.
   * 누가 · 어느 표면 = 이 이벤트의 actor · principal · surface
   */
  approval?: ApprovalSignal
  /** 검증된 입력 (명령어 audit.input 으로 가린 값). 입력 검증 전 거부 · hidden · 기록을 끈 경우 = 없음 */
  input?: unknown
  target?: AuditTarget
  summary?: string
  traceId?: string
  spanId?: string
  /** 분리 실행 (tasks 확장) 의 taskId */
  taskId?: string
  /** HTTP API 호출의 요청 경로 버전 (specs/http.md §13). /mcp · stdio · CLI = 없음 */
  apiVersion?: string
  /** 성공한 호출이 낸 이벤트 중 저장 (EventStore, §11.3) 에 실패한 eventId. 없음 = 실패 없음 */
  eventsNotPersisted?: string[]
}

/** 취소 (ctx.signal abort 후 예외) 의 error.code */
export const AUDIT_INTERRUPTED = "INTERRUPTED"

/** startAudit 의 입력 (InvokeOptions 의 부분) */
export interface AuditContext {
  audit?: AuditConfig
  principal: Principal
  transport?: Transport
  client?: ReportedClient
  /** W3C trace context carrier. span 이 없을 때 traceparent 의 traceId */
  traceContext?: Record<string, unknown>
  /** 어댑터 기본 표면 (InvokeOptions.surface) */
  surface?: BuiltinSurface
  /** HTTP API 요청 경로의 버전 */
  apiVersion?: string
}

/** 호출 1건의 기록. finish · skip 중 먼저 온 것만 적용 (이벤트는 많아야 1건) */
export interface AuditTrail {
  /** 입력 검증 통과. 명령어 audit 옵션 (target · summary) 을 쓸 수 있고, 가린 입력을 이 시점에 계산 */
  validated(command: Command, input: Record<string, unknown>): void
  /** span 의 traceId · spanId (observeCommand 가 넘긴다) */
  trace(ids: TraceIds | undefined): void
  /** 분리 실행 (task) */
  task(taskId: string | undefined): void
  /** 승인 판정 · 확인 결과 (마지막 값이 이벤트에 실린다) */
  approval(signal: ApprovalSignal): void
  /** 기록하지 않고 끝 (입력 검증 실패 · MRTR 입력 대기 라운드) */
  skip(): void
  /** 종료 → 이벤트 전달 (sink await). aborted = ctx.signal 취소 여부. 거부하지 않는다 */
  finish(result: { value: unknown } | { error: unknown }, aborted: boolean): Promise<void>
  /** 이벤트 저장 실패 (§11.3). 빈 목록 = 무시 */
  notPersisted(ids: readonly string[]): void
}

/**
 * 호출 1건의 감사 시작. sink 없음 · 대상 아님 (readOnly 인데 includeReadOnly 아님) = undefined.
 * entry.command 의 메타데이터만 쓴다 (lazy Registry = 모듈 import 전에도 호출 가능)
 */
export function startAudit(entry: RegisteredCommand, context: AuditContext): AuditTrail | undefined {
  const config = context.audit
  if (!config) return undefined
  const readOnly = entry.command.readOnly
  if (readOnly && config.includeReadOnly !== true) return undefined
  const at = new Date().toISOString()
  const started = performance.now()
  let done = false
  let command: Command | undefined
  let input: { value: unknown } | undefined
  let validatedInput: Record<string, unknown> = {}
  let trace: TraceIds | undefined
  let taskId: string | undefined
  let approval: ApprovalSignal | undefined
  let notPersisted: string[] = []
  return {
    validated(loaded, value) {
      command = loaded
      validatedInput = value
      const option = loaded.audit?.input
      if (config.input === false || option === false) return
      if (typeof option !== "function") input = { value }
      // input 함수 예외 = 입력 없이 기록 (가리지 않은 값으로 대체하지 않는다)
      else guarded(config, () => void (input = { value: option(value) }))
    },
    trace(ids) {
      trace = ids
    },
    task(id) {
      taskId = id
    },
    approval(signal) {
      approval = signal
    },
    skip() {
      done = true
    },
    notPersisted(ids) {
      notPersisted = [...notPersisted, ...ids]
    },
    async finish(result, aborted) {
      if (done) return
      done = true
      const value = "value" in result ? result.value : undefined
      const event: AuditEvent = {
        command: entry.id,
        readOnly,
        at,
        durationMs: Math.max(0, Math.round(performance.now() - started)),
        ...callerFields(context),
        ..."error" in result ? failure(result.error, aborted) : { outcome: "success" as const },
        ...(approval ? { approval } : {}),
        ...(input ? { input: input.value } : {}),
      }
      const options = command?.audit
      if (options?.target) {
        guarded(config, () => {
          const target = options.target!(validatedInput, value)
          if (isTarget(target)) event.target = target
        })
      }
      if (options?.summary !== undefined) {
        guarded(config, () => {
          const summary = typeof options.summary === "function" ? options.summary(validatedInput, value) : options.summary
          if (typeof summary === "string") event.summary = summary
        })
      }
      const ids = trace ?? traceparentIds(context.traceContext)
      if (ids?.traceId !== undefined) event.traceId = ids.traceId
      if (ids?.spanId !== undefined) event.spanId = ids.spanId
      if (taskId !== undefined) event.taskId = taskId
      if (notPersisted.length > 0) event.eventsNotPersisted = notPersisted
      await deliver(config, event)
    },
  }
}

/** 이벤트의 호출자 필드 (ctx.caller 와 같은 계산) · apiVersion */
export function callerFields(context: AuditContext): Pick<AuditEvent, "surface" | "transport" | "actor" | "client" | "principal" | "apiVersion"> {
  const caller = callerOf(context.principal, context.transport ?? "local", context.client, context.surface)
  return {
    surface: caller.surface,
    transport: caller.transport,
    ...(caller.actor !== undefined ? { actor: caller.actor } : {}),
    ...(caller.client !== undefined ? { client: caller.client } : {}),
    principal: { id: context.principal.id, kind: context.principal.kind },
    ...(context.apiVersion !== undefined ? { apiVersion: context.apiVersion } : {}),
  }
}

/**
 * expose 로 숨긴 명령어의 호출 시도 1건 (config.audit.includeHidden, spec §11.1). entry = 숨긴 명령어 (호출자가 판정해서 넘긴다).
 * 입력 · 오류 · target · summary 없음 (검증 전 입력에는 가림 규칙을 적용할 수 없다). readOnly 명령어도 기록한다.
 * sink 호출 = 다음 macrotask (응답 처리가 먼저 진행된다). 반환 = 전달 완료 (거부하지 않는다):
 * 응답 시간으로 숨긴 명령어가 드러나지 않게 MCP 어댑터는 기다리지 않고, 로컬 CLI 는 종료 전에 await 한다.
 * includeHidden 이 아니면 undefined (이벤트를 만들지 않는다)
 */
export function auditHidden(entry: RegisteredCommand, context: AuditContext): Promise<void> | undefined {
  const config = context.audit
  if (config?.includeHidden !== true) return undefined
  const event: AuditEvent = {
    command: entry.id,
    readOnly: entry.command.readOnly,
    at: new Date().toISOString(),
    durationMs: 0,
    ...callerFields(context),
    outcome: "hidden",
  }
  const ids = traceparentIds(context.traceContext)
  if (ids?.traceId !== undefined) event.traceId = ids.traceId
  return new Promise<void>((resolve) => setTimeout(() => resolve(deliver(config, event)), 0))
}

/**
 * sink 전달. sink 예외 정책 (spec §11.1 sink 실패, 결정): onerror 보고 후 삼킨다 = 응답 불변 (onCommandError 와 같은 원칙).
 * 감사는 실행 후 기록이라 여기서 실패해도 실행은 이미 끝났다. 정책은 이 함수 한 곳에 있다
 */
async function deliver(config: AuditConfig, event: AuditEvent): Promise<void> {
  try {
    await config.sink(event)
  } catch (error) {
    report(config, error)
  }
}

/** 명령어 audit 함수 (target · summary · input) 실행. 예외 = onerror, 그 필드 없이 계속 */
function guarded(config: AuditConfig, fn: () => void): void {
  try {
    fn()
  } catch (error) {
    report(config, error)
  }
}

function report(config: AuditConfig, error: unknown): void {
  try {
    ;(config.onerror ?? defaultOnError)(error)
  } catch {
    // 보고는 응답을 바꾸지 않는다
  }
}

function defaultOnError(error: unknown): void {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
  process.stderr.write(`mext: audit threw: ${message}\n`)
}

/**
 * 예외 → outcome · error. 거부 = PERMISSION_DENIED · INPUT_DECLINED · APPROVAL_REQUIRED · RATE_LIMITED. 그 외 = error:
 * 취소 후 예외 = INTERRUPTED, MextError · CommandError = 그 code, 나머지 = EXECUTION_ERROR (응답과 같은 code · message)
 */
function failure(error: unknown, aborted: boolean): Pick<AuditEvent, "outcome" | "error"> {
  if (isMextError(error, "PERMISSION_DENIED") || isMextError(error, "INPUT_DECLINED") || isMextError(error, "APPROVAL_REQUIRED") || isMextError(error, "RATE_LIMITED")) {
    return { outcome: "denied", error: { code: error.code, message: error.message } }
  }
  if (aborted) return { outcome: "error", error: { code: AUDIT_INTERRUPTED, message: "Cancelled before completion." } }
  if (isDeclaredError(error)) return { outcome: "error", error: { code: error.code, message: error.message } }
  return { outcome: "error", error: { code: "EXECUTION_ERROR", message: error instanceof Error ? error.message : String(error) } }
}

function isTarget(value: unknown): value is AuditTarget {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string"
}

/** traceparent ("00-<traceId 32 hex>-<parent 16 hex>-<flags>") 의 traceId. 호출 쪽 span 이라 spanId 는 쓰지 않는다 */
function traceparentIds(carrier: Record<string, unknown> | undefined): TraceIds | undefined {
  const value = carrier?.traceparent
  const match = typeof value === "string" ? /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}/.exec(value) : null
  return match && !/^0+$/.test(match[1]!) ? { traceId: match[1]! } : undefined
}

/** defineCommand 의 audit 형식 문제. 없으면 undefined */
export function commandAuditProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "audit must be an object ({ target, summary, input })"
  const a = value as Record<string, unknown>
  const unknown = Object.keys(a).filter((k) => k !== "target" && k !== "summary" && k !== "input")
  if (unknown.length > 0) return `unknown audit key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`
  if (a.target !== undefined && typeof a.target !== "function") return "audit.target must be a function"
  if (a.summary !== undefined && typeof a.summary !== "string" && typeof a.summary !== "function") {
    return "audit.summary must be a string or a function"
  }
  if (a.input !== undefined && typeof a.input !== "boolean" && typeof a.input !== "function") {
    return "audit.input must be false or a function"
  }
  return undefined
}

/** mext.config.ts 의 audit 형식 문제. 없으면 undefined */
export function auditConfigProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "audit must be an object ({ sink })"
  const a = value as Record<string, unknown>
  const unknown = Object.keys(a).filter((k) => !["sink", "includeReadOnly", "includeHidden", "input", "onerror"].includes(k))
  if (unknown.length > 0) return `unknown audit key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`
  if (typeof a.sink !== "function") return "audit.sink must be a function"
  if (a.includeReadOnly !== undefined && typeof a.includeReadOnly !== "boolean") return "audit.includeReadOnly must be a boolean"
  if (a.includeHidden !== undefined && typeof a.includeHidden !== "boolean") return "audit.includeHidden must be a boolean"
  if (a.input !== undefined && typeof a.input !== "boolean") return "audit.input must be a boolean"
  if (a.onerror !== undefined && typeof a.onerror !== "function") return "audit.onerror must be a function"
  return undefined
}
