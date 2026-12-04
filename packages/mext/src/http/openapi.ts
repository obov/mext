import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { isExposedOn } from "../caller.ts"
import type { MextConfig } from "../config.ts"
import type { JsonSchema, RegisteredCommand, Registry } from "../registry.ts"
import { VERSION } from "../version-constant.ts"
import type { ResolvedApi } from "./config.ts"
import { actionPath, type HttpPathEntry, type HttpPathTable } from "./paths.ts"

/**
 * OpenAPI 3.1.1 문서 (specs/http.md §5). 활성 버전 (retired 제외) 마다 1개. 정적 문서: 요청자와 무관,
 * 포함 = api.openapi.surfaces 중 하나에서라도 보이는 명령어. 같은 입력 = 같은 바이트 (키 · 경로 순서 고정).
 * 계약 해시 = 루트 x-mext 를 뺀 문서의 압축 JSON sha256 hex (mext 버전이 바뀌어도 계약은 같다)
 */

export interface OpenApiContext {
  /** info.title */
  title: string
  /** 인증 설정 (api.auth 또는 최상위 auth) 이 있음 = bearer securityScheme */
  auth: boolean
  /** mext.config.ts oauth (인가 서버) */
  oauth?: { authorizationServers: readonly string[]; scopesSupported?: readonly string[] }
}

export interface OpenApiDocument {
  version: string
  /** 파일 · 응답 본문 그대로 (2칸 들여쓰기 + 줄바꿈) */
  json: string
  /** Mext-Contract 헤더 · 생성 스키마 (§11) */
  contract: string
}

/** 활성 버전 → 문서 (버전 오름차순) */
export type OpenApiDocuments = ReadonlyMap<string, OpenApiDocument>

export function openApiDocuments(registry: Registry, api: ResolvedApi, table: HttpPathTable, context: OpenApiContext): OpenApiDocuments {
  const out = new Map<string, OpenApiDocument>()
  for (const version of api.versions) {
    if (version.status === "retired") continue
    out.set(version.name, openApiDocument(registry, api, table.get(version.name) ?? [], version.name, context))
  }
  return out
}

function openApiDocument(
  registry: Registry,
  api: ResolvedApi,
  rows: readonly HttpPathEntry[],
  version: string,
  context: OpenApiContext,
): OpenApiDocument {
  const prefix = `${api.basePath}/${version}`
  const schemes = securitySchemes(api, context)
  const paths = new Map<string, Record<string, unknown>>()
  for (const row of rows) {
    const entry = registry.commands.get(row.command)
    if (!entry || !api.openapi.surfaces.some((s) => isExposedOn(entry.command.expose, s))) continue
    const key = `${prefix}${row.path}`
    const item = paths.get(key) ?? {}
    item[row.method.toLowerCase()] = operation(entry, row, prefix, Object.keys(schemes))
    paths.set(key, item)
  }
  const sortedPaths: Record<string, unknown> = {}
  for (const key of [...paths.keys()].sort()) {
    const item = paths.get(key)!
    const ordered: Record<string, unknown> = {}
    for (const method of METHOD_ORDER) if (item[method] !== undefined) ordered[method] = item[method]
    sortedPaths[key] = ordered
  }
  const document: Record<string, unknown> = {
    openapi: "3.1.1",
    info: { title: context.title, version },
    paths: sortedPaths,
    components: {
      schemas: { Error: ERROR_SCHEMA, InputRequired: INPUT_REQUIRED_SCHEMA },
      responses: { Error: { description: "Error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } } },
      ...(Object.keys(schemes).length > 0 ? { securitySchemes: schemes } : {}),
    },
  }
  const contract = createHash("sha256").update(JSON.stringify(document)).digest("hex")
  document["x-mext"] = { mext: VERSION, contract }
  return { version, json: `${JSON.stringify(document, null, 2)}\n`, contract }
}

const METHOD_ORDER = ["get", "put", "post", "delete", "patch"]

/** 오류 응답 본문 { error: { code, message, ...details } } (§3.3) */
const ERROR_SCHEMA: JsonSchema = {
  type: "object",
  required: ["error"],
  properties: {
    error: {
      type: "object",
      required: ["code", "message"],
      properties: { code: { type: "string" }, message: { type: "string" } },
      additionalProperties: true,
    },
  },
}

/** 428 입력 요청 본문 (§4.4) */
const INPUT_REQUIRED_SCHEMA: JsonSchema = {
  type: "object",
  required: ["inputRequired"],
  properties: {
    inputRequired: {
      type: "object",
      required: ["requests"],
      properties: {
        requests: {
          type: "object",
          additionalProperties: {
            type: "object",
            required: ["kind", "message"],
            properties: {
              kind: { enum: ["confirm", "form", "url"] },
              message: { type: "string" },
              schema: { type: "object" },
              url: { type: "string", format: "uri" },
            },
          },
        },
        state: { type: "string" },
      },
    },
  },
}

/** mext 오류 code 의 상태 (§3.3). http.errors 가 같은 상태를 쓰면 code enum 에 함께 싣는다 (422 = CommandError 기본이라 enum 없음) */
const MEXT_CODES: Readonly<Record<number, readonly string[]>> = {
  400: ["INVALID_ARGUMENT", "REQUEST_REJECTED"],
  401: ["UNAUTHENTICATED"],
  403: ["PERMISSION_DENIED", "APPROVAL_REQUIRED", "REQUEST_REJECTED"],
  404: ["UNKNOWN_COMMAND"],
  405: ["REQUEST_REJECTED"],
  409: ["INPUT_DECLINED"],
  413: ["REQUEST_REJECTED"],
  415: ["REQUEST_REJECTED"],
  428: ["APPROVAL_REQUIRED"],
  429: ["RATE_LIMITED"],
  500: ["EXECUTION_ERROR"],
}

const COMMON_STATUSES = [400, 401, 403, 404, 409, 422, 500]

const STATUS_TEXT: Readonly<Record<number, string>> = {
  400: "Invalid request or input",
  401: "Authentication required",
  403: "Forbidden",
  404: "Not found",
  409: "Input request declined",
  422: "Command error",
  428: "Confirmation or input required: send the same request again with the Mext-Approval or Mext-Input-Responses header",
  500: "Execution error",
}

function operation(entry: RegisteredCommand, row: HttpPathEntry, prefix: string, schemes: readonly string[]): Record<string, unknown> {
  const c = entry.command
  const http = c.http === false ? undefined : c.http
  const properties = propertiesOf(row.inputSchema)
  const required = new Set(Array.isArray(row.inputSchema.required) ? (row.inputSchema.required as string[]) : [])
  const params = new Set(row.params)
  const parameters: Record<string, unknown>[] = row.params.map((name) => ({ name, in: "path", required: true, schema: properties[name] ?? {} }))
  const op: Record<string, unknown> = { operationId: entry.id, summary: c.description }
  const namespace = entry.id.includes(".") ? entry.id.slice(0, entry.id.lastIndexOf(".")) : undefined
  if (namespace !== undefined) op.tags = [namespace]
  if (c.deprecated !== undefined) op.deprecated = true
  if (row.method === "GET" || row.method === "DELETE") {
    for (const [name, schema] of Object.entries(properties)) {
      if (params.has(name)) continue
      const query: Record<string, unknown> = { name, in: "query", required: required.has(name), schema }
      if (schema.type === "array") Object.assign(query, { style: "form", explode: true })
      parameters.push(query)
    }
  }
  if (parameters.length > 0) op.parameters = parameters
  if (row.method !== "GET" && row.method !== "DELETE") {
    const body = bodySchema(row.inputSchema, params)
    const bodyRequired = Array.isArray(body.required) && body.required.length > 0
    op.requestBody = { required: bodyRequired, content: { "application/json": { schema: body } } }
  }
  const responses: Record<string, unknown> = {
    "200": { description: "Success", content: { "application/json": { schema: withoutDialect(row.outputSchema ?? {}) } } },
  }
  const declared = new Map<number, string[]>()
  for (const [code, status] of Object.entries(row.errors ?? {})) declared.set(status, [...(declared.get(status) ?? []), code])
  const statuses = [...new Set([...COMMON_STATUSES, 428, ...declared.keys()])].sort((a, b) => a - b)
  for (const status of statuses) {
    const codes = declared.get(status)
    if (status === 428) {
      const schema = { oneOf: [{ $ref: "#/components/schemas/Error" }, { $ref: "#/components/schemas/InputRequired" }] }
      responses["428"] = { description: STATUS_TEXT[428], content: { "application/json": { schema } } }
    } else if (codes === undefined) {
      responses[String(status)] = { $ref: "#/components/responses/Error" }
    } else {
      const all = status === 422 ? undefined : [...(MEXT_CODES[status] ?? []), ...codes.sort()]
      const schema = {
        allOf: [{ $ref: "#/components/schemas/Error" }],
        ...(all ? { properties: { error: { properties: { code: { enum: all } } } } } : {}),
      }
      responses[String(status)] = { description: `${STATUS_TEXT[status] ?? "Error"}: ${codes.join(", ")}`, content: { "application/json": { schema } } }
    }
  }
  op.responses = responses
  if (schemes.length > 0) {
    const requirements = schemes.map((name) => ({ [name]: [] as string[] }))
    op.security = c.readOnly && c.scopes.length === 0 ? [{}, ...requirements] : requirements
  }
  op["x-mext-command"] = entry.id
  op["x-mext-safety"] = { readOnly: c.readOnly, destructive: c.destructive }
  op["x-mext-scopes"] = [...c.scopes]
  if (c.requiresConfirmation) op["x-mext-approval"] = "required"
  else if (c.needsApproval !== undefined) op["x-mext-approval"] = "conditional"
  if (c.task !== undefined) op["x-mext-task"] = { ttlMs: c.task.ttlMs }
  if (http?.since !== undefined) op["x-mext-since"] = http.since
  if (http?.until !== undefined) op["x-mext-until"] = http.until
  if (!row.action) op["x-mext-action-path"] = `${prefix}${actionPath(entry.id)}`
  return op
}

/** 본문 스키마 = 입력 스키마에서 경로 변수를 뺀 것 */
function bodySchema(input: JsonSchema, params: ReadonlySet<string>): JsonSchema {
  const schema = withoutDialect(input)
  if (params.size === 0) return schema
  const properties = Object.fromEntries(Object.entries(propertiesOf(schema)).filter(([k]) => !params.has(k)))
  const out: JsonSchema = { ...schema, properties }
  if (Array.isArray(schema.required)) out.required = (schema.required as string[]).filter((k) => !params.has(k))
  return out
}

function withoutDialect(schema: JsonSchema): JsonSchema {
  const { $schema: _dialect, ...rest } = schema
  return rest
}

function propertiesOf(schema: JsonSchema): Record<string, JsonSchema> {
  const p = schema.properties
  return p !== null && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, JsonSchema>) : {}
}

/**
 * securitySchemes: bearer (인증 설정이 있을 때. oauth 가 있으면 인가 서버를 설명 · x-mext-authorization-servers 로) ·
 * cookie (api.openapi.cookie). 인가 서버의 엔드포인트는 정적 문서에 없어 oauth2 flows 를 만들지 않는다
 */
function securitySchemes(api: ResolvedApi, context: OpenApiContext): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (context.auth) {
    const servers = context.oauth?.authorizationServers
    out.bearer = {
      type: "http",
      scheme: "bearer",
      ...(servers ? { description: `OAuth 2.1 access token from ${servers.join(", ")}`, "x-mext-authorization-servers": [...servers] } : {}),
    }
  }
  if (api.openapi.cookie !== undefined) out.cookie = { type: "apiKey", in: "cookie", name: api.openapi.cookie }
  return out
}

/** 문서 생성 맥락 (mext build · mext dev · mext serve · mext openapi 공통) */
export function openApiContext(cwd: string, config: Pick<MextConfig, "auth" | "oauth" | "mcp">, api: ResolvedApi): OpenApiContext {
  return {
    title: openApiTitle(cwd, api, config.mcp?.name),
    auth: api.auth !== undefined || config.auth !== undefined,
    ...(config.oauth ? { oauth: config.oauth } : {}),
  }
}

/** info.title 기본: api.openapi.title > mcp.name > package.json name > "mext" */
export function openApiTitle(cwd: string, api: ResolvedApi, mcpName: string | undefined): string {
  if (api.openapi.title !== undefined) return api.openapi.title
  if (mcpName !== undefined) return mcpName
  const file = join(cwd, "package.json")
  if (existsSync(file)) {
    try {
      const name = (JSON.parse(readFileSync(file, "utf8")) as { name?: unknown }).name
      if (typeof name === "string" && name !== "") return name
    } catch {
      // package.json 형식 오류 = 기본값
    }
  }
  return "mext"
}

/* docs (Scalar) */

/** Scalar API Reference (CDN, 고정 버전 + SRI). 바꿀 때 integrity 를 함께 (sha384 of dist/browser/standalone.js) */
export const SCALAR_SCRIPT = {
  src: "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.78.0/dist/browser/standalone.js",
  integrity: "sha384-cnEoXciWDGHIneAhs8XGPl143JvH/wcjYOm32qUmBmneG0OUgCS7XTxrI3OLrrbX",
} as const

/**
 * docs 화면 HTML · CSP. 문서 출처 = 활성 버전의 openapi.json (current 가 기본 선택).
 * CSP = 고정 스크립트 · 인라인 설정 스크립트 (sha256) · 같은 출처. 기본 글꼴 (외부) 끔
 */
export function docsPage(api: ResolvedApi, title: string): { html: string; csp: string } {
  const active = api.versions.filter((v) => v.status !== "retired").reverse()
  const sources = active.map((v) => ({
    title: v.status === "current" ? `${v.name} (current)` : `${v.name} (deprecated)`,
    url: `${api.basePath}/${v.name}/openapi.json`,
    ...(v.status === "current" ? { default: true } : {}),
  }))
  const config = { sources, withDefaultFonts: false }
  const inline = `Scalar.createApiReference("#app", ${JSON.stringify(config).replace(/</g, "\\u003c")})`
  const hash = createHash("sha256").update(inline).digest("base64")
  const html = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)} API</title>`,
    "</head>",
    "<body>",
    '<div id="app"></div>',
    `<script src="${SCALAR_SCRIPT.src}" integrity="${SCALAR_SCRIPT.integrity}" crossorigin="anonymous"></script>`,
    `<script>${inline}</script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n")
  const csp = [
    "default-src 'none'",
    `script-src ${new URL(SCALAR_SCRIPT.src).origin} 'sha256-${hash}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ")
  return { html, csp }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)
}
