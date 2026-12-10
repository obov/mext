import type { OAuthAuthorizationServerMetadata, OAuthResourceOptions } from "./mcp/http.ts"
import type { ReservedRoutePath } from "./mcp/constants.ts"
import { OAUTH_AUTHORIZATION_SERVER_PREFIX } from "./mcp/constants.ts"

/**
 * oauth.authorizationServerMetadata (RFC 8414 §2) 검증 · 경로 계산. 정적 객체, 그 외 필드 (RFC 8414 · 확장) = 통과.
 * 오류 메시지 = 키 경로 + 이유 + 고치는 법 (mext.config.ts 설정 오류로 던져진다)
 */

const KEY = "oauth.authorizationServerMetadata"
const URL_FIELDS = ["authorization_endpoint", "token_endpoint", "jwks_uri", "registration_endpoint"] as const
/** http 를 허용하는 loopback 호스트 (oauth · server.publicUrl 공통 규칙, 한 곳 정의) */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"])

/** 절대 URL 이면 undefined, 아니면 이유. https 필수, http = loopback 호스트만 */
function urlProblem(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "") return "must be an absolute URL string"
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return "must be an absolute URL (https://auth.example.com/...)"
  }
  if (url.protocol === "https:") return undefined
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) return undefined
  return "must use https (http is allowed only for localhost · 127.0.0.1 · [::1])"
}

const trimSlash = (s: string): string => s.replace(/\/+$/, "")

/** 문제 없음 = undefined, 첫 문제 = 메시지 (키 경로 · 이유 · 고치는 법) */
export function authorizationServerMetadataProblem(oauth: { authorizationServers: string[]; authorizationServerMetadata?: unknown }): string | undefined {
  const meta = oauth.authorizationServerMetadata
  if (meta === undefined) return undefined
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
    return `${KEY} must be an object (RFC 8414 metadata, snake_case fields: { issuer, authorization_endpoint, token_endpoint, response_types_supported, code_challenge_methods_supported })`
  }
  const m = meta as Record<string, unknown>
  if (m.issuer === undefined) return `${KEY}.issuer is required. Set it to the authorization server issuer URL (the same value as in oauth.authorizationServers)`
  const issuerProblem = urlProblem(m.issuer)
  if (issuerProblem) return `${KEY}.issuer ${issuerProblem}`
  const issuer = new URL(m.issuer as string)
  if (issuer.search !== "" || issuer.hash !== "" || (m.issuer as string).includes("?") || (m.issuer as string).includes("#")) {
    return `${KEY}.issuer must not have a query or fragment (RFC 8414 §2). Use "${issuer.origin}${issuer.pathname}"`
  }
  const listed = oauth.authorizationServers.map(trimSlash)
  if (!listed.includes(trimSlash(m.issuer as string))) {
    return `${KEY}.issuer "${m.issuer as string}" is not in oauth.authorizationServers. Add it there, or set issuer to one of: ${oauth.authorizationServers.join(", ")}`
  }
  for (const field of ["authorization_endpoint", "token_endpoint"] as const) {
    if (m[field] === undefined) return `${KEY}.${field} is required. Set it to the absolute URL of your ${field.replace("_", " ")}`
  }
  for (const field of URL_FIELDS) {
    if (m[field] === undefined) continue
    const problem = urlProblem(m[field])
    if (problem) return `${KEY}.${field} ${problem}`
  }
  const types = m.response_types_supported
  if (!Array.isArray(types) || types.length === 0 || !types.every((t) => typeof t === "string")) {
    return `${KEY}.response_types_supported must be a non-empty array of strings. Set it to ["code"]`
  }
  const methods = m.code_challenge_methods_supported
  if (!Array.isArray(methods) || !methods.includes("S256")) {
    return `${KEY}.code_challenge_methods_supported must include "S256" (MCP clients require PKCE S256). Set it to ["S256"]`
  }
  return undefined
}

/** RFC 8414 §3.1: issuer 경로를 well-known 뒤에 삽입 (https://h · https://h/ = /.well-known/oauth-authorization-server, https://h/tenant = …/tenant) */
export function authorizationServerMetadataPath(issuer: string): string {
  return `${OAUTH_AUTHORIZATION_SERVER_PREFIX}${trimSlash(new URL(issuer).pathname)}`
}

/** 설정이 있을 때만 응답하는 경로 = routes/ 가 쓸 수 없는 경로 (§12.4). 설정 없음 = 빈 목록 */
export function configReservedPaths(oauth: OAuthResourceOptions | undefined): ReservedRoutePath[] {
  const meta = oauth?.authorizationServerMetadata as OAuthAuthorizationServerMetadata | undefined
  if (meta === undefined || typeof meta.issuer !== "string") return []
  return [
    {
      path: authorizationServerMetadataPath(meta.issuer),
      prefix: false,
      label: `the authorization server metadata (${KEY})`,
      hint: `Use either ${KEY} or this route, not both (remove one)`,
    },
  ]
}
