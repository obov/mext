import * as z from "zod"
import { publicUrlFromOrigin } from "./public-url.ts"
import {
  approvalDigest,
  approvalModeOf,
  approvalStore,
  dropApprovalRequest,
  openApprovalRequest,
  restoreGrant,
  takeDenied,
  takeGrant,
  type ApprovalConfig,
  type ApprovalUrlConfig,
  type ConsumedGrant,
} from "./approval.ts"
import { splitResult, type ContentBlock } from "./content.ts"
import { auditHidden, startAudit, type AuditConfig, type AuditTrail } from "./audit.ts"
import { startEvents, type EventBuffer, type EventsConfig, type MextEvent } from "./events.ts"
import type { EventDef } from "./events/define.ts"
import { callerOf, surfaceOf, type BuiltinSurface, type ReportedClient } from "./caller.ts"
import type { Ask, AskRequest, Command, CommandContext, InputSchema, MextApp, ProgressUpdate } from "./command.ts"
import { approvalRequired, attachErrorExtras, inputDeclined, isCommandError, isMextError, MextError, type ArgumentIssue } from "./errors.ts"
import { feedbackRuntime, isFeedbackCommand } from "./feedback.ts"
import { exposedRegistry } from "./expose.ts"
import { observeCommand, reportCommandError, type Instrumentation, type Transport } from "./instrumentation.ts"
import { findCommand } from "./lookup.ts"
import { recordInvocation, traceIdOf } from "./invocation.ts"
import { hasScope, type Principal } from "./principal.ts"
import { loadCommand, resolveCommand, type JsonSchema, type RegisteredCommand, type Registry } from "./registry.ts"
import type { SettingsValues } from "./settings.ts"
import type { MextState } from "./state.ts"

/** 어댑터가 주입하는 ctx.ask 구현. command = 정식 ID */
export type AskHandler = (request: AskHandlerRequest) => Promise<unknown>

export type AskHandlerRequest =
  | { command: string; kind: "confirm"; message: string }
  | { command: string; kind: "input"; message: string; schema: InputSchema; requestedSchema: JsonSchema }
  | { command: string; kind: "url"; message: string; url: string }

export interface InvokeOptions {
  principal: Principal
  /**
   * ctx.publicUrl 의 origin (정규화된 문자열, "https://api.example.com"). 어댑터가 정한다: HTTP 요청 = 실효 공개 URL,
   * stdio · 로컬 CLI = server.publicUrl (없으면 생략). 승인 페이지 (approval.url.page 두 번째 인자) 도 같은 값
   */
  publicUrl?: string
  /** 기본 = abort 되지 않는 signal */
  signal?: AbortSignal
  /** 기본 = 무시 */
  progress?: (update: ProgressUpdate) => void
  /** 기본 = ctx.ask 호출 시 INPUT_UNAVAILABLE */
  ask?: AskHandler
  app?: MextApp
  /** readOnly 명령어만 허용 (split 의 query 도구). 그 외 = PERMISSION_DENIED */
  readOnly?: boolean
  /**
   * MCP dispatcher 도구 (execute · query · mutate) 로 부른 호출이면 그 도구 이름.
   * 별도 도구 명령어 (tool: "standalone", §12.2) = UNKNOWN_COMMAND (감사 없음). 없음 = 거부하지 않는다 (명령어별 도구 · CLI · HTTP API)
   */
  via?: string
  /**
   * 응답을 기다리게 하지 않을 작업 (숨긴 명령어 호출 시도의 감사 전달, §11.1) 을 넘겨받는다. MCP 어댑터 = waitUntil 또는 그대로 둠.
   * 없음 = invoke 가 끝까지 기다린다 (로컬 실행: 프로세스가 곧 끝난다)
   */
  background?: (work: Promise<void>) => void
  /** loadInstrumentation 결과. onCommandError · mext.command span. 기본 = 없음 */
  instrumentation?: Instrumentation
  /** 실행 어댑터 (onCommandError · span 속성 · ctx.caller.transport · 기본 표면). 기본 "local" */
  transport?: Transport
  /** 클라이언트가 신고한 clientInfo (ctx.caller.client). 자가 신고 값. 기본 = 없음 */
  client?: ReportedClient
  /** W3C trace context carrier (MCP params._meta 의 traceparent · tracestate). span 의 부모 */
  traceContext?: Record<string, unknown>
  /** ctx.resourceUpdated (§12.5). 기본 = no-op */
  resourceUpdated?: (uri: string) => Promise<void>
  /** ctx.settings (specs/extensions.md §3.3 com.openai/settings). 기본 = {} */
  settings?: () => Promise<SettingsValues>
  /**
   * tasks 확장 (§12.6). 입력 검증 · 권한 · 승인 (§4) 통과 후 execute 직전에 호출.
   * 반환 = 분리 실행: invoke 는 handle 로 바로 resolve, execute 는 반환된 signal · ask · progress 로 계속 실행 후 settle.
   * undefined = 동기 실행 (지금과 같음). span · onCommandError 는 분리 실행 전체를 덮는다
   */
  detach?: (entry: RegisteredCommand) => Promise<DetachedExecution | undefined>
  /** 감사 (config.audit, §11.1). 없음 = 이벤트 없음 */
  audit?: AuditConfig
  /** 이벤트 (config.events, §11.2). 없음 = ctx.emit 은 검사만 하고 전달하지 않는다 */
  events?: EventsConfig
  /** 이벤트 저장 (§11.3 MCP Events 수집 경로, 서버가 넘긴다). 예외 = 저장 실패 (결과 불변, onerror · 감사 · OTel) */
  persistEvent?: (event: MextEvent) => Promise<void>
  /** 승인의 표면별 확인 방식 (config.approval, §4 승인). 없음 = 모든 표면 ask */
  approval?: ApprovalConfig
  /** config.state (§12.1). URL 승인 (approval "url") 의 요청 · grant 저장소. 기본 = 없음 */
  state?: MextState
  /**
   * 요청에 확인 표시가 실려 있음 (MCP params._meta["dev.mext/approval"] = { confirmed: true }). 클라이언트가 실은 값이다:
   * client 방식 표면 + 서버가 정한 행위자 human 일 때만 인정한다. 기본 false
   */
  confirmed?: boolean
  /**
   * 이 호출이 입력 대기로 끝났는지 (MRTR 라운드: 답 없는 ctx.ask 가 있어 결과를 버리고 InputRequiredResult 를 돌려준다).
   * true = 감사 이벤트 없음 (답을 받아 끝난 라운드가 1건)
   */
  pendingInput?: () => boolean
  /** 어댑터 기본 표면 (principal.surface 가 없을 때). 기본 = transport 의 기본 (local cli · http mcp · stdio stdio). HTTP API = "http" */
  surface?: BuiltinSurface
  /** HTTP API 요청 경로의 버전 (specs/http.md §13). 감사 이벤트 apiVersion · span 속성 mext.api.version. 기본 = 없음 */
  apiVersion?: string
  /**
   * 입력 검증 직전의 어댑터 단계 (HTTP API: 요청 형식 오류 · 이전 버전 입력 검증 · up 체인, specs/http.md §7).
   * 반환 = 검증할 입력. 예외 = 그대로 전파. expose · scopes 판정이 먼저, 감사 이벤트 없음 (입력 검증 실패와 같다)
   */
  prepareInput?: (rawInput: unknown, command: Command) => Promise<unknown>
}

/** detach 의 반환. execute 의 ctx 를 요청과 분리한다 (R2: 응답 종료 ≠ 취소) */
export interface DetachedExecution {
  /** invoke 결과의 detached (MCP = CreateTaskResult) */
  handle: unknown
  /** 감사 이벤트의 taskId (§11.1) */
  taskId?: string
  signal: AbortSignal
  ask: AskHandler
  progress: (update: ProgressUpdate) => void
  /** execute 종료. 값 = output 검증 후, 예외 = onCommandError 보고 후. 거부하지 않는다 */
  settle(outcome: { value: unknown; content?: ContentBlock[] } | { error: unknown }): Promise<void>
}

export interface InvokeResult {
  /** 정식 ID (별칭으로 호출해도) */
  command: string
  value: unknown
  /** 결과 콘텐츠 (image · audio · resource_link, spec §4). 없으면 생략 */
  content?: ContentBlock[]
  /** detach 로 분리 실행됨: DetachedExecution.handle (value 는 undefined) */
  detached?: unknown
}

/**
 * 어댑터 공통 실행기: ID 해석 (별칭 포함. 주체의 표면에서 숨긴 명령어 = 없는 ID, §4 expose) → 권한 → (lazy 면 모듈 import) → Zod safeParse 1회 → 가드 (authorize, §4) → 승인 (needsApproval · requiresConfirmation, §4) → execute.
 * 실패는 MextError (UNKNOWN_COMMAND · PERMISSION_DENIED · INVALID_ARGUMENT · APPROVAL_REQUIRED · INPUT_UNAVAILABLE · INPUT_DECLINED).
 * 핸들러 예외는 그대로 전파 (instrumentation 있으면 onCommandError 보고 후).
 * instrumentation.otel 있으면 findCommand 뒤 전체를 `mext.command <id>` span 으로 감싼다.
 * options.audit 있으면 호출 1건 = 감사 이벤트 1건 (§11.1. UNKNOWN_COMMAND · 입력 검증 실패 · 입력 대기 라운드 제외).
 */
export async function invoke(
  registry: Registry,
  id: string,
  rawInput: unknown,
  options: InvokeOptions,
): Promise<InvokeResult> {
  try {
    return await invokeCommand(registry, id, rawInput, options)
  } catch (error) {
    attachFeedbackRef(registry, id, error, options)
    throw error
  }
}

/** 실패 영수증 코드 (specs/feedback.md §4). undefined = 영수증 없음 (사람의 거절 · 취소 · 입력 대기 · 내부 신호) */
const RECEIPT_CODES: ReadonlySet<string> = new Set(["UNKNOWN_COMMAND", "INVALID_ARGUMENT", "PERMISSION_DENIED", "APPROVAL_REQUIRED", "INPUT_UNAVAILABLE"])

/**
 * 오류 본문에 feedback: { command, ref } (specs/feedback.md §4). feedback 설정 · hints.errors · 호출자에게 feedback 명령어가 보일 때만.
 * feedback 명령어 자신의 오류 · INPUT_DECLINED · 취소 · 입력 대기 라운드 = 없음
 */
function attachFeedbackRef(registry: Registry, id: string, error: unknown, options: InvokeOptions): void {
  const runtime = feedbackRuntime(registry)
  if (!runtime || !runtime.hints.errors) return
  // anonymous = feedback 명령어를 부를 수 없다 (readOnly 아님, §4 권한) → 영수증 없음
  if (options.signal?.aborted || options.pendingInput?.() || options.principal.kind === "anonymous") return
  const code = isCommandError(error) ? error.code : isMextError(error) ? (RECEIPT_CODES.has(error.code) ? error.code : undefined) : "EXECUTION_ERROR"
  if (code === undefined) return
  const surface = surfaceOf(options.principal, options.transport ?? "local", options.surface)
  const view = exposedRegistry(registry, surface)
  const feedbackEntry = resolveCommand(view, runtime.commandId)
  if (!feedbackEntry) return
  const target = resolveCommand(view, id)
  // feedback 명령어 자신 (send · view) 의 오류 = 영수증 없음
  if (target !== undefined && (target.id === runtime.commandId || isFeedbackCommand(target.command))) return
  const traceId = traceIdOf(options.traceContext)
  const ref = runtime.issue(
    { command: target?.id ?? id.slice(0, 200), code, at: new Date().toISOString(), surface, ...(traceId !== undefined ? { traceId } : {}) },
    options.principal.id,
  )
  attachErrorExtras(error, { feedback: { command: runtime.commandId, ref } })
}

async function invokeCommand(
  registry: Registry,
  id: string,
  rawInput: unknown,
  options: InvokeOptions,
): Promise<InvokeResult> {
  // expose (§4): 주체의 표면에서 보이는 명령어만. 숨긴 명령어 = UNKNOWN_COMMAND (없는 ID 와 같은 본문)
  const view = exposedRegistry(registry, surfaceOf(options.principal, options.transport ?? "local", options.surface))
  let entry: RegisteredCommand
  try {
    entry = findCommand(view, id)
  } catch (error) {
    // 숨긴 명령어의 호출 시도 기록 (audit.includeHidden, §11.1). 응답 = 이 오류 그대로. 꺼져 있으면 찾지 않는다
    if (options.audit?.includeHidden === true && view !== registry) {
      const hidden = resolveCommand(registry, id)
      const work = hidden && auditHidden(hidden, options)
      if (work) {
        if (options.background) options.background(work)
        else await work
      }
    }
    throw error
  }
  // 별도 도구 (§12.2): dispatcher 경로에 없다. 숨긴 명령어 판정 (expose) 뒤라 숨김 기록이 먼저다
  if (options.via !== undefined && entry.command.tool === "standalone") throw separateTool(entry.id)
  // span 의 취소 판정 signal. 분리 실행 후 = task signal
  let signal = options.signal
  let handoff: ((result: InvokeResult) => void) | undefined
  const handedOff = options.detach ? new Promise<InvokeResult>((resolve) => (handoff = resolve)) : undefined
  // 감사 (§11.1). sink 없음 · 대상 아님 = undefined
  const trail = startAudit(entry, options)
  const body = async (): Promise<InvokeResult> => {
    authorize(entry, options.principal, { readOnly: options.readOnly })
    // lazy Registry (mext start) = 여기서 명령어 모듈 import. 권한 · ID 오류는 import 없이
    const command = await loadCommand(entry)
    let input: z.output<InputSchema>
    try {
      input = await parseInput(entry, options.prepareInput ? await options.prepareInput(rawInput, command) : rawInput)
    } catch (error) {
      // 입력 검증 실패 = 감사 이벤트 없음
      trail?.skip()
      throw error
    }
    trail?.validated(command, input)
    // 이벤트 (§11.2): 호출 1건의 버퍼. 성공 = 전달, 그 외 = 버림. 스키마 = 로드한 명령어의 events
    const events = startEvents(entry.id, command.events, options)
    const ctx = createContext(entry, options, events)
    const traceId = traceIdOf(options.traceContext)
    recordInvocation(ctx, { registry, view, ...(traceId !== undefined ? { traceId } : {}) })
    let consumed: UrlApproval | undefined
    try {
      ctx.signal.throwIfAborted()
      // 가드 = 로드한 명령어의 authorize (lazy Registry 의 메타데이터 명령어에는 함수가 없다)
      await guard(entry, command, input, ctx, options)
      consumed = await approve(entry, command, input, ctx, options, trail)
      return await execute(command, input, ctx, traceId, events)
    } catch (error) {
      events.drop()
      throw error
    } finally {
      // URL 승인: grant 를 소비한 라운드가 MRTR 입력 대기 (핸들러 ctx.ask) 로 끝남 = 되돌린다 (실행까지 간 라운드만 소비, §4)
      if (consumed !== undefined && options.pendingInput?.()) {
        await restoreGrant(consumed.store, consumed.config, consumed.grant)
      }
    }
  }
  const execute = async (
    command: Command,
    input: z.output<InputSchema>,
    ctx: CommandContext,
    traceId: string | undefined,
    events: EventBuffer,
  ): Promise<InvokeResult> => {
    const detached = await options.detach?.(entry)
    if (detached) {
      signal = detached.signal
      handoff!({ command: entry.id, value: undefined, detached: detached.handle })
      const taskCtx: CommandContext = {
        ...createContext(entry, { ...options, signal: detached.signal, ask: detached.ask, progress: detached.progress }, events),
        ...(detached.taskId !== undefined ? { task: { taskId: detached.taskId } } : {}),
      }
      // 전개 (spread) 가 getter 를 값으로 굳히므로 ctx.publicUrl 은 접근마다 새 URL 이도록 다시 정의한다
      definePublicUrl(taskCtx, options.publicUrl)
      recordInvocation(taskCtx, { registry, view, ...(traceId !== undefined ? { traceId } : {}) })
      trail?.task(detached.taskId)
      // 감사 = 분리 실행의 실제 종료 시점, task 결과 기록 (settle) 전
      try {
        const { value, content } = await settleOutput(entry.id, command, await command.execute(input, taskCtx))
        // 이벤트 = 분리 실행이 성공으로 끝날 때 (감사 · 결과 기록 전: 저장 실패를 감사에 싣는다). 취소된 실행 = 버림
        if (taskCtx.signal.aborted) events.drop()
        else {
          const notPersisted = await events.deliver(detached.taskId)
          trail?.notPersisted(notPersisted)
        }
        await trail?.finish({ value }, false)
        await detached.settle(content ? { value, content } : { value })
        return { command: entry.id, value, ...(content ? { content } : {}) }
      } catch (error) {
        events.drop()
        await reportCommandError(error, entry.id, options, taskCtx.signal)
        await trail?.finish({ error }, taskCtx.signal.aborted)
        await detached.settle({ error })
        throw error
      }
    }
    try {
      const { value, content } = await settleOutput(entry.id, command, await command.execute(input, ctx))
      // 이벤트 (§11.2): 성공 뒤 응답 전. 취소 (반환했어도) · 입력 대기 라운드 (결과를 버린다) = 버림
      if (ctx.signal.aborted || options.pendingInput?.()) events.drop()
      else {
        // trail 이 없어도 전달은 해야 한다 (?. 안의 await 는 단락된다)
        const notPersisted = await events.deliver()
        trail?.notPersisted(notPersisted)
      }
      return { command: entry.id, value, ...(content ? { content } : {}) }
    } catch (error) {
      await reportCommandError(error, entry.id, options, ctx.signal)
      throw error
    }
  }
  const run = observeCommand(
    entry.id,
    options,
    () => signal,
    !trail
      ? body
      : async (trace) => {
          trail.trace(trace)
          try {
            const result = await body()
            if (options.pendingInput?.()) trail.skip()
            await trail.finish({ value: result.value }, false)
            return result
          } catch (error) {
            if (options.pendingInput?.()) trail.skip()
            await trail.finish({ error }, signal?.aborted === true)
            throw error
          }
        },
  )
  // 분리 실행 = handoff 로 먼저 resolve. 이후 run 의 거부는 race 가 받는다 (미처리 거부 없음)
  return handedOff ? Promise.race([handedOff, run]) : run
}

/** dispatcher 로 부른 별도 도구 명령어 (§12.2). 본문 = UNKNOWN_COMMAND 형식, message = 도구 안내 */
function separateTool(id: string): MextError<"UNKNOWN_COMMAND"> {
  return new MextError("UNKNOWN_COMMAND", `Command "${id}" is a separate tool. Call the "${id}" tool directly.`, {
    command: id,
    suggested: [],
    usage: `help ${id}`,
    tool: id,
  })
}

/** ID · 별칭 → 명령어. 없으면 UNKNOWN_COMMAND (suggested · usage). 구현 = lookup.ts (help · 고객 CLI 공용) */
export { findCommand }

/**
 * 안전성 메타데이터를 주체에 대해 강제.
 * readOnly 전용 호출 = readOnly 명령어만 · anonymous = readOnly 명령어만 · command.scopes 전부 보유 ("*" = 전체).
 */
export function authorize(entry: RegisteredCommand, principal: Principal, options: { readOnly?: boolean } = {}): void {
  const c = entry.command
  const deny = (reason: "anonymous" | "read_only" | "scope", message: string): never =>
    throwError(
      new MextError("PERMISSION_DENIED", message, {
        command: entry.id,
        reason,
        required_scopes: [...c.scopes],
        held_scopes: [...principal.scopes],
      }),
    )
  if (options.readOnly && !c.readOnly) deny("read_only", `${entry.id} is not read-only and cannot run here.`)
  if (principal.kind === "anonymous" && !c.readOnly) {
    deny("anonymous", `${entry.id} is not read-only and requires an authenticated principal.`)
  }
  const missing = c.scopes.filter((s) => !hasScope(principal, s))
  if (missing.length > 0) deny("scope", `${entry.id} requires scopes: ${missing.join(", ")}.`)
}

/**
 * 실행 가드 (defineCommand authorize, §4). true 만 통과. 그 외 반환값 (undefined 포함) · 예외 = PERMISSION_DENIED (reason "authorize").
 * CommandError = 그 message 로 거부. 그 외 예외 = 거부 + onCommandError 보고 (message 는 응답에 싣지 않는다).
 * 취소 · mext 오류 (ctx.ask 의 INPUT_UNAVAILABLE 등) · 입력 대기 중의 예외는 바꾸지 않는다
 */
async function guard(
  entry: RegisteredCommand,
  command: Command,
  input: z.output<InputSchema>,
  ctx: CommandContext,
  options: InvokeOptions,
): Promise<void> {
  if (!command.authorize) return
  const denied = (message: string, cause?: unknown): MextError<"PERMISSION_DENIED"> => {
    const error = new MextError("PERMISSION_DENIED", message, {
      command: entry.id,
      reason: "authorize",
      required_scopes: [...entry.command.scopes],
      held_scopes: [...options.principal.scopes],
    })
    // 원인은 서버 쪽 디버깅용 (응답 본문 = toJSON 에는 없다)
    if (cause !== undefined) error.cause = cause
    return error
  }
  let verdict: unknown
  try {
    verdict = await command.authorize(input, ctx)
  } catch (error) {
    if (ctx.signal.aborted || isMextError(error) || options.pendingInput?.()) throw error
    await reportCommandError(error, entry.id, options, ctx.signal)
    throw denied(isCommandError(error) && error.message !== "" ? error.message : GUARD_DENIED(entry.id), error)
  }
  if (verdict !== true) throw denied(GUARD_DENIED(entry.id))
}

/**
 * 승인 (defineCommand needsApproval · requiresConfirmation, §4 승인). 승인이 필요한 호출을 표면의 확인 방식 한 곳에서 확인한다.
 *   행위자 agent              = 승인 불가 (APPROVAL_REQUIRED human_required). 묻지 않는다. 예외 = url 방식 + allowAgent
 *   client 방식 표면          = 요청의 확인 표시 + 행위자 human 일 때만 통과. 묻지 않는다
 *   url 방식 표면             = 승인 페이지 grant 를 소비해야 통과 (approveByUrl). 반환 = 소비한 grant (MRTR 입력 대기 라운드면 되돌림)
 *   ask 방식 표면 (기본)      = ctx.ask confirm (CLI = 프롬프트 · --yes, MCP = MRTR). ask 미주입 = INPUT_UNAVAILABLE. 확인 표시는 보지 않는다
 * 승인 대상이 아닌 명령어 = 아무것도 하지 않는다
 */
async function approve(
  entry: RegisteredCommand,
  command: Command,
  input: z.output<InputSchema>,
  ctx: CommandContext,
  options: InvokeOptions,
  trail: AuditTrail | undefined,
): Promise<UrlApproval | undefined> {
  if (!command.requiresConfirmation) {
    if (!command.needsApproval) return undefined
    if (!(await approvalNeeded(entry, command, input, ctx, options))) {
      trail?.approval({ required: false })
      return undefined
    }
  }
  const method = approvalModeOf(options.approval, ctx.caller.surface)
  const actor = options.principal.actor?.kind
  trail?.approval({ required: true, method, confirmed: false })
  const agentAllowed = method === "url" && options.approval?.url?.allowAgent === true
  if ((actor === "agent" && !agentAllowed) || (method === "client" && actor !== "human")) {
    throw approvalRequired(entry.id, "human_required", { agent: actor === "agent" })
  }
  if (method === "url") return approveByUrl(entry, command, input, ctx, options, trail)
  if (method === "client") {
    if (options.confirmed !== true) throw approvalRequired(entry.id, "unconfirmed")
  } else {
    const confirmed = await ctx.ask({ kind: "confirm", message: confirmationMessage(entry, input) })
    if (!confirmed) throw inputDeclined(entry.id, "confirm")
    ctx.signal.throwIfAborted()
  }
  trail?.approval({ required: true, method, confirmed: true })
  return undefined
}

/** URL 승인으로 소비한 grant. 라운드가 입력 대기로 끝나면 되돌린다 */
interface UrlApproval {
  store: MextState["store"]
  config: ApprovalUrlConfig
  grant: ConsumedGrant
}

/** 승인 링크 (MCP 2025-11-25 요청 = UrlElicitationRequiredError -32042 로 바꾼다, §4 URL 승인 5) */
export interface ApprovalLink {
  url: string
  message: string
}

const APPROVAL_LINKS = new WeakMap<object, ApprovalLink>()

/** 이 오류가 URL 승인의 "물을 수 없음" 이면 그 링크 */
export function approvalLinkOf(error: unknown): ApprovalLink | undefined {
  return typeof error === "object" && error !== null ? APPROVAL_LINKS.get(error) : undefined
}

/**
 * URL 승인 (§4, 실험적). 묶기 키 = 명령어 · 검증된 입력 · 주체.
 *   거절 표시 있음 = INPUT_DECLINED (소비)
 *   대기 요청 (없으면 생성) → ctx.ask url → accept = grant take (없으면 다시 묻는다) · decline = INPUT_DECLINED
 *   물을 수 없음 = grant take 로 통과하거나 INPUT_UNAVAILABLE (승인 링크 표시)
 */
async function approveByUrl(
  entry: RegisteredCommand,
  command: Command,
  input: z.output<InputSchema>,
  ctx: CommandContext,
  options: InvokeOptions,
  trail: AuditTrail | undefined,
): Promise<UrlApproval> {
  const config = options.approval?.url
  if (config === undefined) throw new TypeError('approval.surfaces uses "url", so approval.url ({ page }) is required')
  const store = approvalStore(options.state)
  const digest = approvalDigest(entry.id, input, options.principal)
  const message = approvalUrlMessage(entry)
  const consume = async (): Promise<UrlApproval | undefined> => {
    const grant = await takeGrant(store, digest)
    if (grant === undefined) return undefined
    // 이 digest 에 남은 대기 요청 (승인 후 다시 만든 것) 정리
    await dropApprovalRequest(store, digest)
    trail?.approval({ required: true, method: "url", confirmed: true, approvalId: grant.id, approver: grant.approver })
    return { store, config, grant }
  }
  for (;;) {
    if (await takeDenied(store, digest)) throw inputDeclined(entry.id, "confirm")
    const { id, url } = await openApprovalRequest(store, config, {
      digest,
      command: entry.id,
      principal: options.principal,
      // approval.url.page 두 번째 인자 { publicUrl } = ctx.publicUrl 과 같은 값
      publicUrl: options.publicUrl !== undefined ? publicUrlFromOrigin(options.publicUrl) : undefined,
      ...displayInput(command, input, options),
    })
    trail?.approval({ required: true, method: "url", confirmed: false, approvalId: id })
    let accepted: boolean
    try {
      accepted = await ctx.ask({ kind: "url", message, url })
    } catch (error) {
      if (!isMextError(error, "INPUT_UNAVAILABLE") || ctx.signal.aborted) throw error
      // 물을 수 없는 클라이언트: 승인 후 같은 호출을 다시 보내는 경로
      const granted = await consume()
      if (granted) return granted
      APPROVAL_LINKS.set(error, { url, message })
      throw error
    }
    if (!accepted) {
      await dropApprovalRequest(store, digest)
      throw inputDeclined(entry.id, "confirm")
    }
    ctx.signal.throwIfAborted()
    const granted = await consume()
    if (granted) return granted
    // accept = URL 을 열었다는 뜻일 뿐 (§12.4). 아직 승인 전 = 같은 URL 을 다시 묻는다
  }
}

/** 승인 페이지에 보일 입력: 명령어 audit.input (false = 없음, 함수 = 반환값, 예외 = 없음) · 설정 audit.input: false = 없음 */
function displayInput(command: Command, input: unknown, options: InvokeOptions): { input?: { value: unknown } } {
  if (options.audit?.input === false) return {}
  const option = command.audit?.input
  if (option === false) return {}
  if (typeof option !== "function") return { input: { value: input } }
  try {
    return { input: { value: (option as (value: unknown) => unknown)(input) } }
  } catch {
    return {}
  }
}

/** URL 승인 요청 문구 */
function approvalUrlMessage(entry: RegisteredCommand): string {
  return `Approve ${entry.id} on the approval page, then continue.${entry.command.destructive ? " This command is destructive." : ""}`
}

/** needsApproval 조건식. false 만 승인 불필요. 그 외 반환값 · 예외 = 필요 (예외는 onCommandError 보고). 취소 · 입력 대기 중의 예외는 전파 */
async function approvalNeeded(
  entry: RegisteredCommand,
  command: Command,
  input: z.output<InputSchema>,
  ctx: CommandContext,
  options: InvokeOptions,
): Promise<boolean> {
  try {
    return ((await command.needsApproval!(input, ctx)) as unknown) !== false
  } catch (error) {
    if (ctx.signal.aborted || options.pendingInput?.()) throw error
    await reportCommandError(error, entry.id, options, ctx.signal)
    return true
  }
}

const GUARD_DENIED = (id: string): string => `${id} is not permitted for this caller.`

/** Zod safeParse 1회. 실패 = INVALID_ARGUMENT (missing_fields · issues · expected_schema · examples) */
export async function parseInput(entry: RegisteredCommand, rawInput: unknown): Promise<z.output<InputSchema>> {
  const raw = rawInput === undefined ? {} : rawInput
  const result = await (await loadCommand(entry)).input.safeParseAsync(raw)
  if (result.success) return result.data
  throw invalidArgument(entry.id, raw, result.error.issues, entry.inputSchema, [...entry.command.examples])
}

/**
 * output 이 있으면 반환값 safeParse (모든 어댑터 · 노출 방식, §12.2). 결과 = 파싱된 값 (outputSchema 와 같은 모양).
 * 실패 = OutputValidationError (핸들러 예외와 같이 EXECUTION_ERROR · onCommandError 보고). 던진 오류는 검증하지 않는다
 */
/** execute 반환값 → 값 · 콘텐츠 (spec §4 결과 콘텐츠). output 검증 = 값만 */
async function settleOutput(id: string, command: Command, raw: unknown): Promise<{ value: unknown; content?: ContentBlock[] }> {
  const { value, content } = splitResult(raw)
  const parsed = await parseOutput(id, command, value)
  return content ? { value: parsed, content } : { value: parsed }
}

async function parseOutput(id: string, command: Command, value: unknown): Promise<unknown> {
  if (!command.output) return value
  const result = await command.output.safeParseAsync(value)
  if (result.success) return result.data
  const summary = result.error.issues
    .map((i) => (i.path.length > 0 ? `${i.path.map(String).join(".")}: ${i.message}` : i.message))
    .join("; ")
  throw new OutputValidationError(`${id} returned a value that does not match its output schema: ${summary}`)
}

/** output 검증 실패. MextError 가 아님 = 응답 EXECUTION_ERROR (message 만) · onCommandError 보고 */
export class OutputValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "OutputValidationError"
  }
}

/** ctx 생성. ask · progress · signal 은 어댑터 주입 */
export function createContext(entry: RegisteredCommand, options: InvokeOptions, events?: EventBuffer): CommandContext {
  // 버퍼 없음 (invoke 밖의 ctx) = 선언 검사만, 전달 없음
  const emitter = events ?? startEvents(entry.id, entry.command.events, { ...options, events: undefined })
  const handler = options.ask
  const ask = async (request: AskRequest): Promise<unknown> => {
    // url 형식 오류 = 핸들러 버그 (TypeError → EXECUTION_ERROR). 실행 환경과 무관하게 먼저 검사
    if (request.kind === "url") assertAskUrl(request.url)
    if (!handler) {
      throw new MextError("INPUT_UNAVAILABLE", `${entry.id} requested input, but this environment cannot ask.`, {
        command: entry.id,
        ...(request.kind === "url" ? { url: request.url } : {}),
      })
    }
    if (request.kind === "confirm") {
      return (await handler({ command: entry.id, kind: "confirm", message: request.message })) === true
    }
    if (request.kind === "url") {
      return (await handler({ command: entry.id, kind: "url", message: request.message, url: request.url })) === true
    }
    const requestedSchema = z.toJSONSchema(request.schema, { target: "draft-2020-12", io: "input" }) as JsonSchema
    const response = await handler({
      command: entry.id,
      kind: "input",
      message: request.message,
      schema: request.schema,
      requestedSchema,
    })
    const parsed = await request.schema.safeParseAsync(response)
    if (parsed.success) return parsed.data
    throw invalidArgument(entry.id, response, parsed.error.issues, requestedSchema, [])
  }
  const ctx: CommandContext = {
    principal: options.principal,
    caller: callerOf(options.principal, options.transport ?? "local", options.client, options.surface),
    signal: options.signal ?? new AbortController().signal,
    progress: options.progress ?? (() => {}),
    ask: ask as Ask,
    app: options.app ?? ({} as MextApp),
    resourceUpdated: options.resourceUpdated ?? noResourceUpdates,
    settings: options.settings ?? noSettings,
    emit: (target: string | EventDef, payload: unknown) => emitter.emit(target, payload),
  }
  definePublicUrl(ctx, options.publicUrl)
  return ctx
}

/** ctx.publicUrl = 접근마다 새 URL (href 끝 "/"). 값이 없으면 속성을 만들지 않는다 */
function definePublicUrl(ctx: CommandContext, origin: string | undefined): void {
  if (origin === undefined) return
  Object.defineProperty(ctx, "publicUrl", { get: () => publicUrlFromOrigin(origin), enumerable: true, configurable: true })
}

/** settings 선언 · 저장소가 없는 실행 */
async function noSettings(): Promise<SettingsValues> {
  return {}
}

/** state 없는 실행 (로컬 CLI · stateless 서버). uri 형식 오류만 TypeError */
async function noResourceUpdates(uri: string): Promise<void> {
  assertResourceUri(uri)
}

/** ctx.resourceUpdated uri: 비어 있지 않은 문자열. 아니면 TypeError (핸들러 버그) */
export function assertResourceUri(uri: unknown): asserts uri is string {
  if (typeof uri !== "string" || uri === "") throw new TypeError(`resourceUpdated uri must be a non-empty string: ${JSON.stringify(uri)}`)
}

/** ctx.ask url: http(s) 절대 URL. 아니면 TypeError */
function assertAskUrl(url: unknown): asserts url is string {
  const parsed = typeof url === "string" && URL.canParse(url) ? new URL(url) : undefined
  if (parsed?.protocol !== "http:" && parsed?.protocol !== "https:") {
    throw new TypeError(`ctx.ask url must be an absolute http(s) URL: ${JSON.stringify(url)}`)
  }
}

/** 승인 확인 문구 (ask 방식). 검증된 입력을 포함 (무엇을 승인하는지) */
export function confirmationMessage(entry: RegisteredCommand, input: unknown): string {
  let args: string
  try {
    args = JSON.stringify(input) ?? "{}"
  } catch {
    args = "{}"
  }
  return `Run ${entry.id} with ${args}?${entry.command.destructive ? " This command is destructive." : ""}`
}

/** INVALID_ARGUMENT (missing_fields · issues · expected_schema · examples). 프롬프트 인자 (§12.3) 도 사용 */
export function invalidArgument(
  command: string,
  raw: unknown,
  zodIssues: readonly z.core.$ZodIssue[],
  expectedSchema: JsonSchema,
  examples: unknown[],
): MextError<"INVALID_ARGUMENT"> {
  const issues: ArgumentIssue[] = zodIssues.map((i) => ({
    path: i.path.map(String).join("."),
    code: i.code,
    message: i.message,
  }))
  const missing = new Set<string>()
  for (const i of zodIssues) {
    if (i.code === "invalid_type" && i.path.length > 0 && isAbsent(raw, i.path)) missing.add(i.path.map(String).join("."))
  }
  const missing_fields = [...missing]
  const summary =
    missing_fields.length > 0
      ? `missing required: ${missing_fields.join(", ")}`
      : issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ")
  return new MextError("INVALID_ARGUMENT", `Invalid arguments for ${command}: ${summary}`, {
    command,
    missing_fields,
    issues,
    expected_schema: expectedSchema,
    examples,
  })
}

/** 원본 입력에 경로가 없는지 (값 undefined 포함) */
function isAbsent(raw: unknown, path: readonly PropertyKey[]): boolean {
  let cur: unknown = raw
  for (const key of path) {
    if (cur === null || typeof cur !== "object") return true
    cur = (cur as Record<PropertyKey, unknown>)[key]
    if (cur === undefined) return true
  }
  return false
}

function throwError(error: MextError): never {
  throw error
}
