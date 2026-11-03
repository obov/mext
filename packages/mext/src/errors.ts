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
      `mext 빌드 오류 ${issues.length}건\n` +
        issues.map((i) => `  ${i.code}${i.file ? ` ${i.file}` : ""}: ${i.message}`).join("\n"),
    )
    this.name = "MextBuildError"
    this.issues = issues
  }
}
