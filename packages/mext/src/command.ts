import type * as z from "zod"
import { commandAuditProblem, type AuditTarget } from "./audit.ts"
import { exposeProblem, type Caller, type Exposure } from "./caller.ts"
import { commandEventsProblem, eventSchemasOf, type EventSchemas } from "./events.ts"
import type { EventDef } from "./events/define.ts"
import {
  commandHttpProblem,
  deprecationProblem,
  normalizeDeprecation,
  normalizeHttp,
  type CommandDeprecation,
  type CommandHttp,
} from "./http/definition.ts"
import type { Principal } from "./principal.ts"
import type { CommandExtensions } from "./features.ts"
import type { SettingsValues } from "./settings.ts"
import type { CommandUi } from "./ui.ts"
import { copyIcons, iconsProblem, type Icon } from "./icons.ts"

/**
 * 도입 프로젝트가 declaration merging 으로 채우는 ctx.app 타입.
 *
 *   declare module "@obov/mext" { interface MextApp { db: Db } }
 */
export interface MextApp {}

export interface ProgressUpdate {
  progress: number
  total?: number
  message?: string
}

export interface ConfirmRequest {
  kind: "confirm"
  message: string
}

export interface InputRequest<S extends z.ZodObject = z.ZodObject> {
  kind: "input"
  message: string
  schema: S
}

/** URL 모드 (spec §12.4). 제3자 인가 · API 키 · 결제처럼 클라이언트를 거치면 안 되는 입력. url = http(s) 절대 URL */
export interface UrlRequest {
  kind: "url"
  message: string
  url: string
}

export type AskRequest = ConfirmRequest | InputRequest | UrlRequest

/** ctx.ask. confirm = boolean, input = schema 로 검증된 값, url = boolean (accept = URL 열기 동의. 완료 의미 아님) */
export interface Ask {
  (request: ConfirmRequest): Promise<boolean>
  (request: UrlRequest): Promise<boolean>
  <S extends z.ZodObject>(request: InputRequest<S>): Promise<z.output<S>>
}

export interface CommandContext {
  /**
   * 이 서버의 실효 공개 URL (spec §4 ctx.publicUrl). 접근마다 새 URL, href 는 "/" 로 끝난다.
   * HTTP 요청 (MCP /mcp · HTTP API) = server.publicUrl > 요청 URL origin (PRM resource 와 같은 결정).
   * 요청 없음 (MCP stdio · 로컬 CLI) = server.publicUrl 또는 undefined. task 실행 ctx 도 같은 값
   */
  readonly publicUrl?: URL
  principal: Principal
  /**
   * 호출자 맥락 (spec §4): 표면 (surface · transport) · 행위자 (actor) · client.
   * surface · actor = 서버가 정한 값, client = 자가 신고 값 (판정 근거로 쓰지 않는다)
   */
  caller: Caller
  /**
   * 취소 신호. abort 된 signal.reason = AbortReason (name "AbortError", kind = cancelled 요청자 취소 · shutdown 서버 종료 · disconnected 응답 연결 끊김).
   * 응답을 다 보낸 뒤에는 abort 하지 않는다 (specs/mext.md §4 ctx.signal)
   */
  signal: AbortSignal
  progress(update: ProgressUpdate): void
  ask: Ask
  app: MextApp
  /**
   * 자원 갱신 알림 (§12.5) → 구독 중인 subscriptions/listen 스트림에 notifications/resources/updated.
   * state 없음 · 구독 없음 · 로컬 CLI 실행 = no-op. bus 발행 실패 = stderr 1줄 (거부하지 않음)
   */
  resourceUpdated(uri: string): Promise<void>
  /**
   * 이 주체의 structured settings 현재 값 (기본값 포함 전부, specs/extensions.md §3.3 com.openai/settings).
   * MCP 도구 호출 · HTTP API = 서버 state, mext run · 로컬 bin = 그 프로세스 config.state. 선언 없음 = {}. store 예외 = reject
   */
  settings(): Promise<SettingsValues>
  /**
   * 도메인 이벤트 (spec §11.2). 명령어 events 에 선언한 이름 (또는 그 정의 객체, defineEvent 결과) · 스키마만. 미선언 이름 · 스키마 불일치 = TypeError (실행 오류).
   * 호출이 성공으로 끝나야 config.events.sink 로 전달한다 (실패 · 취소 = 버림)
   */
  emit(name: string, payload: unknown): void
  emit(definition: EventDef, payload: unknown): void
  /**
   * MCP task 로 실행 중일 때만 있다 (§12.6). taskId = CreateTaskResult 의 taskId.
   * 동기 실행 (확장 미선언 · state 없음) · 로컬 CLI · HTTP API = undefined
   */
  task?: { taskId: string }
}

/** 정의의 payload 스키마가 선언한 스키마와 입 · 출력 타입이 서로 같을 때만 D, 아니면 never */
type SameSchema<D extends EventDef, S extends z.ZodType> = [z.input<D["payload"]>] extends [z.input<S>] ? ([z.input<S>] extends [z.input<D["payload"]>] ? ([z.output<D["payload"]>] extends [z.output<S>] ? ([z.output<S>] extends [z.output<D["payload"]>] ? D : never) : never) : never) : never

/** execute 의 ctx: emit 의 이름 · 페이로드 타입 = 명령어 events 선언 */
export type EventContext<E extends EventSchemas> = Omit<CommandContext, "emit"> & {
  emit<K extends keyof E & string>(name: K, payload: z.input<E[K]>): void
  /** 정의 객체: 선언한 이름 · 같은 payload 스키마인 정의만 (타입 = 정의의 payload) */
  emit<D extends EventDef & { name: keyof E & string }>(definition: SameSchema<D, E[D["name"]]>, payload: z.input<D["payload"]>): void
}

/** defineCommand events 선언 (객체 또는 defineEvent 결과 배열) → { 이름: payload 스키마 } */
export type EventSchemasOf<E> = E extends readonly EventDef[] ? { [D in E[number] as D["name"]]: D["payload"] } : E extends EventSchemas ? E : never

export type InputSchema = z.ZodObject

type InputKey<I extends InputSchema> = keyof z.input<I> & string

/**
 * 명령어의 감사 옵션 (spec §11.1). config.audit.sink 가 있을 때만 쓰인다.
 * result = 핸들러 반환값 (output 파싱 후). 실패 · 거부 = undefined.
 * 타입이 unknown 인 이유: 반환 타입으로 두면 audit 을 execute 앞에 쓸 때 반환 타입 추론이 unknown 으로 굳는다
 */
export interface CommandAudit<I extends InputSchema = InputSchema> {
  /** 대상. type · id 외 값 (버전 해시 등) 을 자유롭게 싣는다. undefined = 대상 없음 */
  target?: (input: z.output<I>, result: unknown) => AuditTarget | undefined
  /** 사람이 읽는 한 줄 */
  summary?: string | ((input: z.output<I>, result: unknown) => string | undefined)
  /** 입력 기록. 함수 = 가린 값 (실행 전에 계산), false = 기록하지 않는다. 기본 = 검증된 입력 그대로 */
  input?: boolean | ((input: z.output<I>) => unknown)
}

export interface CommandDefinition<I extends InputSchema, R, O extends z.ZodType = z.ZodType, E extends EventSchemas | readonly EventDef[] = EventSchemas> {
  /** 필수. help · MCP 설명의 원본 */
  description: string
  /** 선택. 사람이 읽는 이름 (spec §4). MCP 명령어별 도구의 title · annotations.title (§12.2). 없음 = 명령어 ID */
  title?: string
  /** 선택. 아이콘 (MCP Icon, spec §4 아이콘). src = https URL · data: URI · 이 파일 기준 상대 경로 (data: URI 로 인라인) */
  icons?: readonly Icon[]
  /** 필수. 최상위 z.object */
  input: I
  /** 선택. MCP outputSchema 의 원본 (tools: "command"). 있으면 모든 어댑터가 반환값을 검증 (실패 = EXECUTION_ERROR) */
  output?: O
  readOnly?: boolean
  destructive?: boolean
  /** needsApproval: true 와 같다 (이전 이름). 둘 중 하나라도 필요하면 필요 */
  requiresConfirmation?: boolean
  /**
   * 사람의 승인이 필요한 호출 (spec §4 승인). true = 항상. 조건식 = false 를 돌려줄 때만 승인 불필요
   * (그 외 반환값 · 예외 = 승인 필요, 예외는 onCommandError 보고). 입력 검증 · authorize 뒤, execute 전에 판정한다.
   * 승인이 필요하면 표면의 확인 방식 (mext.config.ts approval.surfaces, 기본 ask) 으로 확인한다:
   * ask = ctx.ask (CLI 프롬프트 · --yes, MCP MRTR), client = 요청 _meta 의 확인 표시 + human 행위자.
   * 서버가 agent 로 정한 행위자는 승인할 수 없다 (APPROVAL_REQUIRED). MRTR 재시도마다 다시 판정되므로 부작용 없는 판정만
   */
  needsApproval?: boolean | ((input: z.output<I>, ctx: CommandContext) => boolean | Promise<boolean>)
  /** 실행에 필요한 scopes. 전부 보유해야 실행 */
  scopes?: readonly string[]
  examples?: readonly z.input<I>[]
  /** CLI positional 인자로 받을 input 키 순서 */
  positional?: readonly InputKey<I>[]
  /** 같은 네임스페이스 안 kebab-case 세그먼트. commands/users/get.ts 의 "fetch" → users.fetch */
  aliases?: readonly string[]
  /**
   * 장시간 명령어. 조건 (state.store · 클라이언트 선언) 이 맞으면 MCP tasks 확장으로 실행 (§12.6).
   * true = 기본 ttlMs (DEFAULT_TASK_TTL_MS). ttlMs = 종료 후 tasks/get 으로 조회할 수 있는 시간
   */
  task?: boolean | { ttlMs: number }
  /** 감사 이벤트의 대상 · 요약 · 입력 가림 (spec §11.1) */
  audit?: CommandAudit<I>
  /**
   * 표면별 노출 (spec §4). 기본 = 모든 표면. 숨긴 표면에서는 목록 (help · tools/list) 에 없고 호출 = UNKNOWN_COMMAND.
   * 판정 기준 = 요청 주체의 표면 (ctx.caller.surface: principal.surface, 없으면 어댑터 기본 cli · mcp · stdio)
   */
  expose?: Exposure
  /**
   * 별도 도구 (spec §12.2). "standalone" = execute · split 노출에서도 이 명령어를 명령어별 도구로 노출하고
   * dispatcher 경로 (execute · query · mutate) 에서 뺀다. 클라이언트의 도구별 허용 · 거부용. tools: "command" 에서는 효과 없음
   */
  tool?: "standalone"
  /**
   * 실행 가드 (spec §4). 입력 검증 뒤 · 확인 (requiresConfirmation) 과 execute 전에 호출한다. scopes 검사는 그 전에 그대로.
   * true 만 통과. 그 외 반환값 (false · undefined · 반환 없음) · 예외 = PERMISSION_DENIED (reason "authorize").
   * 반환 타입이 boolean 이라 반환 없는 가드 · `return user?.isAdmin` (boolean | undefined) 은 컴파일 오류다.
   * CommandError 를 던지면 그 message 가 거부 message. 그 외 예외 = 거부 + onCommandError 보고.
   * ctx = execute 와 같은 ctx (ctx.caller 의 표면 · 행위자). MRTR 재시도마다 다시 호출되므로 부작용 없는 판정만
   */
  authorize?(input: z.output<I>, ctx: CommandContext): boolean | Promise<boolean>
  /**
   * HTTP API (specs/http.md §3.1). 경로 · 메서드 · CommandError code 별 상태 · since · until. 없음 = POST /<ver>/actions/<id>.
   * false = HTTP API 에 없다 (MCP · CLI 는 그대로). api 설정이 없으면 쓰이지 않는다
   */
  http?: CommandHttp | false
  /** 이 명령어를 쓰지 않게 한다 (specs/http.md §6.2). 모든 표면에 표시. true 또는 { replacement, at, message } */
  deprecated?: boolean | CommandDeprecation
  /**
   * MCP Apps 화면 (specs/apps.md §3). 문자열 = 화면 HTML entry (이 파일 기준 상대 경로).
   * 객체 = { entry, visibility, csp, permissions, prefersBorder, domain }. MCP 전용 (CLI · HTTP API 에는 화면이 없다).
   * visibility: ["app"] (화면 전용) 은 보안 경계가 아니다: 모델이 불러도 안전하게 authorize · scopes 로 지킨다 (§6)
   */
  ui?: string | CommandUi
  /**
   * 클라이언트 확장 기능 선언 (specs/extensions.md §2.1). { <namespace>: { <key>: 값 } }, 이름 = 벤더 문서 그대로.
   * 검사 · 출력 = 기능 카탈로그 (내장 + mext.config.ts features). 모르는 namespace · key = 빌드 오류 INVALID_EXTENSION
   */
  extensions?: CommandExtensions
  /**
   * 도메인 이벤트 선언 (spec §11.2). { "<이름>": Zod 스키마 } 또는 defineEvent 결과 배열 (§11.3). 핸들러가 ctx.emit 으로 낸다
   */
  events?: E
  execute(input: z.output<I>, ctx: EventContext<EventSchemasOf<E>>): R | Promise<R>
}

/** task 명령어의 기본 ttlMs (1시간) */
export const DEFAULT_TASK_TTL_MS = 3_600_000

/** defineCommand 의 task 정규형 */
export interface TaskOptions {
  ttlMs: number
}

export const COMMAND: unique symbol = Symbol.for("@obov/mext/command") as never

export interface Command<I extends InputSchema = InputSchema, R = unknown, O extends z.ZodType = z.ZodType> {
  readonly [COMMAND]: true
  readonly description: string
  /** 사람이 읽는 이름. 없음 = 명령어 ID */
  readonly title?: string
  /** 선언 그대로의 아이콘 (상대 경로 포함). 인라인 값 = Registry (RegisteredCommand.icons) */
  readonly icons?: readonly Icon[]
  readonly input: I
  readonly output: O | undefined
  readonly readOnly: boolean
  readonly destructive: boolean
  /** 항상 승인 필요 (requiresConfirmation: true · needsApproval: true) */
  readonly requiresConfirmation: boolean
  /**
   * 승인 조건식 (needsApproval 이 함수일 때만. 항상 필요 = requiresConfirmation). manifest · help = needsApproval: "conditional".
   * lazy Registry 의 메타데이터 명령어 = 호출할 수 없는 자리 표시 (모듈 로드 후의 명령어에서 부른다)
   */
  needsApproval?(input: z.output<I>, ctx: CommandContext): boolean | Promise<boolean>
  readonly scopes: readonly string[]
  readonly examples: readonly z.input<I>[]
  readonly positional: readonly string[]
  readonly aliases: readonly string[]
  /** task 명령어 (§12.6). 없음 = 항상 동기 */
  readonly task?: TaskOptions
  /** 감사 옵션 (§11.1). 없음 = 기본 (검증된 입력 그대로, 대상 · 요약 없음) */
  readonly audit?: Readonly<CommandAudit<I>>
  /** 표면별 노출 (§4). 없음 = 모든 표면 */
  readonly expose?: Exposure
  /** 별도 도구 (§12.2). 없음 = dispatcher 경로 */
  readonly tool?: "standalone"
  /** 실행 가드 (§4). 없음 = 가드 없음. lazy Registry 의 메타데이터 명령어에는 없다 (모듈 로드 후의 명령어에서 읽는다) */
  authorize?(input: z.output<I>, ctx: CommandContext): boolean | Promise<boolean>
  /** HTTP API 메타데이터 (specs/http.md §3.1). 없음 = 기본 경로, false = HTTP API 에 없다 */
  readonly http?: Readonly<CommandHttp> | false
  /** deprecated (specs/http.md §6.2). 없음 = deprecated 아님 */
  readonly deprecated?: Readonly<CommandDeprecation>
  /** MCP Apps 화면 (specs/apps.md §3). 선언 그대로의 사본. 형식 검사 · 정규형 = Registry (RegisteredCommand.ui) */
  readonly ui?: string | Readonly<CommandUi>
  /** 확장 기능 선언 (specs/extensions.md §2.1). 선언 그대로의 사본. 검사 · 정규형 = Registry (RegisteredCommand.extensions) */
  readonly extensions?: Readonly<CommandExtensions>
  /** 도메인 이벤트 선언 (§11.2). 없음 = 선언 없음 (ctx.emit = 항상 TypeError). lazy Registry 의 메타데이터 명령어에는 없다 */
  readonly events?: Readonly<EventSchemas>
  execute(input: z.output<I>, ctx: CommandContext): R | Promise<R>
}

export function defineCommand<I extends InputSchema, R, O extends z.ZodType = z.ZodType, E extends EventSchemas | readonly EventDef[] = Record<never, never>>(
  definition: CommandDefinition<I, R, O, E>,
): Command<I, R, O> {
  const d = definition as Partial<CommandDefinition<I, R, O, E>>
  if (typeof d.description !== "string" || d.description.trim() === "") {
    throw new TypeError("defineCommand: description must be a non-empty string")
  }
  if (!isObjectSchema(d.input)) {
    throw new TypeError("defineCommand: input must be a top-level z.object schema")
  }
  if (typeof d.execute !== "function") {
    throw new TypeError("defineCommand: execute must be a function")
  }
  if (d.title !== undefined && (typeof d.title !== "string" || d.title.trim() === "")) {
    throw new TypeError("defineCommand: title must be a non-empty string")
  }
  if (d.icons !== undefined) {
    const problem = iconsProblem(d.icons, "icons")
    if (problem !== undefined) throw new TypeError(`defineCommand: ${problem}`)
  }
  const shapeKeys = Object.keys(d.input.shape)
  for (const key of d.positional ?? []) {
    if (!shapeKeys.includes(key)) {
      throw new TypeError(`defineCommand: positional "${key}" is not an input key`)
    }
  }
  const task = taskOptions(d.task)
  if (d.audit !== undefined) {
    const problem = commandAuditProblem(d.audit)
    if (problem !== undefined) throw new TypeError(`defineCommand: ${problem}`)
  }
  const audit = d.audit === undefined ? undefined : Object.freeze({ ...d.audit })
  if (d.tool !== undefined && d.tool !== "standalone") {
    throw new TypeError('defineCommand: tool must be "standalone"')
  }
  if (d.events !== undefined) {
    const problem = commandEventsProblem(d.events)
    if (problem !== undefined) throw new TypeError(`defineCommand: ${problem}`)
  }
  const schemas = d.events === undefined ? undefined : eventSchemasOf(d.events)
  const events = schemas === undefined || Object.keys(schemas).length === 0 ? undefined : (Object.freeze(schemas) as Readonly<EventSchemas>)
  if (d.expose !== undefined) {
    const problem = exposeProblem(d.expose)
    if (problem !== undefined) throw new TypeError(`defineCommand: ${problem}`)
  }
  // 빈 객체 = 규칙 없음 (없는 것과 같다)
  const expose = d.expose === undefined || Object.keys(d.expose).length === 0 ? undefined : (Object.freeze({ ...d.expose }) as Exposure)
  if (d.authorize !== undefined && typeof d.authorize !== "function") {
    throw new TypeError("defineCommand: authorize must be a function")
  }
  const authorize = d.authorize
  if (d.needsApproval !== undefined && typeof d.needsApproval !== "boolean" && typeof d.needsApproval !== "function") {
    throw new TypeError("defineCommand: needsApproval must be a boolean or a function")
  }
  // 항상 필요 = requiresConfirmation (정규형). 조건식은 항상 필요가 아닐 때만 남긴다
  if (d.http !== undefined) {
    const problem = commandHttpProblem(d.http)
    if (problem !== undefined) throw new TypeError(`defineCommand: ${problem}`)
  }
  const http = d.http === undefined ? undefined : normalizeHttp(d.http)
  if (d.deprecated !== undefined) {
    const problem = deprecationProblem(d.deprecated)
    if (problem !== undefined) throw new TypeError(`defineCommand: ${problem}`)
  }
  const deprecated = normalizeDeprecation(d.deprecated)
  // 형식 검사는 Registry 생성 (INVALID_UI 빌드 오류 · 로드 오류). 여기서는 선언 값의 사본만
  const ui = d.ui === undefined ? undefined : copyUi(d.ui)
  // 검사는 Registry 생성 (INVALID_EXTENSION). 여기서는 사본만
  const extensions = d.extensions === undefined ? undefined : (copyUi(d.extensions as never) as Readonly<CommandExtensions>)
  const alwaysApproval = d.requiresConfirmation === true || d.needsApproval === true
  const approvalCondition = !alwaysApproval && typeof d.needsApproval === "function" ? d.needsApproval : undefined
  const execute = d.execute
  return Object.freeze({
    [COMMAND]: true as const,
    description: d.description,
    ...(d.title !== undefined ? { title: d.title } : {}),
    ...(d.icons !== undefined ? { icons: copyIcons(d.icons) } : {}),
    input: d.input,
    output: d.output,
    readOnly: d.readOnly === true,
    destructive: d.destructive === true,
    requiresConfirmation: alwaysApproval,
    ...(approvalCondition
      ? {
          needsApproval(input: z.output<I>, ctx: CommandContext) {
            return approvalCondition.call(definition, input, ctx)
          },
        }
      : {}),
    scopes: Object.freeze([...(d.scopes ?? [])]),
    examples: Object.freeze([...(d.examples ?? [])]),
    positional: Object.freeze([...(d.positional ?? [])]),
    aliases: Object.freeze([...(d.aliases ?? [])]),
    ...(task ? { task } : {}),
    ...(audit ? { audit } : {}),
    ...(expose ? { expose } : {}),
    ...(d.tool === "standalone" ? { tool: "standalone" as const } : {}),
    ...(authorize
      ? {
          authorize(input: z.output<I>, ctx: CommandContext) {
            return authorize.call(definition, input, ctx)
          },
        }
      : {}),
    ...(http !== undefined ? { http } : {}),
    ...(deprecated ? { deprecated } : {}),
    ...(ui !== undefined ? { ui } : {}),
    ...(extensions !== undefined ? { extensions } : {}),
    ...(events !== undefined ? { events } : {}),
    execute(input: z.output<I>, ctx: CommandContext) {
      return execute.call(definition, input, ctx)
    },
  })
}

/** task: true | { ttlMs } → TaskOptions. false · undefined = 없음, 그 외 = TypeError */
function taskOptions(value: unknown): TaskOptions | undefined {
  if (value === undefined || value === false) return undefined
  if (value === true) return Object.freeze({ ttlMs: DEFAULT_TASK_TTL_MS })
  const ttlMs = (value as { ttlMs?: unknown } | null)?.ttlMs
  if (typeof value !== "object" || !Number.isSafeInteger(ttlMs) || (ttlMs as number) <= 0) {
    throw new TypeError("defineCommand: task must be true or { ttlMs: <positive integer> }")
  }
  return Object.freeze({ ttlMs: ttlMs as number })
}

/** ui · extensions 선언의 얼린 사본 (JSON 값). 복제할 수 없는 값 (함수 등) = 그대로 (형식 검사가 거부한다) */
function copyUi(value: string | CommandUi): string | Readonly<CommandUi> {
  if (typeof value !== "object" || value === null) return value
  try {
    return deepFreeze(structuredClone(value))
  } catch {
    return value
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const v of Object.values(value)) deepFreeze(v)
    Object.freeze(value)
  }
  return value
}

export function isCommand(value: unknown): value is Command {
  return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[COMMAND] === true
}

function isObjectSchema(value: unknown): value is InputSchema {
  const def = (value as { _zod?: { def?: { type?: unknown } } } | undefined)?._zod?.def
  return def?.type === "object" && typeof (value as { safeParseAsync?: unknown }).safeParseAsync === "function"
}
