import type { Transport } from "./instrumentation.ts"
import type { Actor, Principal } from "./principal.ts"

/**
 * 호출자 맥락 (ctx.caller, spec §4). 서버가 정한 값 (surface · transport · actor) 과 자가 신고 값 (client) 을 나눈다.
 * 권한 · 노출 판정에는 surface · actor 만 쓴다
 */

/** 어댑터 기본 표면: mext run · 로컬 bin = cli, POST /mcp = mcp, stdio = stdio */
export type BuiltinSurface = "cli" | "mcp" | "stdio"

/** 논리 표면. 어댑터 기본 또는 auth · localPrincipal 이 principal.surface 로 정한 kebab-case 이름 (예: "web") */
export type Surface = BuiltinSurface | (string & {})

/**
 * 클라이언트가 보낸 MCP clientInfo 그대로. 자가 신고 값이라 검증되지 않는다.
 * 권한 · 노출 · 행위자 판정의 근거로 쓰지 않는다 (기록 · 표시용)
 */
export interface ReportedClient {
  name: string
  version?: string
}

export interface Caller {
  /** 논리 표면. principal.surface, 없으면 어댑터 기본 (cli · mcp · stdio) */
  surface: Surface
  /** 핸들러를 실행한 어댑터. principal.surface 와 무관 */
  transport: Transport
  /** principal.actor (auth · localPrincipal 이 정한 값). 없음 = 서버가 정하지 않음. mext 는 추정하지 않는다 */
  actor?: Actor
  /** 자가 신고 (ReportedClient). HTTP 2025 요청 · 로컬 CLI = 없음 */
  client?: ReportedClient
}

const DEFAULT_SURFACE: Readonly<Record<Transport, BuiltinSurface>> = { local: "cli", http: "mcp", stdio: "stdio" }

/** 어댑터 기본 표면 */
export function defaultSurface(transport: Transport): BuiltinSurface {
  return DEFAULT_SURFACE[transport]
}

/** 주체의 논리 표면: principal.surface, 없으면 어댑터 기본 */
export function surfaceOf(principal: Principal, transport: Transport): Surface {
  return principal.surface ?? defaultSurface(transport)
}

/** ctx.caller. actor = principal.actor 만 (client 신고 값은 행위자를 정하지 않는다) */
export function callerOf(principal: Principal, transport: Transport, client?: ReportedClient): Caller {
  return {
    surface: surfaceOf(principal, transport),
    transport,
    ...(principal.actor !== undefined ? { actor: principal.actor } : {}),
    ...(client !== undefined ? { client } : {}),
  }
}

/** 신고된 clientInfo → ReportedClient. name 이 문자열이 아니면 undefined, version 은 문자열일 때만 */
export function reportedClient(value: unknown): ReportedClient | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const { name, version } = value as { name?: unknown; version?: unknown }
  if (typeof name !== "string" || name === "") return undefined
  return typeof version === "string" ? { name, version } : { name }
}
