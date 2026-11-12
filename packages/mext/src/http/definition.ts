import { RESERVED_ERROR_CODES } from "../errors.ts"
import { isSegment } from "../ids.ts"

/**
 * 명령어의 HTTP API 메타데이터 (specs/http.md §3.1 · §6.2) 와 deprecated 의 형식 검사.
 * defineCommand 가 부른다 (모듈 로드 시 TypeError). 다른 명령어 · api 설정 · 입력 스키마가 필요한 검사는 빌드 시 (paths.ts)
 */

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const
export type HttpMethod = (typeof HTTP_METHODS)[number]

/** defineCommand 의 http (specs/http.md §3.1). 없음 = POST /<ver>/actions/<id>, false = HTTP API 에 없다 */
export interface CommandHttp {
  /** 기본 POST. GET = readOnly 명령어만 (빌드 오류) */
  method?: HttpMethod
  /** 버전 접두 뒤 경로. "/" 로 시작, 세그먼트 = kebab-case 또는 {name} (input 의 키). 기본 /actions/<id> */
  path?: string
  /** CommandError code → HTTP 상태 (400 ~ 599). 적지 않은 code = 422 */
  errors?: Readonly<Record<string, number>>
  /** 이 버전부터 (v<N>) */
  since?: string
  /** 이 버전까지 (v<N>) */
  until?: string
}

/** defineCommand 의 deprecated (specs/http.md §6.2). true = {} */
export interface CommandDeprecation {
  /** 대신 쓸 명령어 정식 ID (빌드 시 존재 검사) */
  replacement?: string
  /** deprecated 된 날짜 YYYY-MM-DD */
  at?: string
  message?: string
}

/** API 버전 이름: v<N> (N = 1 이상 정수) */
export const VERSION_NAME = /^v[1-9][0-9]*$/
/** {name} 경로 변수: JS 식별자 */
export const PATH_PARAM = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/
const ERROR_CODE = /^[A-Z][A-Z0-9_]*$/
const DATE = /^\d{4}-\d{2}-\d{2}$/

/** v<N> 의 N. 형식이 아니면 undefined */
export function versionNumber(name: string): number | undefined {
  return VERSION_NAME.test(name) ? Number(name.slice(1)) : undefined
}

/** YYYY-MM-DD 이고 실제 날짜 */
export function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !DATE.test(value)) return false
  const d = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value
}

/** http.path 의 {name} 변수 (등장 순) */
export function pathParams(path: string): string[] {
  return path
    .slice(1)
    .split("/")
    .map((s) => PATH_PARAM.exec(s)?.[1])
    .filter((p): p is string => p !== undefined)
}

/** defineCommand http 형식 문제. 없으면 undefined */
export function commandHttpProblem(value: unknown): string | undefined {
  if (value === false) return undefined
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "http must be false or an object ({ method, path, errors, since, until })"
  const h = value as Record<string, unknown>
  const unknown = Object.keys(h).filter((k) => !["method", "path", "errors", "since", "until"].includes(k))
  if (unknown.length > 0) return `unknown http key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`
  if (h.method !== undefined && !(HTTP_METHODS as readonly unknown[]).includes(h.method)) return `http.method must be one of ${HTTP_METHODS.join(", ")}`
  if (h.path !== undefined) {
    const problem = httpPathProblem(h.path)
    if (problem !== undefined) return problem
  }
  if (h.errors !== undefined) {
    if (typeof h.errors !== "object" || h.errors === null || Array.isArray(h.errors)) return "http.errors must be an object ({ CODE: status })"
    for (const [code, status] of Object.entries(h.errors)) {
      if (!ERROR_CODE.test(code)) return `http.errors key "${code}" must be an error code (UPPER_SNAKE_CASE)`
      if (RESERVED_ERROR_CODES.includes(code)) return `http.errors key "${code}" is a mext error code (its status is fixed)`
      if (!Number.isInteger(status) || (status as number) < 400 || (status as number) > 599) return `http.errors.${code} must be an HTTP status 400 ~ 599`
    }
  }
  for (const key of ["since", "until"] as const) {
    if (h[key] !== undefined && (typeof h[key] !== "string" || !VERSION_NAME.test(h[key]))) return `http.${key} must be a version name (v1, v2, …)`
  }
  if (h.since !== undefined && h.until !== undefined && versionNumber(h.since as string)! > versionNumber(h.until as string)!) {
    return `http.since (${h.since as string}) is after http.until (${h.until as string})`
  }
  return undefined
}

function httpPathProblem(path: unknown): string | undefined {
  if (typeof path !== "string" || !path.startsWith("/") || path === "/") return 'http.path must start with "/" and have at least one segment (e.g. "/users/{id}")'
  const segments = path.slice(1).split("/")
  for (const s of segments) {
    if (!isSegment(s) && !PATH_PARAM.test(s)) return `http.path segment "${s}" must be kebab-case or {name}`
  }
  const params = pathParams(path)
  const repeated = params.find((p, i) => params.indexOf(p) !== i)
  if (repeated !== undefined) return `http.path parameter {${repeated}} appears twice`
  return undefined
}

/** defineCommand deprecated 형식 문제. 없으면 undefined */
export function deprecationProblem(value: unknown): string | undefined {
  if (value === true || value === false) return undefined
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "deprecated must be true or an object ({ replacement, at, message })"
  const d = value as Record<string, unknown>
  const unknown = Object.keys(d).filter((k) => !["replacement", "at", "message"].includes(k))
  if (unknown.length > 0) return `unknown deprecated key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`
  if (d.replacement !== undefined && (typeof d.replacement !== "string" || d.replacement === "")) return "deprecated.replacement must be a command ID"
  if (d.at !== undefined && !isDate(d.at)) return "deprecated.at must be a date (YYYY-MM-DD)"
  if (d.message !== undefined && typeof d.message !== "string") return "deprecated.message must be a string"
  return undefined
}

/** 정규형 (얼린 사본). false = HTTP API 에 없음 */
export function normalizeHttp(value: CommandHttp | false): Readonly<CommandHttp> | false {
  if (value === false) return false
  return Object.freeze({
    ...(value.method !== undefined ? { method: value.method } : {}),
    ...(value.path !== undefined ? { path: value.path } : {}),
    ...(value.errors !== undefined ? { errors: Object.freeze({ ...value.errors }) } : {}),
    ...(value.since !== undefined ? { since: value.since } : {}),
    ...(value.until !== undefined ? { until: value.until } : {}),
  })
}

/** 정규형. true = {}, false · undefined = 없음 */
/** MCP 도구 설명 · help 앞에 붙이는 표시 (§6.2): "Deprecated: use <replacement>." + message */
export function deprecationNotice(d: Readonly<CommandDeprecation>): string {
  return `Deprecated${d.replacement !== undefined ? `: use ${d.replacement}` : ""}.${d.message !== undefined ? ` ${d.message}` : ""}`
}

/** 설명 앞에 deprecated 표시. deprecated 아님 = 그대로 */
export function withDeprecation(description: string, d: Readonly<CommandDeprecation> | undefined): string {
  return d === undefined ? description : `${deprecationNotice(d)} ${description}`
}

/** CLI 실행 시 stderr 경고 1줄 (§6.2) */
export function deprecationWarning(id: string, d: Readonly<CommandDeprecation>): string {
  return `warning: ${id} is deprecated${d.replacement !== undefined ? `; use ${d.replacement}` : ""}.${d.message !== undefined ? ` ${d.message}` : ""}\n`
}

export function normalizeDeprecation(value: boolean | CommandDeprecation | undefined): Readonly<CommandDeprecation> | undefined {
  if (value === undefined || value === false) return undefined
  if (value === true) return Object.freeze({})
  return Object.freeze({
    ...(value.replacement !== undefined ? { replacement: value.replacement } : {}),
    ...(value.at !== undefined ? { at: value.at } : {}),
    ...(value.message !== undefined ? { message: value.message } : {}),
  })
}
