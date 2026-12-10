/**
 * server.publicUrl (공개 URL) 검증 · 정규화 · 요청별 결정 함수 (specs/mext.md §6).
 * 헤더 (X-Forwarded-* · Forwarded) 는 보지 않는다. 운영자가 정한 값 > 요청 URL origin.
 * ctx.publicUrl 접근자 등 후속 기능도 같은 함수를 쓴다
 */

import type { MextApp } from "./command.ts"
import type { McpAuthContext } from "./mcp/http.ts"
import { LOOPBACK_HOSTS } from "./oauth-metadata.ts"

const KEY = "server.publicUrl"

/** MCP 엔드포인트 경로 (resource 기본값의 path) */
const MCP_RESOURCE_PATH = "/mcp"

/** 문제 없음 = undefined, 첫 문제 = 메시지 (키 경로 · 이유 · 고치는 법) */
export function publicUrlProblem(value: unknown): string | undefined {
  const fix = "Set it to the public origin clients use, e.g. https://api.example.com"
  if (typeof value !== "string" || value === "") return `${KEY} must be an absolute URL string. ${fix}`
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return `${KEY} "${value}" must be an absolute URL (relative URLs are not allowed). ${fix}`
  }
  if (url.protocol === "https:") {
    // ok
  } else if (url.protocol === "http:") {
    if (!LOOPBACK_HOSTS.has(url.hostname)) return `${KEY} "${value}" must use https (http is allowed only for localhost · 127.0.0.1 · [::1]). Use https://${url.host}`
  } else {
    return `${KEY} "${value}" must use https (http is allowed only for localhost · 127.0.0.1 · [::1]). ${fix}`
  }
  if (url.username !== "" || url.password !== "") return `${KEY} "${value}" must not contain userinfo (user:password@). Remove it`
  if (value.includes("?")) return `${KEY} "${value}" must not contain a query. Remove everything from "?"`
  if (value.includes("#")) return `${KEY} "${value}" must not contain a fragment. Remove everything from "#"`
  if (url.pathname !== "/" || /^[a-z]+:\/\/[^/]*\/[^/]/i.test(value)) {
    return `${KEY} "${value}" must not contain a path (only the origin, optionally ending with "/"). Use ${url.origin}; set oauth.resource to change the resource path`
  }
  return undefined
}

/** 검증 후 정규화한 공개 URL = 끝 "/" 없는 origin. 위반 = TypeError (설정 오류와 같은 메시지) */
export function normalizePublicUrl(value: string): string {
  const problem = publicUrlProblem(value)
  if (problem !== undefined) throw new TypeError(problem)
  return new URL(value).origin
}

/** 실효 공개 URL (origin) = server.publicUrl > 요청 URL origin. publicUrl 은 정규화된 값 */
export function effectivePublicUrl(publicUrl: string | undefined, requestUrl: URL): string {
  return publicUrl !== undefined ? new URL(publicUrl).origin : requestUrl.origin
}

/** 실효 resource = oauth.resource > server.publicUrl + /mcp > 요청 URL origin + /mcp */
export function effectiveResource(resource: string | undefined, publicUrl: string | undefined, requestUrl: URL): string {
  return resource ?? `${effectivePublicUrl(publicUrl, requestUrl)}${MCP_RESOURCE_PATH}`
}

/** 공개 origin 문자열 → URL (href 끝 "/"). 접근마다 새 객체 */
export function publicUrlFromOrigin(origin: string): URL {
  return new URL(`${origin}/`)
}

/** 요청의 실효 공개 URL (URL 객체, href 끝 "/"). route · auth · 명령어 ctx.publicUrl 이 같은 결정을 쓴다 */
export function effectivePublicUrlObject(publicUrl: string | undefined, requestUrl: URL): URL {
  return publicUrlFromOrigin(effectivePublicUrl(publicUrl, requestUrl))
}

/**
 * auth 의 두 번째 인자 (McpAuthContext). publicUrl = 접근마다 새 URL (실효 공개 URL), resource = 실효 resource (oauth 없음 = 생략).
 * resource 는 호출자가 effectiveResource 로 계산해 넘긴다 (PRM resource 와 같은 값)
 */
export function authContextOf(app: () => Promise<MextApp | undefined>, publicUrl: string | undefined, requestUrl: URL, resource?: string): McpAuthContext {
  return {
    app,
    get publicUrl() {
      return effectivePublicUrlObject(publicUrl, requestUrl)
    },
    ...(resource !== undefined ? { resource } : {}),
  }
}
