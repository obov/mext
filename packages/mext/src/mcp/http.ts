import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { createMcpHandler, isLegacyRequest, type McpHttpHandler } from "@modelcontextprotocol/server"
import type { MextApp } from "../command.ts"
import { isMextError, type MextError } from "../errors.ts"
import { ANONYMOUS, type Principal } from "../principal.ts"
import type { Registry } from "../registry.ts"
import { DEFAULT_HOST, DEFAULT_PORT, MCP_PATH } from "./constants.ts"
import type { Instrumentation } from "../instrumentation.ts"
import type { ToolExposure } from "./dispatch.ts"
import { createMcpServerFactory, principalAuthInfo, type McpCoreOptions } from "./server.ts"

/** 요청 본문 상한 (SDK 기본과 같음) */
export const MAX_BODY_BYTES = 4 * 1024 * 1024

export interface McpAuthRequest {
  /** Authorization 헤더 원문 */
  authorization: string | undefined
}

export interface McpHttpOptions {
  registry: Registry
  app?: () => MextApp | Promise<MextApp>
  /**
   * 요청마다 Authorization → Principal. 없으면 모든 요청 = ANONYMOUS (readOnly 명령어만).
   * 잘못된 토큰은 unauthenticated() 를 던진다 → HTTP 401. anonymous 로 낮추지 않는다
   */
  auth?: (req: McpAuthRequest) => Principal | Promise<Principal>
  tools?: ToolExposure
  server?: {
    /** 기본 127.0.0.1 */
    host?: string
    /** 기본 3100. 0 = 임의 포트 */
    port?: number
    /**
     * Origin 허용 목록 (https://app.example.com 형식, "*" = 전체).
     * 미지정 = loopback (localhost · 127.0.0.1 · [::1], 포트 무관) 만. Origin 헤더 없는 요청은 항상 통과
     */
    allowedOrigins?: string[]
  }
  /** serverInfo.name · 안내 문구. 기본 "mext" */
  name?: string
  /** 응답에 영향 없는 오류 보고 (auth 예외 · SDK 내부 오류) */
  onerror?: (error: Error) => void
  /** MRTR requestState 서명 키. McpCoreOptions.requestStateKey */
  requestStateKey?: McpCoreOptions["requestStateKey"]
  /** 주기 progress 간격 (ms). McpCoreOptions.progressInterval */
  progressInterval?: number
  /** loadInstrumentation 결과 (onCommandError · span, transport = "http") */
  instrumentation?: Instrumentation
  /**
   * OAuth 보호 자원 메타데이터 (RFC 9728). 지정하면 GET /.well-known/oauth-protected-resource/mcp ·
   * /.well-known/oauth-protected-resource 응답, 401 의 WWW-Authenticate 에 resource_metadata.
   * 클라이언트 (mext login · MCP 클라이언트) 가 인가 서버를 찾는 데 쓴다
   */
  oauth?: OAuthResourceOptions
}

export interface OAuthResourceOptions {
  /** 인가 서버 issuer URL (1개 이상) */
  authorizationServers: string[]
  scopesSupported?: string[]
  /** 토큰 대상 자원 ID (RFC 8707). 기본 = 요청 Host 기준 http://<host>/mcp (프록시 · TLS 뒤에서는 지정) */
  resource?: string
}

/** RFC 9728 well-known 경로 */
export const PROTECTED_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource"

export type McpHttpListener = ((req: IncomingMessage, res: ServerResponse) => void) & {
  /** 진행 중인 요청 abort · SDK handler 정리 */
  close(): Promise<void>
}

/**
 * Streamable HTTP (2026-07-28) node:http 요청 처리기.
 * 순서: 경로 (404) → Origin (403) → 메서드 (POST 외 405) → 본문 (413) → auth (401) → SDK createMcpHandler.
 * SDK 가 요청별 버전 · 헤더 검증 (-32020) · server/discover · Mcp-Param-Command · 2025 레거시 stateless 를 처리.
 */
export function createMcpHttpHandler(options: McpHttpOptions): McpHttpListener {
  const factory = createMcpServerFactory({
    registry: options.registry,
    ...(options.app ? { app: options.app } : {}),
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.name ? { name: options.name } : {}),
    ...(options.requestStateKey !== undefined ? { requestStateKey: options.requestStateKey } : {}),
    ...(options.progressInterval !== undefined ? { progressInterval: options.progressInterval } : {}),
    ...(options.instrumentation ? { instrumentation: options.instrumentation } : {}),
    transport: "http",
  })
  const onerror = options.onerror
  const report = (error: unknown) => {
    try {
      onerror?.(error instanceof Error ? error : new Error(String(error)))
    } catch {
      // 보고는 응답을 바꾸지 않는다
    }
  }
  const sdkOptions = onerror ? { onerror: report } : {}
  // 진행률 없는 요청 = JSON (auto: 관련 메시지가 없으면 단일 JSON), 진행률 있는 요청 = SSE
  const jsonHandler = createMcpHandler(factory, { ...sdkOptions, responseMode: "auto" })
  const sseHandler = createMcpHandler(factory, { ...sdkOptions, responseMode: "sse" })
  const allowedOrigins = options.server?.allowedOrigins
  const inflight = new Set<AbortController>()

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = requestUrl(req)
    const oauth = options.oauth
    if (oauth && (url.pathname === PROTECTED_RESOURCE_METADATA_PATH || url.pathname === protectedResourceMetadataPath())) {
      if (req.method !== "GET") return sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET" })
      return sendJson(res, 200, protectedResourceMetadata(oauth, url))
    }
    if (url.pathname !== MCP_PATH) return sendJson(res, 404, rpcError(-32_000, `Not found. The MCP endpoint is POST ${MCP_PATH}.`))
    const origin = header(req, "origin")
    if (origin !== undefined && origin !== "" && !originAllowed(origin, allowedOrigins)) {
      return sendJson(res, 403, rpcError(-32_000, `Forbidden: origin ${origin} is not allowed.`))
    }
    if (req.method !== "POST") {
      return sendJson(res, 405, rpcError(-32_000, "Method not allowed."), { Allow: "POST" })
    }

    const body = await readBody(req, MAX_BODY_BYTES)
    if (body === "too-large") return sendJson(res, 413, rpcError(-32_000, "Request body too large."))
    const parsed = parseJson(body)
    const id = requestId(parsed)

    let principal: Principal = ANONYMOUS
    if (options.auth) {
      try {
        principal = await options.auth({ authorization: header(req, "authorization") })
      } catch (error) {
        if (isMextError(error, "UNAUTHENTICATED")) {
          return sendUnauthenticated(res, error, id, oauth ? resourceMetadataUrl(oauth, url) : undefined)
        }
        report(error)
        return sendJson(res, 500, rpcError(-32_603, "Internal server error", undefined, id))
      }
    }

    const controller = new AbortController()
    inflight.add(controller)
    res.on("close", () => {
      if (!res.writableFinished) controller.abort()
      inflight.delete(controller)
    })

    const request = new Request(url, {
      method: "POST",
      headers: forwardHeaders(req),
      body: new Uint8Array(body),
      signal: controller.signal,
    })
    const parsedBody = parsed === NOT_JSON ? undefined : parsed
    // 2025-11-25 이하 (envelope 없음) = SDK stateless 레거시 경로. 진행률 기반 SSE 전환은 2026-07-28 요청만
    const legacy = await isLegacyRequest(request, parsedBody, { maxRequestBodySize: MAX_BODY_BYTES })
    const handler: McpHttpHandler = !legacy && hasProgressToken(parsedBody) ? sseHandler : jsonHandler
    const response = await handler.fetch(request, {
      authInfo: principalAuthInfo(principal),
      ...(parsedBody !== undefined ? { parsedBody } : {}),
    })
    await sendResponse(res, response)
  }

  const listener = ((req: IncomingMessage, res: ServerResponse) => {
    handle(req, res).catch((error: unknown) => {
      report(error)
      if (!res.headersSent && !res.destroyed) sendJson(res, 500, rpcError(-32_603, "Internal server error"))
      else res.destroy()
    })
  }) as McpHttpListener
  listener.close = async () => {
    for (const c of inflight) c.abort()
    inflight.clear()
    await Promise.all([jsonHandler.close(), sseHandler.close()])
  }
  return listener
}

export interface McpHttpServer {
  /** http://<host>:<port>/mcp */
  url: string
  host: string
  port: number
  close(): Promise<void>
}

/** createMcpHttpHandler + node:http listen. 기본 127.0.0.1:3100 */
export async function startMcpHttpServer(options: McpHttpOptions): Promise<McpHttpServer> {
  const listener = createMcpHttpHandler(options)
  const server = createServer(listener)
  const host = options.server?.host ?? DEFAULT_HOST
  const port = options.server?.port ?? DEFAULT_PORT
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, host, () => {
      server.off("error", reject)
      resolve()
    })
  })
  const address = server.address() as AddressInfo
  return {
    url: `http://${formatHost(host)}:${address.port}${MCP_PATH}`,
    host,
    port: address.port,
    async close() {
      await listener.close()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/* Origin */

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"])

/** Origin 허용 여부. allowed 미지정 = loopback 만, 지정 = 목록의 origin 과 정확히 일치 ("*" = 전체) */
export function originAllowed(origin: string, allowed: readonly string[] | undefined): boolean {
  if (allowed?.includes("*")) return true
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false
  if (allowed === undefined) return LOOPBACK_HOSTNAMES.has(url.hostname)
  return allowed.some((entry) => normalizeOrigin(entry) === url.origin)
}

function normalizeOrigin(entry: string): string | undefined {
  try {
    return new URL(entry).origin
  } catch {
    return undefined
  }
}

/* node:http ↔ fetch */

/** 무시하는 헤더 (stateless): 세션 · SSE 재개 */
const DROPPED_HEADERS = new Set(["mcp-session-id", "last-event-id"])

function forwardHeaders(req: IncomingMessage): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || DROPPED_HEADERS.has(name) || name.startsWith(":")) continue
    if (Array.isArray(value)) for (const v of value) headers.append(name, v)
    else headers.set(name, value)
  }
  return headers
}

function requestUrl(req: IncomingMessage): URL {
  try {
    return new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`)
  } catch {
    return new URL(req.url ?? "/", "http://localhost")
  }
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  return Array.isArray(value) ? value[0] : value
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer | "too-large"> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    size += buf.length
    if (size > limit) return "too-large"
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  if (res.destroyed) {
    await response.body?.cancel().catch(() => {})
    return
  }
  res.statusCode = response.status
  response.headers.forEach((value, name) => res.setHeader(name, value))
  if (response.body === null) {
    res.end()
    return
  }
  const reader = response.body.getReader()
  // 클라이언트가 SSE 스트림을 닫으면 = 취소. SDK 가 transport 를 닫고 핸들러 signal 을 abort, 이후 메시지는 버린다
  const onClose = () => {
    if (!res.writableFinished) void reader.cancel().catch(() => {})
  }
  res.on("close", onClose)
  res.flushHeaders()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done || res.destroyed) break
      res.write(value)
    }
  } catch {
    // 스트림 취소 · 생산자 오류: 아래에서 응답을 닫는다
  } finally {
    res.off("close", onClose)
  }
  if (!res.destroyed) res.end()
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text), ...headers })
  res.end(text)
}

function sendUnauthenticated(
  res: ServerResponse,
  error: MextError<"UNAUTHENTICATED">,
  id: string | number | null,
  resourceMetadata: string | undefined,
): void {
  const params: string[] = []
  if (error.details.reason === "invalid_token") params.push('error="invalid_token"')
  if (resourceMetadata !== undefined) params.push(`resource_metadata="${resourceMetadata}"`)
  const challenge = params.length > 0 ? `Bearer ${params.join(", ")}` : "Bearer"
  sendJson(res, 401, rpcError(-32_001, error.message, error.toJSON(), id), { "WWW-Authenticate": challenge })
}

/* OAuth 보호 자원 메타데이터 (RFC 9728) */

/** MCP 엔드포인트 경로를 삽입한 well-known 경로 (/.well-known/oauth-protected-resource/mcp) */
function protectedResourceMetadataPath(): string {
  return `${PROTECTED_RESOURCE_METADATA_PATH}${MCP_PATH}`
}

function resourceOf(oauth: OAuthResourceOptions, url: URL): string {
  return oauth.resource ?? `${url.origin}${MCP_PATH}`
}

function resourceMetadataUrl(oauth: OAuthResourceOptions, url: URL): string {
  const resource = new URL(resourceOf(oauth, url))
  const path = resource.pathname.replace(/\/$/, "")
  return `${resource.origin}${PROTECTED_RESOURCE_METADATA_PATH}${path}`
}

function protectedResourceMetadata(oauth: OAuthResourceOptions, url: URL): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    resource: resourceOf(oauth, url),
    authorization_servers: [...oauth.authorizationServers],
    bearer_methods_supported: ["header"],
  }
  if (oauth.scopesSupported) doc.scopes_supported = [...oauth.scopesSupported]
  return doc
}

function rpcError(code: number, message: string, data?: unknown, id: string | number | null = null) {
  return { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } }
}

const NOT_JSON = Symbol("not-json")

function parseJson(body: Buffer): unknown {
  if (body.length === 0) return NOT_JSON
  try {
    return JSON.parse(body.toString("utf8"))
  } catch {
    return NOT_JSON
  }
}

function requestId(body: unknown): string | number | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null
  const { id, method } = body as { id?: unknown; method?: unknown }
  if (typeof method !== "string") return null
  return typeof id === "string" || typeof id === "number" ? id : null
}

function hasProgressToken(body: unknown): boolean {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return false
  const meta = (body as { params?: { _meta?: { progressToken?: unknown } } }).params?._meta
  return meta !== null && typeof meta === "object" && meta.progressToken !== undefined
}

function formatHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
}
