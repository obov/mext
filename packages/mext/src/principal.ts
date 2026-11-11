import { userInfo } from "node:os"
import { isSegment } from "./ids.ts"

/** 행위자 종류. auth · localPrincipal 이 정한다 */
export type ActorKind = "human" | "agent" | "service" | "system"

/** 행위자. 서버 (auth · localPrincipal) 가 정한 값만. 클라이언트 신고 값으로 정하지 않는다 */
export interface Actor {
  kind: ActorKind
  /** 행위자 식별자 (사용자 ID · 에이전트 ID). principal.id 와 다를 수 있다 (에이전트가 사용자 계정으로 실행) */
  id?: string
}

const ACTOR_KINDS: readonly string[] = ["human", "agent", "service", "system"]

/** 요청 주체. 서버가 요청마다 생성 (HTTP · CLI 원격), 로컬 · stdio = kind local */
export interface Principal {
  /** "local:obov" | "user_123" | "anonymous" */
  id: string
  kind: "local" | "token" | "anonymous"
  /** "*" = 전체 */
  scopes: string[]
  /** 검증된 토큰 내용. 토큰 원문은 포함하지 않는다 */
  claims?: Record<string, unknown>
  /** 행위자 (ctx.caller.actor). 없음 = 미확정. mext 는 추정하지 않는다 */
  actor?: Actor
  /**
   * 논리 표면 (ctx.caller.surface). kebab-case 이름. 없음 = 어댑터 기본 (cli · mcp · stdio).
   * 같은 POST /mcp 요청을 호출자별로 나눌 때 auth 가 정한다 (예: 웹 앱 세션 = "web")
   */
  surface?: string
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

/**
 * principal.actor · surface 형식 문제. 없으면 undefined.
 * id · kind · scopes 는 검사하지 않는다 (auth 결과를 검사하지 않던 기존 동작 유지)
 */
export function callerFieldsProblem(value: unknown): string | undefined {
  const p = value as Partial<Principal> | null
  if (typeof p !== "object" || p === null) return "must be an object ({ id, kind, scopes })"
  if (p.surface !== undefined && (typeof p.surface !== "string" || !isSegment(p.surface))) {
    return 'surface must be a kebab-case name (e.g. "web")'
  }
  if (p.actor !== undefined) {
    const a = p.actor as Partial<Actor> | null
    if (typeof a !== "object" || a === null || !ACTOR_KINDS.includes(a.kind as string)) {
      return 'actor.kind must be "human", "agent", "service" or "system"'
    }
    if (a.id !== undefined && typeof a.id !== "string") return "actor.id must be a string"
  }
  return undefined
}

/** callerFieldsProblem 이 있으면 TypeError ("<source>: principal <문제>"). source = "auth" · "localPrincipal" */
export function assertCallerFields(value: unknown, source: string): asserts value is Principal {
  const problem = callerFieldsProblem(value)
  if (problem !== undefined) throw new TypeError(`${source}: principal ${problem}`)
}

function osUser(): string {
  try {
    return userInfo().username
  } catch {
    return process.env.USER ?? process.env.USERNAME ?? "unknown"
  }
}
