/**
 * HTTP 데모 토큰 (로컬 실측 전용 값. 공개 주소 · 운영에 그대로 두지 않는다).
 * ada · bob = 고객 (자기 주문만 받는다), ops = 운영 (모든 주문을 받는다), viewer = scopes 없음 (구독 불가)
 */
export const DEMO_TOKENS = { ada: "ada-token", bob: "bob-token", ops: "ops-token", viewer: "viewer-token" } as const

/** inspect/profiles.json 이 읽는 환경변수 */
export const DEMO_ENV = { ORDERS_ADA_TOKEN: DEMO_TOKENS.ada, ORDERS_BOB_TOKEN: DEMO_TOKENS.bob, ORDERS_OPS_TOKEN: DEMO_TOKENS.ops, ORDERS_VIEWER_TOKEN: DEMO_TOKENS.viewer } as const
