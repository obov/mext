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
  | "INVALID_CONFIG"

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
  }
  INVALID_ARGUMENT: {
    command: string
    /** 원본 입력에 없는 필수 필드 경로 */
    missing_fields: string[]
    issues: ArgumentIssue[]
    /** input JSON Schema 2020-12 */
    expected_schema: Record<string, unknown>
    examples: unknown[]
  }
  UNAUTHENTICATED: {
    reason: "missing_token" | "invalid_token"
    /** CLI 원격 실행: 토큰 발급 명령 (mext login --url <url>) */
    login?: string
  }
  PERMISSION_DENIED: {
    command: string
    /** anonymous = 인증 없는 주체의 readOnly 외 명령어 · read_only = readOnly 전용 호출 (split query) · scope = scopes 부족 */
    reason: "anonymous" | "read_only" | "scope"
    required_scopes: string[]
    held_scopes: string[]
  }
  /** ctx.ask 를 처리할 수 없는 실행 환경 (TTY 없는 CLI 등) */
  INPUT_UNAVAILABLE: {
    command: string
  }
  /** ctx.ask 거절 · 취소. confirm = requiresConfirmation 확인 거절 (실행 안 함), input = 입력 요청 거절 */
  INPUT_DECLINED: {
    command: string
    kind: "confirm" | "input"
  }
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
    return { code: this.code, message: this.message, ...this.details }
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
