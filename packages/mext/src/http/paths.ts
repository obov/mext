import { MextBuildError, type BuildIssue } from "../errors.ts"
import type { JsonSchema, RegisteredCommand, Registry } from "../registry.ts"
import { resolveApi, type ApiConfig, type ResolvedApi } from "./config.ts"
import { PATH_PARAM, pathParams, versionNumber, type HttpMethod } from "./definition.ts"

/**
 * HTTP API 경로 표 (specs/http.md §3.1) 와 빌드 시 검사.
 * 명령어 하나 = 버전마다 (since · until 범위, retired 제외) http.path 경로 1개 + 기본 경로 POST /actions/<id>.
 * 이전 버전의 경로 차이 (변환 파일의 http, §7) 는 아직 없다: 모든 버전이 명령어의 http 를 쓴다
 */

export interface HttpPathEntry {
  /** 정식 명령어 ID */
  command: string
  method: HttpMethod
  /** 버전 접두 뒤 경로 ("/users/{id}"). 기본 = /actions/<id> */
  path: string
  /** {name} 변수 (등장 순) */
  params: string[]
  /** http.path 가 없어 기본 경로만 있는 명령어 */
  action: boolean
}

/** 버전 이름 → 그 버전의 경로 (명령어 ID 순). retired 버전 = 빈 목록 */
export type HttpPathTable = ReadonlyMap<string, readonly HttpPathEntry[]>

/** 기본 경로 (B5: http.path 가 있어도 항상 열림) */
export function actionPath(id: string): string {
  return `/actions/${id}`
}

/** 버전 접두 뒤 첫 세그먼트로 쓸 수 없는 이름 (mext 가 쓴다) */
const RESERVED_FIRST = ["actions", "tasks"]

/**
 * 명령어의 HTTP 검사 · 경로 표. api 없음 = 명령어 단위 검사만 (deprecated.replacement · http 형식의 입력 스키마 대조), 표 없음.
 * routes = 빌드 · 스캔한 route 경로 ([name] 형식, mext.md §12.4)
 */
export function httpPaths(
  registry: Registry,
  api: ResolvedApi | undefined,
  routes: readonly { path: string; file?: string }[] = [],
): { table: HttpPathTable | undefined; issues: BuildIssue[] } {
  const issues: BuildIssue[] = []
  const valid = new Map<string, RegisteredCommand>()
  for (const entry of registry.commands.values()) {
    const before = issues.length
    commandIssues(entry, registry, api, issues)
    if (issues.length === before) valid.set(entry.id, entry)
  }
  if (!api) return { table: undefined, issues }

  const table = new Map<string, HttpPathEntry[]>()
  for (const version of api.versions) {
    const rows: HttpPathEntry[] = []
    table.set(version.name, rows)
    if (version.status === "retired") continue
    const seen = new Map<string, HttpPathEntry>()
    for (const entry of valid.values()) {
      const http = entry.command.http
      if (http === false || !inRange(http, version.number)) continue
      const custom = http?.path !== undefined
      const row: HttpPathEntry = {
        command: entry.id,
        method: http?.method ?? "POST",
        path: http?.path ?? actionPath(entry.id),
        params: custom ? pathParams(http.path!) : [],
        action: !custom,
      }
      // 같은 메서드 + 같은 경로 모양 ({name} 이름만 다른 것 포함) = 충돌
      const key = `${row.method} ${shapeOf(row.path)}`
      const prev = seen.get(key)
      if (prev) {
        issues.push({
          code: "HTTP_CONFLICT",
          message: `${version.name}: ${row.method} ${row.path} (${row.command}) conflicts with ${prev.method} ${prev.path} (${prev.command})`,
          id: entry.id,
          ...fileOf(entry),
        })
        continue
      }
      seen.set(key, row)
      rows.push(row)
    }
  }

  // routes/ 가 HTTP API 경로를 만들면 충돌 (리터럴 접두만. 동적 세그먼트 route 는 HTTP API 뒤에서 매칭된다)
  const reserved = [
    ...api.versions.map((v) => `${api.basePath}/${v.name}`),
    `${api.basePath}/openapi.json`,
    ...(api.docs === false ? [] : [`${api.basePath}${api.docs}`]),
  ]
  for (const route of routes) {
    const hit = reserved.find((r) => route.path === r || route.path.startsWith(`${r}/`))
    if (hit !== undefined) {
      issues.push({
        code: "ROUTE_CONFLICT",
        message: `route ${route.path} conflicts with the HTTP API path ${hit}`,
        id: route.path,
        ...(route.file !== undefined ? { file: route.file } : {}),
      })
    }
  }
  return { table, issues }
}

function commandIssues(entry: RegisteredCommand, registry: Registry, api: ResolvedApi | undefined, issues: BuildIssue[]): void {
  const c = entry.command
  const fail = (code: BuildIssue["code"], message: string): void => {
    issues.push({ code, message, id: entry.id, ...fileOf(entry) })
  }
  const replacement = c.deprecated?.replacement
  if (replacement !== undefined) {
    if (replacement === entry.id) fail("INVALID_DEPRECATION", "deprecated.replacement is the command itself")
    else if (!registry.commands.has(replacement)) fail("INVALID_DEPRECATION", `deprecated.replacement ${replacement} is not a command`)
  }
  const http = c.http
  if (http === undefined || http === false) return
  if (http.method === "GET" && !c.readOnly) fail("INVALID_HTTP", "http.method GET is for readOnly commands only")
  const properties = propertiesOf(entry.inputSchema)
  if (http.path !== undefined) {
    const first = http.path.slice(1).split("/")[0]!
    // /openapi.json 은 세그먼트 규칙 (kebab-case) 으로 만들 수 없다
    if (RESERVED_FIRST.includes(first)) fail("INVALID_HTTP", `http.path ${http.path} is reserved (/actions/** · /tasks/**)`)
    for (const name of pathParams(http.path)) {
      const schema = properties[name]
      if (schema === undefined) fail("INVALID_HTTP", `http.path {${name}} is not an input key`)
      else if (!isPathScalar(schema)) fail("INVALID_HTTP", `http.path {${name}} must be a string, number, integer or string enum input`)
    }
  }
  // GET · DELETE = 입력이 query 문자열 (§3.2): 원시 타입 · 원시 타입 배열만
  if (http.method === "GET" || http.method === "DELETE") {
    const params = new Set(http.path === undefined ? [] : pathParams(http.path))
    for (const [key, schema] of Object.entries(properties)) {
      if (params.has(key) || isQueryValue(schema)) continue
      fail("INVALID_HTTP", `input ${key} cannot be sent as a query parameter (${http.method}); use POST or a primitive type`)
    }
  }
  if (api) {
    const names = new Set(api.versions.map((v) => v.name))
    for (const key of ["since", "until"] as const) {
      const v = http[key]
      if (v !== undefined && !names.has(v)) fail("INVALID_HTTP", `http.${key} ${v} is not in api.versions`)
    }
  }
}

function inRange(http: { since?: string; until?: string } | undefined, n: number): boolean {
  if (http?.since !== undefined && n < versionNumber(http.since)!) return false
  if (http?.until !== undefined && n > versionNumber(http.until)!) return false
  return true
}

function shapeOf(path: string): string {
  return path
    .split("/")
    .map((s) => (PATH_PARAM.test(s) ? "{}" : s))
    .join("/")
}

function fileOf(entry: RegisteredCommand): { file?: string } {
  return entry.file !== undefined ? { file: entry.file } : {}
}

function propertiesOf(schema: JsonSchema): Record<string, JsonSchema> {
  const p = schema.properties
  return p !== null && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, JsonSchema>) : {}
}

const SCALAR_TYPES = ["string", "number", "integer"]

/** 경로 변수: string · number · integer · 문자열 enum (const 포함) */
function isPathScalar(schema: JsonSchema): boolean {
  if (typeof schema.type === "string" && SCALAR_TYPES.includes(schema.type)) return true
  if (Array.isArray(schema.enum)) return schema.enum.length > 0 && schema.enum.every((v) => typeof v === "string")
  return typeof schema.const === "string"
}

/** query 값: 원시 타입 (boolean 포함) · 원시 타입 enum · 원시 타입 배열 */
function isQueryValue(schema: JsonSchema): boolean {
  if (isPrimitive(schema)) return true
  if (schema.type === "array" && schema.items !== null && typeof schema.items === "object" && !Array.isArray(schema.items)) {
    return isPrimitive(schema.items as JsonSchema)
  }
  return false
}

function isPrimitive(schema: JsonSchema): boolean {
  if (typeof schema.type === "string" && [...SCALAR_TYPES, "boolean"].includes(schema.type)) return true
  const prim = (v: unknown): boolean => typeof v === "string" || typeof v === "number" || typeof v === "boolean"
  if (Array.isArray(schema.enum)) return schema.enum.length > 0 && schema.enum.every(prim)
  return schema.const !== undefined && prim(schema.const)
}

/** 소스 실행 (mext dev · mext serve) 의 검사: 문제가 있으면 MextBuildError (로드 오류). 반환 = 정규화한 api · 경로 표 */
export function assertHttpPaths(
  registry: Registry,
  api: ApiConfig | undefined,
  routes: readonly { path: string; file?: string }[],
): { api: ResolvedApi | undefined; table: HttpPathTable | undefined } {
  const resolved = resolveApi(api)
  const { table, issues } = httpPaths(registry, resolved, routes)
  if (issues.length > 0) throw new MextBuildError(issues)
  return { api: resolved, table }
}
