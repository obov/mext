import type { McpAuthContext, McpAuthRequest } from "../mcp/http.ts"
import type { Principal } from "../principal.ts"
import { isSegment } from "../ids.ts"
import { isDate, VERSION_NAME, versionNumber } from "./definition.ts"

/**
 * mext.config.ts 의 api (HTTP API, specs/http.md §2 · §6.1) 와 meta (§9).
 * 없음 = HTTP API · 루트 메타 없음 (지금과 같은 동작)
 */

export type ApiVersionStatus = "current" | "deprecated" | "retired"

export interface ApiVersionConfig {
  status: ApiVersionStatus
  /** deprecated 필수 · retired 선택. YYYY-MM-DD (Deprecation 헤더) */
  deprecatedAt?: string
  /** deprecated · retired 선택. YYYY-MM-DD (Sunset 헤더) */
  sunset?: string
}

export interface ApiOpenApiConfig {
  /** 문서 info.title. 기본 = mcp.name 또는 package.json name */
  title?: string
  /** 문서에 싣는 명령어 = 이 표면 중 하나에서라도 보이는 것 (expose). 기본 ["http"] */
  surfaces?: string[]
  /** 쿠키 세션 인증의 쿠키 이름 (securitySchemes cookie) */
  cookie?: string
  /** openapi.json · docs 공개 범위. 기본 "public" */
  access?: "public" | "auth"
}

export interface ApiConfigObject {
  /** 버전 → 상태. 이름 = v<N>. current 정확히 1개 = 가장 큰 N */
  versions: Record<string, ApiVersionConfig>
  /** 버전 접두 앞 경로 (장착 경로). 기본 "" */
  basePath?: string
  /** HTTP API 의 주체 생성. 없으면 최상위 auth. req.surface = "http" */
  auth?: (req: McpAuthRequest, ctx: McpAuthContext) => Principal | Promise<Principal>
  openapi?: ApiOpenApiConfig
  /** Scalar 화면 경로 ({basePath} 뒤). 기본 "/docs". false = 없음 */
  docs?: string | false
  /** 변환 파일 · 스냅샷 폴더 (프로젝트 루트 기준). 기본 "versions" */
  versionsDir?: string
}

/** true = { versions: { v1: { status: "current" } } } */
export type ApiConfig = true | ApiConfigObject

/** 루트 메타 · /health 공개 범위 (§9). false (기본) = 없음 */
export type MetaAccess = "public" | "auth" | false

export interface ResolvedApiVersion {
  name: string
  number: number
  status: ApiVersionStatus
  deprecatedAt?: string
  sunset?: string
}

/** 정규화한 api 설정 */
export interface ResolvedApi {
  /** N 오름차순 */
  versions: ResolvedApiVersion[]
  current: string
  basePath: string
  docs: string | false
  versionsDir: string
  openapi: { title?: string; surfaces: string[]; cookie?: string; access: "public" | "auth" }
  auth?: (req: McpAuthRequest, ctx: McpAuthContext) => Principal | Promise<Principal>
}

/** .mext/manifest.json 의 api (함수 없음) */
export interface ManifestApi {
  basePath: string
  current: string
  docs: string | false
  versions: { version: string; status: ApiVersionStatus; deprecatedAt?: string; sunset?: string }[]
}

const API_KEYS = ["versions", "basePath", "auth", "openapi", "docs", "versionsDir"]
const VERSION_KEYS = ["status", "deprecatedAt", "sunset"]
const OPENAPI_KEYS = ["title", "surfaces", "cookie", "access"]
const PATH_SEGMENT = /^[A-Za-z0-9._~-]+$/

/** api 형식 문제. 없으면 undefined. 메시지는 "api." 로 시작 */
export function apiConfigProblem(value: unknown): string | undefined {
  if (value === true) return undefined
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "api must be true or an object ({ versions, basePath, … })"
  const a = value as Record<string, unknown>
  const unknown = Object.keys(a).filter((k) => !API_KEYS.includes(k))
  if (unknown.length > 0) return `api: unknown key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`
  const versions = a.versions
  if (typeof versions !== "object" || versions === null || Array.isArray(versions) || Object.keys(versions).length === 0) {
    return 'api.versions must be a non-empty object (e.g. { v1: { status: "current" } })'
  }
  const entries = Object.entries(versions as Record<string, unknown>)
  for (const [name, v] of entries) {
    if (!VERSION_NAME.test(name)) return `api.versions: "${name}" is not a version name (v1, v2, …)`
    if (typeof v !== "object" || v === null || Array.isArray(v)) return `api.versions.${name} must be an object ({ status })`
    const vv = v as Record<string, unknown>
    const extra = Object.keys(vv).filter((k) => !VERSION_KEYS.includes(k))
    if (extra.length > 0) return `api.versions.${name}: unknown key${extra.length === 1 ? "" : "s"}: ${extra.join(", ")}`
    if (vv.status !== "current" && vv.status !== "deprecated" && vv.status !== "retired") {
      return `api.versions.${name}.status must be "current", "deprecated" or "retired"`
    }
    if (vv.status === "current" && (vv.deprecatedAt !== undefined || vv.sunset !== undefined)) {
      return `api.versions.${name}: a current version has no deprecatedAt · sunset`
    }
    if (vv.status === "deprecated" && vv.deprecatedAt === undefined) return `api.versions.${name}.deprecatedAt is required (YYYY-MM-DD)`
    if (vv.deprecatedAt !== undefined && !isDate(vv.deprecatedAt)) return `api.versions.${name}.deprecatedAt must be a date (YYYY-MM-DD)`
    if (vv.sunset !== undefined && !isDate(vv.sunset)) return `api.versions.${name}.sunset must be a date (YYYY-MM-DD)`
  }
  const current = entries.filter(([, v]) => (v as ApiVersionConfig).status === "current").map(([n]) => n)
  if (current.length !== 1) return `api.versions must have exactly one current version (found ${current.length === 0 ? "none" : current.join(", ")})`
  const highest = entries.map(([n]) => n).sort((x, y) => versionNumber(y)! - versionNumber(x)!)[0]!
  if (current[0] !== highest) return `api.versions: the current version (${current[0]}) must be the highest (${highest})`
  if (a.basePath !== undefined) {
    const bp = a.basePath
    if (typeof bp !== "string" || (bp !== "" && (!bp.startsWith("/") || bp.endsWith("/") || !bp.slice(1).split("/").every((s) => PATH_SEGMENT.test(s))))) {
      return 'api.basePath must be "" or a path like "/api" (no trailing "/")'
    }
    if (bp === "/mcp" || bp.startsWith("/mcp/") || bp.startsWith("/.well-known")) return `api.basePath ${bp} conflicts with a mext path`
  }
  if (a.auth !== undefined && typeof a.auth !== "function") return "api.auth must be a function"
  if (a.docs !== undefined && a.docs !== false) {
    const d = a.docs
    if (typeof d !== "string" || !d.startsWith("/") || d === "/" || d.endsWith("/") || !d.slice(1).split("/").every((s) => PATH_SEGMENT.test(s))) {
      return 'api.docs must be false or a path like "/docs"'
    }
    const first = d.slice(1).split("/")[0]!
    if (VERSION_NAME.test(first) || d === "/openapi.json") return `api.docs ${d} conflicts with an API path (/v<N>/… · /openapi.json)`
  }
  if (a.versionsDir !== undefined && (typeof a.versionsDir !== "string" || a.versionsDir === "")) return "api.versionsDir must be a non-empty string"
  if (a.openapi !== undefined) {
    const o = a.openapi
    if (typeof o !== "object" || o === null || Array.isArray(o)) return "api.openapi must be an object ({ title, surfaces, cookie, access })"
    const oo = o as Record<string, unknown>
    const extra = Object.keys(oo).filter((k) => !OPENAPI_KEYS.includes(k))
    if (extra.length > 0) return `api.openapi: unknown key${extra.length === 1 ? "" : "s"}: ${extra.join(", ")}`
    if (oo.title !== undefined && (typeof oo.title !== "string" || oo.title === "")) return "api.openapi.title must be a non-empty string"
    if (oo.surfaces !== undefined) {
      if (!Array.isArray(oo.surfaces) || oo.surfaces.length === 0) return 'api.openapi.surfaces must be a non-empty array of surface names (e.g. ["http", "web"])'
      const bad = (oo.surfaces as unknown[]).find((s) => typeof s !== "string" || !isSegment(s))
      if (bad !== undefined) return `api.openapi.surfaces: ${JSON.stringify(bad)} is not a surface name (kebab-case)`
    }
    if (oo.cookie !== undefined && (typeof oo.cookie !== "string" || oo.cookie === "")) return "api.openapi.cookie must be a cookie name"
    if (oo.access !== undefined && oo.access !== "public" && oo.access !== "auth") return 'api.openapi.access must be "public" or "auth"'
  }
  return undefined
}

/** meta 형식 문제. 없으면 undefined */
export function metaProblem(value: unknown): string | undefined {
  if (value === "public" || value === "auth" || value === false) return undefined
  return 'meta must be "public", "auth" or false'
}

/** 검증된 api 설정 → 정규형. 없음 = undefined */
export function resolveApi(api: ApiConfig | undefined): ResolvedApi | undefined {
  if (api === undefined) return undefined
  const a: ApiConfigObject = api === true ? { versions: { v1: { status: "current" } } } : api
  const versions = Object.entries(a.versions)
    .map(([name, v]) => ({
      name,
      number: versionNumber(name)!,
      status: v.status,
      ...(v.deprecatedAt !== undefined ? { deprecatedAt: v.deprecatedAt } : {}),
      ...(v.sunset !== undefined ? { sunset: v.sunset } : {}),
    }))
    .sort((x, y) => x.number - y.number)
  return {
    versions,
    current: versions.find((v) => v.status === "current")!.name,
    basePath: a.basePath ?? "",
    docs: a.docs === undefined ? "/docs" : a.docs,
    versionsDir: a.versionsDir ?? "versions",
    openapi: {
      ...(a.openapi?.title !== undefined ? { title: a.openapi.title } : {}),
      surfaces: [...(a.openapi?.surfaces ?? ["http"])],
      ...(a.openapi?.cookie !== undefined ? { cookie: a.openapi.cookie } : {}),
      access: a.openapi?.access ?? "public",
    },
    ...(a.auth ? { auth: a.auth } : {}),
  }
}

/** manifest 용 (함수 · 문서 설정 제외) */
export function manifestApi(api: ResolvedApi): ManifestApi {
  return {
    basePath: api.basePath,
    current: api.current,
    docs: api.docs,
    versions: api.versions.map((v) => ({
      version: v.name,
      status: v.status,
      ...(v.deprecatedAt !== undefined ? { deprecatedAt: v.deprecatedAt } : {}),
      ...(v.sunset !== undefined ? { sunset: v.sunset } : {}),
    })),
  }
}
