/**
 * HTTP 데모 토큰. host = 화면을 띄우는 호스트 (모델 · 화면 · 사람이 한 토큰), viewer = 읽기 전용, other = 다른 사람 (web 표면).
 * 로컬 실측 전용 값이다. 공개 주소 (터널) 에 그대로 두지 않는다 (README L4 R1)
 */
export const DEMO_TOKENS = { host: "demo-host-token", viewer: "demo-viewer-token", other: "demo-other-token" } as const

/** inspect/profiles.json 이 읽는 환경변수 */
export const DEMO_ENV = { TODO_HOST_TOKEN: DEMO_TOKENS.host, TODO_VIEWER_TOKEN: DEMO_TOKENS.viewer, TODO_OTHER_TOKEN: DEMO_TOKENS.other } as const
