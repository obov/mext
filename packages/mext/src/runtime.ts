/**
 * 실행 중인 런타임 (§10 런타임). 안내 명령 (build Start: · mcp install stdio) 을 현재 런타임 기준으로 만든다
 */

export const isBun = process.versions.bun !== undefined

/** 파일 실행 명령 (node · bun) */
export const runtimeExec = isBun ? "bun" : "node"

/** 패키지 bin 실행 명령 (npx · bunx) */
export const packageExec = isBun ? "bunx" : "npx"

/** package.json engines.bun (@obov/mext · 고객 CLI 공통) */
export const BUN_ENGINE = ">=1.4"
