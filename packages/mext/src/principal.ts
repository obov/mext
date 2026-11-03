import { userInfo } from "node:os"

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

/** 인증 없는 주체. scopes 없음 → readOnly 명령어만 */
export const ANONYMOUS: Principal = Object.freeze({
  id: "anonymous",
  kind: "anonymous",
  scopes: Object.freeze([]) as unknown as string[],
}) as Principal

/** 로컬 · stdio 실행의 기본 주체: { id: "local:<OS 사용자>", kind: "local", scopes: ["*"] } */
export function localPrincipal(user: string = osUser()): Principal {
  return { id: `local:${user}`, kind: "local", scopes: ["*"] }
}

/** "*" = 전체 */
export function hasScope(principal: Principal, scope: string): boolean {
  return principal.scopes.includes("*") || principal.scopes.includes(scope)
}

function osUser(): string {
  try {
    return userInfo().username
  } catch {
    return process.env.USER ?? process.env.USERNAME ?? "unknown"
  }
}
