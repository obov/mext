/**
 * 데모 토큰. 이 예제에 공개된 고정 문자열이고 비밀이 아니다 (아무 권한도 지키지 않는다).
 * mext.config.ts 의 auth 가 이 문자열을 주체로 바꾸고, scripts/ 가 프로필의 환경변수를 이 값으로 채운다.
 * 실제 서비스 = 세션 · 서명된 토큰 검증 (03-auth-confirm)
 */
export const DEMO_TOKENS = {
  editor: "demo-editor-token",
  intern: "demo-intern-token",
  reader: "demo-reader-token",
  agent: "demo-agent-token",
  script: "demo-script-token",
} as const

export type DemoCaller = keyof typeof DEMO_TOKENS

/** inspect/profiles.json 이 참조하는 환경변수 이름 → 데모 값 */
export const DEMO_ENV: Record<string, string> = {
  ACTIONS_EDITOR_TOKEN: DEMO_TOKENS.editor,
  ACTIONS_INTERN_TOKEN: DEMO_TOKENS.intern,
  ACTIONS_READER_TOKEN: DEMO_TOKENS.reader,
  ACTIONS_AGENT_TOKEN: DEMO_TOKENS.agent,
  ACTIONS_SCRIPT_TOKEN: DEMO_TOKENS.script,
}
