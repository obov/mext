import { MextBuildError, type BuildIssue } from "../errors.ts"
import type { JsonSchema, RegisteredCommand, Registry } from "../registry.ts"
import { resolveApi, type ApiConfig, type ResolvedApi } from "./config.ts"
import { PATH_PARAM, pathParams, versionNumber, type CommandHttp, type HttpMethod } from "./definition.ts"
import type { VersionFileEntry } from "./version.ts"

/**
 * HTTP API 경로 표 (specs/http.md §3.1 · §7) 와 빌드 시 검사.
 * 명령어 하나 = 버전마다 (since · until 범위, retired 제외) http.path 경로 1개 + 기본 경로 POST /actions/<id>.
 * 이전 버전 = current 부터 내려가며 변환 파일의 http (키마다 덮어쓴다) · input · output 스키마를 적용한 모양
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
  /** 이 버전의 입력 · 출력 스키마 (변환 파일이 없으면 다음 버전 = 결국 명령어) */
  inputSchema: JsonSchema
  outputSchema?: JsonSchema
  /** 이 버전의 http.errors */
  errors?: Readonly<Record<string, number>>
  /** 이 버전 → current 사이의 변환 파일 (오름차순). current = 빈 목록 */
  files: readonly VersionFileEntry[]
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
  versionFiles: readonly VersionFileEntry[] = [],
): { table: HttpPathTable | undefined; issues: BuildIssue[] } {
  const issues: BuildIssue[] = []
  const valid = new Map<string, RegisteredCommand>()
  for (const entry of registry.commands.values()) {
    const before = issues.length
    commandIssues(entry, registry, api, issues)
    if (issues.length === before) valid.set(entry.id, entry)
  }
  if (!api) return { table: undefined, issues }

  // 버전마다 명령어의 모양: current = 명령어, 아래 버전 = 위 버전 모양 + 그 버전 변환 파일
  const versionFileOf = new Map(versionFiles.map((f) => [`${f.version} ${f.command}`, f]))
  const shapes = new Map<string, Map<string, VersionShape>>()
  const descending = api.versions.filter((v) => v.status !== "retired").reverse()
  for (const entry of valid.values()) {
    const http = entry.command.http
    if (http === false) continue
    let shape: VersionShape = {
      http: { ...(http?.method ? { method: http.method } : {}), ...(http?.path ? { path: http.path } : {}), ...(http?.errors ? { errors: http.errors } : {}) },
      inputSchema: entry.inputSchema,
      ...(entry.outputSchema ? { outputSchema: entry.outputSchema } : {}),
      files: [],
    }
    for (const version of descending) {
      const file = versionFileOf.get(`${version.name} ${entry.id}`)
      if (file) {
        shape = {
          http: { ...shape.http, ...file.http },
          inputSchema: file.inputSchema ?? shape.inputSchema,
          ...((file.outputSchema ?? shape.outputSchema) ? { outputSchema: file.outputSchema ?? shape.outputSchema } : {}),
          files: [file, ...shape.files],
        }
        // 변환 파일이 경로 · 입력을 바꾸면 그 버전 모양을 다시 검사
        if (file.http !== undefined || file.inputSchema !== undefined) {
          for (const message of shapeProblems(shape.http, entry.command.readOnly, shape.inputSchema)) {
            issues.push({ code: "INVALID_HTTP", message: `${version.name}: ${message}`, id: entry.id, ...(file.file !== undefined ? { file: file.file } : {}) })
          }
        }
      }
      if (!shapes.has(version.name)) shapes.set(version.name, new Map())
      shapes.get(version.name)!.set(entry.id, shape)
    }
  }

  const table = new Map<string, HttpPathEntry[]>()
  for (const version of api.versions) {
    const rows: HttpPathEntry[] = []
    table.set(version.name, rows)
    if (version.status === "retired") continue
    const seen = new Map<string, HttpPathEntry>()
    for (const entry of valid.values()) {
      const http = entry.command.http
      const shape = shapes.get(version.name)?.get(entry.id)
      if (http === false || !shape || !inRange(http, version.number)) continue
      const custom = shape.http.path !== undefined
      const row: HttpPathEntry = {
        command: entry.id,
        method: shape.http.method ?? "POST",
        path: shape.http.path ?? actionPath(entry.id),
        params: custom ? pathParams(shape.http.path!) : [],
        action: !custom,
        inputSchema: shape.inputSchema,
        ...(shape.outputSchema ? { outputSchema: shape.outputSchema } : {}),
        ...(shape.http.errors ? { errors: shape.http.errors } : {}),
        files: shape.files,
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
  for (const message of shapeProblems(http, c.readOnly, entry.inputSchema)) fail("INVALID_HTTP", message)
  if (api) {
    const names = new Set(api.versions.map((v) => v.name))
    for (const key of ["since", "until"] as const) {
      const v = http[key]
      if (v !== undefined && !names.has(v)) fail("INVALID_HTTP", `http.${key} ${v} is not in api.versions`)
    }
  }
}

interface VersionShape {
  http: Pick<CommandHttp, "method" | "path" | "errors">
  inputSchema: JsonSchema
  outputSchema?: JsonSchema
  files: VersionFileEntry[]
}

/** 경로 · 메서드와 입력 스키마의 대조 (§3.1 · §3.2): GET 은 readOnly 만 · 경로 변수 · query 로 보낼 수 있는 입력 · 예약 경로 */
function shapeProblems(http: Pick<CommandHttp, "method" | "path">, readOnly: boolean, inputSchema: JsonSchema): string[] {
  const problems: string[] = []
  if (http.method === "GET" && !readOnly) problems.push("http.method GET is for readOnly commands only")
  const properties = propertiesOf(inputSchema)
  if (http.path !== undefined) {
    const first = http.path.slice(1).split("/")[0]!
    // /openapi.json 은 세그먼트 규칙 (kebab-case) 으로 만들 수 없다
    if (RESERVED_FIRST.includes(first)) problems.push(`http.path ${http.path} is reserved (/actions/** · /tasks/**)`)
    for (const name of pathParams(http.path)) {
      const schema = properties[name]
      if (schema === undefined) problems.push(`http.path {${name}} is not an input key`)
      else if (!isPathScalar(schema)) problems.push(`http.path {${name}} must be a string, number, integer or string enum input`)
    }
  }
  // GET · DELETE = 입력이 query 문자열 (§3.2): 원시 타입 · 원시 타입 배열만
  if (http.method === "GET" || http.method === "DELETE") {
    const params = new Set(http.path === undefined ? [] : pathParams(http.path))
    for (const [key, schema] of Object.entries(properties)) {
      if (params.has(key) || isQueryValue(schema)) continue
      problems.push(`input ${key} cannot be sent as a query parameter (${http.method}); use POST or a primitive type`)
    }
  }
  return problems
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
  versionFiles: readonly VersionFileEntry[] = [],
): { api: ResolvedApi | undefined; table: HttpPathTable | undefined } {
  const resolved = resolveApi(api)
  const { table, issues } = httpPaths(registry, resolved, routes, versionFiles)
  if (issues.length > 0) throw new MextBuildError(issues)
  return { api: resolved, table }
}
