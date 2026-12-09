import { APPROVAL_META_KEY } from "./mcp/constants.ts"
export type BuildIssueCode =
  | "COMMANDS_DIR_MISSING"
  | "PATH_COLLISION"
  | "DUPLICATE_ID"
  | "INVALID_SEGMENT"
  | "INVALID_ALIAS"
  | "RESERVED_ID"
  | "ROOT_INDEX"
  | "INVALID_COMMAND"
  | "LOAD_FAILED"
  | "SCHEMA_UNREPRESENTABLE"
  | "CLI_UNCONVERTIBLE"
  | "BUNDLE_FAILED"
  | "FEEDBACK_DEV_ONLY"
  | "INVALID_CONFIG"
  | "INVALID_RESOURCE"
  | "INVALID_PROMPT"
  | "ROUTE_CONFLICT"
  | "DUPLICATE_ROUTE"
  | "INVALID_ROUTE"
  | "INVALID_HTTP"
  | "HTTP_CONFLICT"
  | "INVALID_DEPRECATION"
  | "INVALID_VERSION_FILE"
  | "INVALID_UI"
  | "INVALID_EXTENSION"
  | "INVALID_ICON"
  | "INVALID_SKILL"
  | "INVALID_PLUGIN"
  | "FEEDBACK_CONFLICT"
  | "INVALID_POLICY"

export interface BuildIssue {
  code: BuildIssueCode
  message: string
  /** commands/ 기준 상대 경로 (posix) */
  file?: string
  id?: string
}

/** 스캔 · Registry 생성의 빌드 오류. 발견한 문제를 모두 모아 한 번에 던진다 */
export class MextBuildError extends Error {
  readonly issues: readonly BuildIssue[]

  constructor(issues: readonly BuildIssue[]) {
    super(
      `mext build failed (${issues.length} issue${issues.length === 1 ? "" : "s"})\n` +
        issues.map((i) => `  ${i.code}${i.file ? ` ${i.file}` : ""}: ${i.message}`).join("\n"),
    )
    this.name = "MextBuildError"
    this.issues = issues
  }
}

export type MextErrorCode =
  | "UNKNOWN_COMMAND"
  | "INVALID_ARGUMENT"
  | "UNAUTHENTICATED"
  | "PERMISSION_DENIED"
  | "INPUT_UNAVAILABLE"
  | "INPUT_DECLINED"
  | "APPROVAL_REQUIRED"
  | "RATE_LIMITED"

export interface ArgumentIssue {
  /** 점 구분 경로. "" = 입력 전체 */
  path: string
  code: string
  message: string
}

export interface MextErrorDetails {
  UNKNOWN_COMMAND: {
    command: string
    /** 유사 정식 ID (가까운 순) */
    suggested: string[]
    /** 다음에 볼 help 대상. "help" (루트) · "help users" (네임스페이스) */
    usage: string
    /** dispatcher 로 부른 별도 도구 명령어 (spec §12.2) 만: 대신 부를 도구 이름 (= 정식 ID) */
    tool?: string
  }
  INVALID_ARGUMENT: {
    command: string
    /** 원본 입력에 없는 필수 필드 경로 */
    missing_fields: string[]
    issues: ArgumentIssue[]
    /** input JSON Schema 2020-12 */
    expected_schema: Record<string, unknown>
    examples: unknown[]
    /** HTTP API (specs/http.md §3.3 · §4.4) 의 요청 형식 오류. invalid_json = 본문 JSON 파싱 실패, input_state · input_responses = 입력 요청 헤더 */
    reason?: "invalid_json" | "input_state" | "input_responses"
  }
  UNAUTHENTICATED: {
    reason: "missing_token" | "invalid_token"
    /** CLI 원격 실행: 토큰 발급 명령 (mext login --url <url>) */
    login?: string
  }
  PERMISSION_DENIED: {
    command: string
    /**
     * anonymous = 인증 없는 주체의 readOnly 외 명령어 · read_only = readOnly 전용 호출 (split query) · scope = scopes 부족 ·
     * authorize = 명령어의 authorize 가드가 거부 (spec §4)
     */
    reason: "anonymous" | "read_only" | "scope" | "authorize"
    required_scopes: string[]
    held_scopes: string[]
  }
  /**
   * 사람의 승인 없이 실행할 수 없는 호출 (needsApproval · requiresConfirmation, spec §4 승인). PERMISSION_DENIED 와 달리 사람이 확인하면 실행된다.
   * unconfirmed = client 방식 표면인데 요청에 확인 표시가 없다 (확인받고 meta_key 에 { confirmed: true } 를 실어 다시 호출).
   * human_required = 이 호출자는 승인할 수 없다 (행위자가 agent · client 방식 표면에서 human 이 아님). 사람이 사람 표면에서 실행해야 한다
   */
  APPROVAL_REQUIRED: {
    command: string
    reason: "unconfirmed" | "human_required"
    /** reason unconfirmed: 확인 표시를 싣는 요청 params._meta 키 ("dev.mext/approval") */
    meta_key?: string
  }
  /** ctx.ask 를 처리할 수 없는 실행 환경 (TTY 없는 CLI 등) */
  INPUT_UNAVAILABLE: {
    command: string
    /** url 요청 (ctx.ask kind url) 의 URL. 사용자가 직접 열고 다시 실행 */
    url?: string
  }
  /** 호출 수 제한 초과 (feedback rateLimit, specs/feedback.md §7). retry_after_ms 뒤 다시 */
  RATE_LIMITED: {
    command: string
    retry_after_ms: number
  }
  /** ctx.ask 거절 · 취소. confirm = requiresConfirmation 확인 거절 (실행 안 함), input = 입력 요청 거절 */
  INPUT_DECLINED: {
    command: string
    kind: "confirm" | "input"
  }
}

/**
 * 오류 응답 본문에 mext 가 더하는 키 (feedback 실패 영수증, specs/feedback.md §4). 오류 객체별.
 * MextError · CommandError toJSON 과 어댑터의 EXECUTION_ERROR 본문 (errorExtras) 이 싣는다. details 의 같은 키보다 우선
 */
const extras = new WeakMap<object, Record<string, unknown>>()

export function attachErrorExtras(error: unknown, values: Record<string, unknown>): void {
  if (typeof error !== "object" || error === null) return
  extras.set(error, { ...extras.get(error), ...values })
}

/** 본문에 더할 키. 없음 = {} */
export function errorExtras(error: unknown): Record<string, unknown> {
  return (typeof error === "object" && error !== null && extras.get(error)) || {}
}

/** 구조화 오류. 어댑터는 code 로 분기하고 toJSON() 을 응답 본문으로 쓴다 */
export class MextError<C extends MextErrorCode = MextErrorCode> extends Error {
  readonly code: C
  readonly details: MextErrorDetails[C]

  constructor(code: C, message: string, details: MextErrorDetails[C]) {
    super(message)
    this.name = "MextError"
    this.code = code
    this.details = details
  }

  toJSON(): { code: C; message: string } & MextErrorDetails[C] {
    return { code: this.code, message: this.message, ...this.details, ...errorExtras(this) }
  }
}

export function isMextError<C extends MextErrorCode>(error: unknown, code?: C): error is MextError<C> {
  return error instanceof MextError && (code === undefined || error.code === code)
}

/** auth 단계에서 어댑터가 던지는 오류. anonymous 로 낮추지 않는다 */
export function unauthenticated(reason: MextErrorDetails["UNAUTHENTICATED"]["reason"]): MextError<"UNAUTHENTICATED"> {
  const message = reason === "missing_token" ? "Authentication required." : "Invalid authentication token."
  return new MextError("UNAUTHENTICATED", message, { reason })
}

/** ctx.ask 거절. AskHandler 가 input 요청 거절 · 취소에 던진다. invoke 는 requiresConfirmation 확인 거절에 던진다 */
export function inputDeclined(command: string, kind: "confirm" | "input"): MextError<"INPUT_DECLINED"> {
  const message =
    kind === "confirm" ? `${command} was not confirmed and did not run.` : `${command} requested input, but it was declined.`
  return new MextError("INPUT_DECLINED", message, { command, kind })
}

/** 승인 부족 (§4 승인). agent = 서버가 정한 행위자가 agent */
export function approvalRequired(
  command: string,
  reason: MextErrorDetails["APPROVAL_REQUIRED"]["reason"],
  options: { agent?: boolean } = {},
): MextError<"APPROVAL_REQUIRED"> {
  if (reason === "unconfirmed") {
    const key = APPROVAL_META_KEY
    return new MextError(
      "APPROVAL_REQUIRED",
      `${command} needs approval. Confirm with the person, then call again with _meta["${key}"] = { "confirmed": true }.`,
      { command, reason, meta_key: key },
    )
  }
  const message = options.agent
    ? `${command} needs approval from a person. An agent cannot approve it; a person has to run it.`
    : `${command} needs approval from a person, and this caller is not identified as one.`
  return new MextError("APPROVAL_REQUIRED", message, { command, reason })
}

/** mext 가 쓰는 오류 code. CommandError 로 만들 수 없다 */
export const RESERVED_ERROR_CODES: readonly string[] = [
  "UNKNOWN_COMMAND",
  "INVALID_ARGUMENT",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "INPUT_UNAVAILABLE",
  "INPUT_DECLINED",
  "APPROVAL_REQUIRED",
  "RATE_LIMITED",
  "EXECUTION_ERROR",
  "EXECUTION_FAILED",
  "INTERRUPTED",
  "BUILD_ERROR",
  "REMOTE_ERROR",
  // HTTP API (specs/http.md §3.3). REQUEST_REJECTED 본문은 routes/ · Host 검사도 쓴다
  "API_VERSION_RETIRED",
  "REQUEST_REJECTED",
]

const ERROR_CODE = /^[A-Z][A-Z0-9_]*$/

/** ctx.signal abort 원인 (specs/mext.md §4 ctx.signal) */
export type AbortKind = "cancelled" | "shutdown" | "disconnected"

/**
 * abort 된 ctx.signal.reason. Error 이고 name = "AbortError" (DOMException 판별 · throwIfAborted 호환).
 * cancelled = 요청자 취소, shutdown = 서버 종료, disconnected = 응답 연결 끊김
 */
export class AbortReason extends Error {
  readonly kind: AbortKind
  constructor(kind: AbortKind, message?: string) {
    super(message ?? DEFAULT_ABORT_MESSAGE[kind])
    this.name = "AbortError"
    this.kind = kind
  }
}

const DEFAULT_ABORT_MESSAGE: Record<AbortKind, string> = {
  cancelled: "Cancelled by the requester.",
  shutdown: "Server shutting down.",
  disconnected: "Client disconnected.",
}

export function isAbortReason(value: unknown): value is AbortReason {
  return value instanceof AbortReason
}

/**
 * 핸들러 정의 오류 (§4). 응답 본문 = { code, message, ...details } (MCP structuredContent.error · CLI --json).
 * code = 대문자 스네이크, mext 예약 code 불가 (TypeError). onCommandError 에 보고하지 않는다 (의도된 오류)
 */
export class CommandError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    if (typeof code !== "string" || !ERROR_CODE.test(code)) {
      throw new TypeError(`CommandError code must be UPPER_SNAKE_CASE (got ${JSON.stringify(code)})`)
    }
    if (RESERVED_ERROR_CODES.includes(code)) throw new TypeError(`CommandError code "${code}" is reserved by mext`)
    if (typeof details !== "object" || details === null || Array.isArray(details)) {
      throw new TypeError("CommandError details must be an object")
    }
    super(message)
    this.name = "CommandError"
    this.code = code
    this.details = details
  }

  toJSON(): { code: string; message: string } & Record<string, unknown> {
    return { ...this.details, ...errorExtras(this), code: this.code, message: this.message }
  }
}

export function isCommandError(error: unknown): error is CommandError {
  return error instanceof CommandError
}

/** 응답 본문으로 그대로 보내는 오류 (MextError · CommandError) */
export function isDeclaredError(error: unknown): error is MextError | CommandError {
  return error instanceof MextError || error instanceof CommandError
}
