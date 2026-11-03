/** 요청 주체. 서버가 요청마다 생성 (HTTP · CLI 원격), 로컬 · stdio = kind local */
export interface Principal {
  /** "local:obov" | "user_123" | "anonymous" */
  id: string
  kind: "local" | "token" | "anonymous"
  /** "*" = 전체 */
  scopes: string[]
  /** 검증된 토큰 내용. 토큰 원문은 포함하지 않는다 */
  claims?: Record<string, unknown>
}
