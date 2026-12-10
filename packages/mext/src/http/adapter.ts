import type { ApprovalConfig } from "../approval.ts"
import type { MextState } from "../state.ts"
import type { AuditConfig } from "../audit.ts"
import type { EventsConfig } from "../events.ts"
import { reportedClient, surfaceOf, type ReportedClient } from "../caller.ts"
import { coerceValue, jsonFieldKind } from "../cli/args.ts"
import type { MextApp, ProgressUpdate } from "../command.ts"
import { AbortReason, errorExtras, isCommandError, isMextError, MextError, unauthenticated, type ArgumentIssue, type MextErrorDetails } from "../errors.ts"
import { exposedRegistry } from "../expose.ts"
import { reportCommandError, type Instrumentation } from "../instrumentation.ts"
import { invoke, type InvokeOptions, type InvokeResult } from "../invoke.ts"
import { authContextOf, effectivePublicUrl } from "../public-url.ts"
import type { McpAuthContext, McpAuthRequest } from "../mcp/http.ts"
import { createAskSession, createRequestStateSigner, hasPending, type AskSession, type RequestStateBinding } from "../mcp/mrtr.ts"
import { ANONYMOUS, assertCallerFields, type Principal } from "../principal.ts"
import type { SettingsValues } from "../settings.ts"
import type { JsonSchema, RegisteredCommand, Registry } from "../registry.ts"
import type { ResolvedApi, ResolvedApiVersion } from "./config.ts"
import { PATH_PARAM } from "./definition.ts"
import { downChain, downErrorChain, upChain, VersionConversionError } from "./convert.ts"
import type { OpenApiDocuments } from "./openapi.ts"
import { actionPath, type HttpPathEntry, type HttpPathTable } from "./paths.ts"

/**
 * HTTP API 어댑터 (specs/http.md §3 · §4). {basePath}/<설정된 버전>/** 요청 → invoke (표면 http · transport http) → JSON 응답.
 * 순서: Origin → 경로 일치 → CSRF · Content-Type → 본문 상한 → auth → invoke (expose → scopes → 입력 → authorize → 승인 → execute).
 * Host 검사 · OAuth well-known 은 앞 단계 (mcp/http.ts) 가 먼저 한다. 이전 버전 = 변환 파일 체인 (§7, convert.ts) · 상태 헤더 · retired 410 (§6)
 */

/** authContext 없음 = app() 가 undefined, publicUrl = 요청 URL origin */
const noApp = (url: URL): McpAuthContext => authContextOf(async () => undefined, undefined, url)

export interface HttpApiOptions {
  registry: Registry
  api: ResolvedApi
  table: HttpPathTable
  /** api.auth 가 없을 때 쓰는 최상위 auth. 둘 다 없음 = ANONYMOUS */
  auth?: (req: McpAuthRequest, ctx: McpAuthContext) => Principal | Promise<Principal>
  app?: () => Promise<MextApp>
  /** auth 의 두 번째 인자 (요청 URL 마다). 없음 = app() 가 undefined · publicUrl = 요청 URL origin */
  authContext?: (url: URL) => McpAuthContext
  /** ctx.publicUrl 의 server.publicUrl (정규화된 origin). 없음 = 요청 URL origin */
  publicUrl?: string
  resourceUpdated?: (uri: string) => Promise<void>
  /** ctx.settings (specs/extensions.md §3.3). 없음 = {} */
  settings?: (principal: Principal) => Promise<SettingsValues>
  instrumentation?: Instrumentation
  audit?: AuditConfig
  events?: EventsConfig
  approval?: ApprovalConfig
  /** config.state (§12.1). URL 승인 (approval "url") 저장소 */
  state?: MextState
  /** 입력 요청 state 서명 키 (MCP requestStateKey 와 같은 값). 기본 = 프로세스별 임의 키 */
  requestStateKey?: string | Uint8Array
  /** Origin 허용 판정 (server.allowedOrigins, /mcp 와 같은 규칙. 함수 형태 = 비동기) */
  originAllowed: (origin: string) => boolean | Promise<boolean>
  /** 401 의 WWW-Authenticate 값 (/mcp 와 같은 값) */
  challenge: (error: MextError<"UNAUTHENTICATED">, url: URL) => string
  /** server.maxBodyBytes */
  maxBodyBytes: number
  /** SSE keepalive 주석 간격 (ms). 기본 15초 */
  keepaliveMs?: number
  /** 응답에 영향 없는 오류 보고 (auth 예외) */
  report: (error: unknown) => void
  /** 활성 버전의 OpenAPI 문서 (§5). {basePath}/<ver>/openapi.json · {basePath}/openapi.json · Mext-Contract */
  documents: OpenApiDocuments
  /** docs 화면 (api.docs 가 false 가 아닐 때) */
  docs?: { html: string; csp: string }
}

export interface HttpApiContext {
  waitUntil?: (promise: Promise<unknown>) => void
}

/** 반환 undefined = HTTP API 경로가 아님 (다음 처리 단계로) */
export type HttpApiHandler = (request: Request, url: URL, context?: HttpApiContext) => Promise<Response | undefined>

/** 응답 헤더 · 요청 헤더 이름 (§3.3 · §4.3 · §4.4) */
export const API_VERSION_HEADER = "Mext-Api-Version"
export const REQUEST_HEADER = "Mext-Request"
export const APPROVAL_HEADER = "Mext-Approval"
export const INPUT_RESPONSES_HEADER = "Mext-Input-Responses"
export const INPUT_STATE_HEADER = "Mext-Input-State"
export const INPUT_REQUIRED_HEADER = "Mext-Input-Required"
export const CONTENT_HEADER = "Mext-Content"
export const CLIENT_HEADER = "Mext-Client"
export const CONTRACT_HEADER = "Mext-Contract"
export const MEXT_CONTENT_OMITTED = "omitted"

const KEEPALIVE_MS = 15_000
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"])
const BODY_METHODS = new Set(["POST", "PUT", "PATCH"])

/** 입력 요청 1건 (§4.4. client.md §2.2 InputRequestInfo 에서 key · command 제외) */
export interface HttpInputRequest {
  kind: "confirm" | "form" | "url"
  message: string
  schema?: JsonSchema
  url?: string
}

/** JSON 응답 1건 (SSE 의 result 이벤트도 같은 값) */
interface Reply {
  status: number
  body: unknown
  headers?: Record<string, string>
}

export function createHttpApi(options: HttpApiOptions): HttpApiHandler {
  const { api, registry } = options
  const versions = new Map(api.versions.map((v) => [v.name, compile(options.table.get(v.name) ?? [])]))
  const signer = createRequestStateSigner(options.requestStateKey === undefined ? {} : { key: options.requestStateKey })
  const authenticate = api.auth ?? options.auth

  const docsPath = api.docs === false ? undefined : `${api.basePath}${api.docs}`

  return async (request, url, context) => {
    const prefix = versionOf(url.pathname, api.basePath, versions)
    if (!prefix) {
      if (url.pathname === `${api.basePath}/openapi.json`) return document(request, url, api.current)
      if (docsPath !== undefined && url.pathname === docsPath && options.docs) return docsPage(request, url, options.docs)
      return undefined
    }
    const { version, rest } = prefix
    const status = api.versions.find((v) => v.name === version)!
    if (status.status === "retired") {
      await discard(request)
      return retired(status, request.method === "HEAD")
    }
    const contract = options.documents.get(version)?.contract
    const versionHeaders: Record<string, string> = {
      [API_VERSION_HEADER]: version,
      ...(contract !== undefined ? { [CONTRACT_HEADER]: contract } : {}),
      ...versionDeprecation(status),
    }
    const reply = (r: Reply, head = false): Response => toResponse(r, versionHeaders, head)
    if (rest === "/openapi.json") return document(request, url, version, versionDeprecation(status))

    // Origin (§4.3): 모든 메서드. Sec-Fetch-Site cross-site = Origin 이 허용 목록에 있을 때만
    const origin = request.headers.get("origin") ?? ""
    const crossSite = request.headers.get("sec-fetch-site") === "cross-site"
    const originOk = origin === "" ? !crossSite : await options.originAllowed(origin)
    if (!originOk) {
      await discard(request)
      return reply(rejected(403, "origin", `Forbidden: origin ${origin === "" ? "(cross-site)" : origin} is not allowed.`))
    }

    const head = request.method === "HEAD"
    const method = head ? "GET" : request.method
    const matched = versions.get(version)!.match(rest)
    if (!matched) {
      await discard(request)
      return reply(notFound(url.pathname), head)
    }
    const row = matched.rows.find((r) => r.method === method)

    // 경로는 있고 메서드 없음 = 405. 판정 = 주체에게 보이는 명령어 (전부 숨김 = 404, 숨긴 명령어가 드러나지 않게)
    if (!row) {
      await discard(request)
      const principal = await principalOf(request, url)
      if (principal instanceof Response) return principal
      const view = exposedRegistry(registry, surfaceOf(principal, "http", "http"))
      const visible = matched.rows.filter((r) => view.commands.has(r.command))
      if (visible.length === 0) return reply(notFound(url.pathname), head)
      const allow = [...new Set(visible.flatMap((r) => (r.method === "GET" ? ["GET", "HEAD"] : [r.method])))]
      return reply({ ...rejected(405, "method", `Method ${request.method} is not allowed for ${url.pathname}.`), headers: { Allow: allow.join(", ") } }, head)
    }

    // CSRF (§4.3): 비안전 메서드 + Authorization 없음 = Mext-Request: 1 필수
    if (UNSAFE_METHODS.has(method) && !request.headers.has("authorization") && request.headers.get(REQUEST_HEADER) !== "1") {
      await discard(request)
      return reply(rejected(403, "csrf", `Forbidden: send the header ${REQUEST_HEADER}: 1 (or Authorization) with ${method} requests.`))
    }
    const contentType = request.headers.get("content-type")
    if (BODY_METHODS.has(method) && contentType !== null && !isJson(contentType)) {
      await discard(request)
      return reply(rejected(415, "content_type", "Unsupported Content-Type. Send application/json."))
    }
    const body = await readBody(request, options.maxBodyBytes)
    if (body === "too-large") {
      return reply({ status: 413, body: { error: { code: "REQUEST_REJECTED", message: "Request body too large.", reason: "too_large", limit: options.maxBodyBytes } } })
    }
    if (!BODY_METHODS.has(method) && body.byteLength > 0) {
      return reply(rejected(400, "body_not_allowed", `${method} requests take input from the path and query, not a body.`), head)
    }
    if (BODY_METHODS.has(method) && contentType === null && body.byteLength > 0) {
      return reply(rejected(415, "content_type", "Unsupported Content-Type. Send application/json."))
    }

    const principal = await principalOf(request, url)
    if (principal instanceof Response) return principal
    const entry = registry.commands.get(row.command)!
    const { input, error: inputError } = requestInput(entry, row, matched.params, url, method, body)
    // 명령어 deprecated (§6.2): 버전이 deprecated 가 아닐 때의 Deprecation · successor-version Link
    const commandHeaders = commandDeprecation(entry, version, status.status === "deprecated")
    const headers = { ...versionHeaders, ...commandHeaders }
    const send = (r: Reply, isHead = false): Response => toResponse(r, headers, isHead)
    const invokeOptions: InvokeOptions = {
      principal,
      transport: "http",
      surface: "http",
      apiVersion: version,
      publicUrl: effectivePublicUrl(options.publicUrl, url),
      ...(request.headers.get(APPROVAL_HEADER) === "confirmed" ? { confirmed: true } : {}),
      ...optional("client", clientOf(request.headers.get(CLIENT_HEADER))),
      ...optional("app", options.app ? await options.app() : undefined),
      ...optional("resourceUpdated", options.resourceUpdated),
      ...optional("settings", options.settings ? () => options.settings!(principal) : undefined),
      ...optional("instrumentation", options.instrumentation),
      ...optional("audit", options.audit),
      ...optional("events", options.events),
      ...optional("approval", options.approval),
      ...optional("state", options.state),
      ...optional("background", context?.waitUntil),
      // 요청 형식 오류 → 이전 버전 입력 검증 · up 체인 (§7). scopes 판정 뒤
      prepareInput: async (raw, command) => {
        if (inputError) throw inputError
        return row.files.length > 0 ? upChain(entry.id, row.files, command, raw) : raw
      },
    }
    const blocks = request.headers.get(CONTENT_HEADER) === "blocks"
    const run = (signal: AbortSignal, progress?: (update: ProgressUpdate) => void): Promise<Reply> =>
      execute(entry, row, input, request.headers, { ...invokeOptions, signal, ...optional("progress", progress) }, url, blocks)

    if (!head && accepts(request.headers.get("accept"), "text/event-stream")) return sse(run, request.signal, headers, options.keepaliveMs ?? KEEPALIVE_MS)
    return send(await run(request.signal), head)
  }

  /** retired 버전의 모든 경로 (§6.1) */
  function retired(version: ResolvedApiVersion, head: boolean): Response {
    const error = {
      code: "API_VERSION_RETIRED",
      message: `API version ${version.name} is retired. Use ${api.current}.`,
      version: version.name,
      current: api.current,
      ...(version.sunset !== undefined ? { sunset: version.sunset } : {}),
    }
    const headers = { [API_VERSION_HEADER]: version.name, ...(version.sunset !== undefined ? { Sunset: httpDate(version.sunset) } : {}) }
    return toResponse({ status: 410, body: { error } }, headers, head)
  }

  /** deprecated 버전의 모든 응답 헤더 (§6.1) */
  function versionDeprecation(version: ResolvedApiVersion): Record<string, string> {
    if (version.status !== "deprecated") return {}
    return {
      ...(version.deprecatedAt !== undefined ? { Deprecation: deprecationDate(version.deprecatedAt) } : {}),
      ...(version.sunset !== undefined ? { Sunset: httpDate(version.sunset) } : {}),
      ...(docsPath !== undefined ? { Link: `<${docsPath}>; rel="deprecation"` } : {}),
    }
  }

  /** 명령어 deprecated (§6.2) 의 헤더. 버전이 deprecated 면 Deprecation 은 버전 값 (Link 는 이어 붙인다) */
  function commandDeprecation(entry: RegisteredCommand, version: string, versionDeprecated: boolean): Record<string, string> {
    const deprecated = entry.command.deprecated
    if (!deprecated) return {}
    const links: string[] = versionDeprecated && docsPath !== undefined ? [`<${docsPath}>; rel="deprecation"`] : []
    const successor = deprecated.replacement === undefined ? undefined : options.table.get(version)?.find((r) => r.command === deprecated.replacement)
    if (successor) links.push(`<${api.basePath}/${version}${successor.path}>; rel="successor-version"`)
    return {
      ...(!versionDeprecated && deprecated.at !== undefined ? { Deprecation: deprecationDate(deprecated.at) } : {}),
      ...(links.length > 0 ? { Link: links.join(", ") } : {}),
    }
  }

  /** openapi.json (§5): GET · HEAD 만, access auth = anonymous 401. 없는 버전 문서 = 404 */
  async function document(request: Request, url: URL, version: string, extra: Record<string, string> = {}): Promise<Response> {
    const doc = options.documents.get(version)
    const headers = { [API_VERSION_HEADER]: version, ...(doc ? { [CONTRACT_HEADER]: doc.contract } : {}), ...extra }
    const denied = await publicGet(request, url, headers)
    if (denied) return denied
    if (!doc) return toResponse(notFound(url.pathname), headers, request.method === "HEAD")
    const body = request.method === "HEAD" ? null : doc.json
    return new Response(body, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-cache", ...headers } })
  }

  /** docs 화면 (§5) */
  async function docsPage(request: Request, url: URL, page: { html: string; csp: string }): Promise<Response> {
    const denied = await publicGet(request, url, {})
    if (denied) return denied
    return new Response(request.method === "HEAD" ? null : page.html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": page.csp,
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      },
    })
  }

  /** 문서 경로 공통: GET · HEAD 외 = 405, access auth = 인증된 주체만 (anonymous = 401) */
  async function publicGet(request: Request, url: URL, headers: Record<string, string>): Promise<Response | undefined> {
    const head = request.method === "HEAD"
    if (request.method !== "GET" && !head) {
      await discard(request)
      return toResponse({ ...rejected(405, "method", `Method ${request.method} is not allowed for ${url.pathname}.`), headers: { Allow: "GET, HEAD" } }, headers, false)
    }
    if (api.openapi.access !== "auth") return undefined
    const principal = await principalOf(request, url)
    if (principal instanceof Response) return principal
    if (principal.kind !== "anonymous") return undefined
    const error = unauthenticated("missing_token")
    return jsonResponse(401, head ? undefined : { error: error.toJSON() }, { "WWW-Authenticate": options.challenge(error, url), "Cache-Control": "no-store" })
  }

  /** api.auth (없으면 최상위 auth). 401 · 500 = Response */
  async function principalOf(request: Request, url: URL): Promise<Principal | Response> {
    if (!authenticate) return ANONYMOUS
    try {
      const principal = await authenticate(
        {
          authorization: request.headers.get("authorization") ?? undefined,
          headers: new Headers(request.headers),
          surface: "http",
          client: clientOf(request.headers.get(CLIENT_HEADER)),
        },
        (options.authContext ?? noApp)(url),
      )
      assertCallerFields(principal, "auth")
      return principal
    } catch (error) {
      if (isMextError(error, "UNAUTHENTICATED")) {
        return jsonResponse(401, { error: error.toJSON() }, { "WWW-Authenticate": options.challenge(error, url), "Cache-Control": "no-store" })
      }
      options.report(error)
      return jsonResponse(500, { error: { code: "EXECUTION_ERROR", message: "Internal server error" } }, { "Cache-Control": "no-store" })
    }
  }

  /** invoke 1회 (입력 요청 라운드 포함) → 응답 값 */
  async function execute(
    entry: RegisteredCommand,
    row: HttpPathEntry,
    input: Record<string, unknown>,
    headers: Headers,
    invokeOptions: InvokeOptions,
    url: URL,
    blocks: boolean,
  ): Promise<Reply> {
    let round: Round
    try {
      round = inputRound(entry, row, input, invokeOptions.principal, headers)
    } catch (error) {
      return errorReply(error, entry, row, url, invokeOptions)
    }
    const { session, kinds, binding } = round
    const signal = AbortSignal.any([invokeOptions.signal!, session.signal])
    try {
      const result: InvokeResult = await invoke(registry, entry.id, input, {
        ...invokeOptions,
        signal,
        ask: (request) => {
          kinds.push(request.kind === "input" ? "form" : request.kind)
          return session.ask(request)
        },
        // 입력 대기로 끝난 라운드 = 감사 이벤트 없음 (§4.4)
        pendingInput: () => hasPending(session),
      })
      if (hasPending(session)) return inputRequired(session, kinds, binding)
      // 이전 버전 = down 체인 (값만, 콘텐츠는 그대로). current 출력이 undefined = null 로 변환 전에 맞춘다
      const current = result.value === undefined ? null : result.value
      const value = row.files.length > 0 ? await downChain(entry.id, row.files, current) : current
      if (blocks) return { status: 200, body: { value, content: result.content ?? [] }, headers: { [CONTENT_HEADER]: "blocks" } }
      return { status: 200, body: value, ...(result.content ? { headers: { [CONTENT_HEADER]: "omitted" } } : {}) }
    } catch (error) {
      if (hasPending(session)) return inputRequired(session, kinds, binding)
      return errorReply(error, entry, row, url, invokeOptions)
    }
  }

  /** 입력 요청 헤더 → 답 · ask 세션 (§4.4). 헤더 형식 · state 검증 실패 = INVALID_ARGUMENT */
  function inputRound(entry: RegisteredCommand, row: HttpPathEntry, input: Record<string, unknown>, principal: Principal, headers: Headers): Round {
    const binding: RequestStateBinding = { principal: `${principal.kind}:${principal.id}`, tool: "http", command: entry.id, args: input }
    let answers: Record<string, unknown> = {}
    const raw = headers.get(INPUT_RESPONSES_HEADER)
    if (raw !== null) {
      const decoded = decodeAnswers(raw)
      if (!decoded) throw inputHeaderError(entry, row, "input_responses", `${INPUT_RESPONSES_HEADER} must be base64url JSON of an object ({ "<key>": answer })`)
      answers = decoded
    }
    const state = headers.get(INPUT_STATE_HEADER)
    if (state !== null) {
      const prior = signer.verify(state, binding)
      if (!prior) {
        throw inputHeaderError(entry, row, "input_state", `${INPUT_STATE_HEADER} failed verification (tampered, expired, or for a different caller, command or input). Send the request again without input headers.`)
      }
      answers = { ...answers, ...prior }
    }
    return { session: createAskSession(answers, { form: true, url: true }), kinds: [], binding }
  }

  function inputRequired(session: AskSession, kinds: readonly string[], binding: RequestStateBinding): Reply {
    const requests: Record<string, HttpInputRequest> = {}
    for (const [key, elicitation] of Object.entries(session.pending)) {
      const kind = kinds[Number(key.slice(key.indexOf("-") + 1))]
      const { params } = elicitation
      requests[key] =
        params.mode === "url"
          ? { kind: "url", message: params.message, url: params.url }
          : kind === "confirm"
            ? { kind: "confirm", message: params.message }
            : { kind: "form", message: params.message, schema: params.requestedSchema }
    }
    const used = Object.keys(session.used).length > 0
    const body = { inputRequired: { requests, ...(used ? { state: signer.mint({ ...session.used }, binding) } : {}) } }
    return { status: 428, body, headers: { [INPUT_REQUIRED_HEADER]: "1" } }
  }

  /** 오류 → 상태 · 본문 (§3.3). CommandError = 그 버전 경로의 http.errors · downError 체인, 변환 파일 버그 = 500 + onCommandError */
  async function errorReply(error: unknown, entry: RegisteredCommand, row: HttpPathEntry, url: URL, invokeOptions: InvokeOptions): Promise<Reply> {
    if (isMextError(error)) {
      if (error.code === "UNKNOWN_COMMAND") return notFound(url.pathname)
      if (isMextError(error, "APPROVAL_REQUIRED") && error.details.reason === "unconfirmed") {
        const { meta_key: _key, ...details } = error.details
        const message = `${entry.id} needs approval. Confirm with the person, then send the same request again with the header ${APPROVAL_HEADER}: confirmed.`
        return { status: 428, body: { error: { code: error.code, message, ...details, header: APPROVAL_HEADER } } }
      }
      if (isMextError(error, "RATE_LIMITED")) {
        const retryAfter = String(Math.ceil(error.details.retry_after_ms / 1000))
        return { status: 429, body: { error: error.toJSON() }, headers: { "retry-after": retryAfter } }
      }
      return { status: MEXT_STATUS[error.code], body: { error: error.toJSON() } }
    }
    if (isCommandError(error)) {
      const status = row.errors?.[error.code] ?? 422
      if (row.files.length === 0) return { status, body: { error: error.toJSON() } }
      try {
        return { status, body: { error: await downErrorChain(entry.id, row.files, error.toJSON()) } }
      } catch (conversion) {
        return errorReply(conversion, entry, row, url, invokeOptions)
      }
    }
    if (error instanceof VersionConversionError) await reportCommandError(error, entry.id, invokeOptions, invokeOptions.signal)
    return { status: 500, body: { error: { ...errorExtras(error), code: "EXECUTION_ERROR", message: error instanceof Error ? error.message : String(error) } } }
  }
}

interface Round {
  session: AskSession
  /** ask-<i> 의 ctx.ask 종류 (confirm · form · url) */
  kinds: string[]
  binding: RequestStateBinding
}

/** MextError code → 상태 (§3.3). APPROVAL_REQUIRED = human_required (unconfirmed 는 428 따로) */
const MEXT_STATUS: Record<keyof MextErrorDetails, number> = {
  INVALID_ARGUMENT: 400,
  UNAUTHENTICATED: 401,
  PERMISSION_DENIED: 403,
  APPROVAL_REQUIRED: 403,
  UNKNOWN_COMMAND: 404,
  INPUT_DECLINED: 409,
  INPUT_UNAVAILABLE: 422,
  RATE_LIMITED: 429,
}

/* 경로 */

interface CompiledShape {
  segments: { literal?: string; param?: string }[]
  rows: HttpPathEntry[]
}

interface VersionMatcher {
  match(rest: string): { rows: HttpPathEntry[]; params: Record<string, string> } | undefined
}

/** 버전 하나의 경로 표 → 매처. 기본 경로 (POST /actions/<id>) 는 http.path 명령어에도 (§3.1). 우선순위 = 앞 세그먼트부터 고정 > {name} */
function compile(rows: readonly HttpPathEntry[]): VersionMatcher {
  const all: HttpPathEntry[] = [...rows]
  for (const row of rows) {
    if (!row.action) all.push({ ...row, method: "POST", path: actionPath(row.command), params: [], action: true })
  }
  const shapes = new Map<string, CompiledShape>()
  for (const row of all) {
    const parts = row.path.slice(1).split("/")
    const key = parts.map((p) => (PATH_PARAM.test(p) ? "{}" : p)).join("/")
    let shape = shapes.get(key)
    if (!shape) {
      shape = { segments: parts.map((p) => (PATH_PARAM.test(p) ? { param: PATH_PARAM.exec(p)![1]! } : { literal: p })), rows: [] }
      shapes.set(key, shape)
    }
    shape.rows.push(row)
  }
  const sorted = [...shapes.values()].sort((a, b) => specificity(a, b))
  return {
    match(rest) {
      const trimmed = rest.length > 1 && rest.endsWith("/") ? rest.slice(0, -1) : rest
      if (trimmed === "" || trimmed === "/") return undefined
      const parts = trimmed.slice(1).split("/")
      shapes: for (const shape of sorted) {
        if (shape.segments.length !== parts.length) continue
        const positions: string[] = []
        for (let i = 0; i < parts.length; i++) {
          const seg = shape.segments[i]!
          if (seg.literal !== undefined) {
            if (parts[i] !== seg.literal) continue shapes
            continue
          }
          if (parts[i] === "") continue shapes
          try {
            positions.push(decodeURIComponent(parts[i]!))
          } catch {
            continue shapes
          }
        }
        // {name} 이름은 행마다 다를 수 있다 (같은 모양 · 다른 메서드). 행의 params 순서 = 경로 등장 순
        return { rows: shape.rows, params: Object.fromEntries(positions.map((v, i) => [String(i), v])) }
      }
      return undefined
    },
  }
}

function specificity(a: CompiledShape, b: CompiledShape): number {
  for (let i = 0; i < Math.min(a.segments.length, b.segments.length); i++) {
    const x = a.segments[i]!.literal === undefined ? 1 : 0
    const y = b.segments[i]!.literal === undefined ? 1 : 0
    if (x !== y) return x - y
  }
  return a.segments.length - b.segments.length
}

/** {basePath}/<설정된 버전>(/…) 이면 버전 · 나머지 경로 */
function versionOf(pathname: string, basePath: string, versions: ReadonlyMap<string, unknown>): { version: string; rest: string } | undefined {
  if (basePath !== "" && !pathname.startsWith(`${basePath}/`)) return undefined
  const after = pathname.slice(basePath.length + 1)
  const slash = after.indexOf("/")
  const version = slash === -1 ? after : after.slice(0, slash)
  if (!versions.has(version)) return undefined
  return { version, rest: slash === -1 ? "" : after.slice(slash) }
}

/* 요청 → 입력 (§3.2) */

function requestInput(
  entry: RegisteredCommand,
  row: HttpPathEntry,
  positions: Record<string, string>,
  url: URL,
  method: string,
  body: Uint8Array,
): { input: Record<string, unknown>; error?: MextError<"INVALID_ARGUMENT"> } {
  const properties = propertiesOf(row.inputSchema)
  let input: Record<string, unknown> = {}
  if (BODY_METHODS.has(method)) {
    if (body.byteLength > 0) {
      let parsed: unknown
      try {
        parsed = JSON.parse(new TextDecoder().decode(body))
      } catch {
        return { input, error: requestError(entry, row, [{ path: "", code: "invalid_json", message: "request body is not valid JSON" }], "invalid_json") }
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return { input, error: requestError(entry, row, [{ path: "", code: "invalid_type", message: "request body must be a JSON object" }]) }
      }
      input = { ...(parsed as Record<string, unknown>) }
    }
  } else {
    for (const key of new Set(url.searchParams.keys())) {
      const values = url.searchParams.getAll(key)
      const kind = properties[key] === undefined ? undefined : jsonFieldKind(properties[key])
      const convert = (raw: string): unknown => (kind ? coerced(kind, raw) : raw)
      input[key] = kind?.type === "array" || values.length > 1 ? values.map(convert) : convert(values[0]!)
    }
  }
  for (const [i, name] of row.params.entries()) {
    const raw = positions[String(i)]!
    const kind = properties[name] === undefined ? undefined : jsonFieldKind(properties[name])
    const value = kind ? coerced(kind, raw) : raw
    if (Object.hasOwn(input, name) && JSON.stringify(input[name]) !== JSON.stringify(value)) {
      const message = `${name} differs between the path (${JSON.stringify(value)}) and the ${BODY_METHODS.has(method) ? "body" : "query"}`
      return { input, error: requestError(entry, row, [{ path: name, code: "path_conflict", message }]) }
    }
    input[name] = value
  }
  return { input }
}

function coerced(kind: ReturnType<typeof jsonFieldKind>, raw: string): unknown {
  const result = coerceValue(kind.type === "object" || kind.type === "json" ? { type: "string" } : kind, raw)
  return result.ok ? result.value : raw
}

function requestError(entry: RegisteredCommand, row: HttpPathEntry, issues: ArgumentIssue[], reason?: "invalid_json"): MextError<"INVALID_ARGUMENT"> {
  return new MextError("INVALID_ARGUMENT", `Invalid arguments for ${entry.id}: ${issues.map((i) => i.message).join("; ")}`, {
    command: entry.id,
    missing_fields: [],
    issues,
    expected_schema: row.inputSchema,
    examples: row.files.some((f) => f.inputSchema !== undefined) ? [] : [...entry.command.examples],
    ...(reason ? { reason } : {}),
  })
}

function inputHeaderError(entry: RegisteredCommand, row: HttpPathEntry, reason: "input_state" | "input_responses", message: string): MextError<"INVALID_ARGUMENT"> {
  const header = reason === "input_state" ? INPUT_STATE_HEADER : INPUT_RESPONSES_HEADER
  return new MextError("INVALID_ARGUMENT", `Invalid arguments for ${entry.id}: ${message}`, {
    command: entry.id,
    missing_fields: [],
    issues: [{ path: header, code: `invalid_${reason}`, message }],
    expected_schema: row.inputSchema,
    examples: [],
    reason,
  })
}

function decodeAnswers(raw: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(base64urlBytes(raw)))
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function base64urlBytes(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(value)) throw new TypeError("not base64url")
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "")
  const binary = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4))
  return Uint8Array.from(binary, (c) => c.charCodeAt(0))
}

function propertiesOf(schema: JsonSchema): Record<string, JsonSchema> {
  const p = schema.properties
  return p !== null && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, JsonSchema>) : {}
}

/** Mext-Client: <name>/<version> (자가 신고). 마지막 "/" 뒤 = version */
function clientOf(header: string | null): ReportedClient | undefined {
  if (header === null || header.trim() === "") return undefined
  const value = header.trim()
  const slash = value.lastIndexOf("/")
  return reportedClient(slash > 0 ? { name: value.slice(0, slash), version: value.slice(slash + 1) } : { name: value })
}

/* 응답 */

function notFound(path: string): Reply {
  return { status: 404, body: { error: { code: "UNKNOWN_COMMAND", message: `No HTTP API path ${path}.`, path } } }
}

function rejected(status: number, reason: string, message: string): Reply {
  return { status, body: { error: { code: "REQUEST_REJECTED", message, reason } } }
}

function toResponse(reply: Reply, versionHeaders: Record<string, string>, head: boolean): Response {
  const headers = { "Content-Type": "application/json", ...versionHeaders, "Cache-Control": "no-store", ...reply.headers }
  return new Response(head ? null : JSON.stringify(reply.body), { status: reply.status, headers })
}

/**
 * SSE (§4.5): progress 이벤트 · keepalive 주석 · 마지막 result 이벤트 { status, body }.
 * 스트림 취소 (연결 종료) = 실행 signal abort
 */
function sse(
  run: (signal: AbortSignal, progress: (update: ProgressUpdate) => void) => Promise<Reply>,
  requestSignal: AbortSignal,
  versionHeaders: Record<string, string>,
  keepaliveMs: number,
): Response {
  const cancelled = new AbortController()
  const encoder = new TextEncoder()
  let timer: ReturnType<typeof setInterval> | undefined
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true
      const write = (text: string): void => {
        if (!open) return
        try {
          controller.enqueue(encoder.encode(text))
        } catch {
          open = false
        }
      }
      timer = setInterval(() => write(": keepalive\n\n"), keepaliveMs)
      const progress = (update: ProgressUpdate): void => write(`event: progress\ndata: ${JSON.stringify(update)}\n\n`)
      void run(AbortSignal.any([requestSignal, cancelled.signal]), progress)
        .then((reply) => write(`event: result\ndata: ${JSON.stringify({ status: reply.status, body: reply.body })}\n\n`))
        .finally(() => {
          clearInterval(timer)
          if (!open) return
          open = false
          try {
            controller.close()
          } catch {
            // 이미 취소된 스트림
          }
        })
    },
    cancel() {
      clearInterval(timer)
      cancelled.abort(new AbortReason("disconnected"))
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
      ...versionHeaders,
    },
  })
}

/** YYYY-MM-DD → HTTP-date (그날 00:00 UTC, Sunset · RFC 8594) */
function httpDate(date: string): string {
  return new Date(`${date}T00:00:00Z`).toUTCString()
}

/** YYYY-MM-DD → Deprecation 값 (RFC 9745 structured date: @<epoch 초>) */
function deprecationDate(date: string): string {
  return `@${Date.parse(`${date}T00:00:00Z`) / 1000}`
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } })
}

/* 요청 본문 */

/** 본문을 limit 바이트까지. Content-Length 초과 = 읽지 않고, 스트림 초과 = 읽기 중단 후 "too-large" */
async function readBody(request: Request, limit: number): Promise<Uint8Array | "too-large"> {
  const declared = Number(request.headers.get("content-length") ?? "")
  if (Number.isFinite(declared) && declared > limit) {
    await discard(request)
    return "too-large"
  }
  if (request.body === null) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = request.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => {})
      return "too-large"
    }
    chunks.push(value)
  }
  const out = new Uint8Array(size)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out
}

/** 읽지 않을 본문 버림 */
async function discard(request: Request): Promise<void> {
  await request.body?.cancel().catch(() => {})
}

function isJson(contentType: string): boolean {
  return contentType.split(";")[0]!.trim().toLowerCase() === "application/json"
}

function accepts(accept: string | null, type: string): boolean {
  return accept !== null && accept.split(",").some((part) => part.split(";")[0]!.trim().toLowerCase() === type)
}

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V }
}
