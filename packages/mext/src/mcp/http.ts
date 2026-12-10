import { createApprovals, type Approvals } from "../approval.ts"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, createMcpHandler, InMemoryServerEventBus, isLegacyRequest, PROTOCOL_VERSION_META_KEY, type McpHttpHandler } from "@modelcontextprotocol/server"
import { auditHidden } from "../audit.ts"
import type { MextApp } from "../command.ts"
import { AbortReason, isMextError, unauthenticated, type MextError } from "../errors.ts"
import { defaultSurface, reportedClient, surfaceOf, type BuiltinSurface, type ReportedClient } from "../caller.ts"
import { exposedRegistry } from "../expose.ts"
import { ANONYMOUS, assertCallerFields, type Principal } from "../principal.ts"
import type { RegisteredCommand, Registry } from "../registry.ts"
import { createRouteDispatcher, onceApp, type RouteEntry, type RouteGuard, type RouteMethod, type RouteOptions } from "../route.ts"
import { authorizationServerMetadataPath } from "../oauth-metadata.ts"
import { DEFAULT_HOST, DEFAULT_PORT, MAX_BODY_BYTES, MCP_PATH, PROTECTED_RESOURCE_PREFIX } from "./constants.ts"
import { allowedByFunction, hostAllowed, LOOPBACK_ENTRY, LOOPBACK_HOSTNAMES, type AllowedHosts, type AllowedOrigins } from "./host.ts"
import type { Instrumentation } from "../instrumentation.ts"
import type { ToolExposure } from "./dispatch.ts"
import { createMcpServerFactory, principalAuthInfo, type McpCoreOptions } from "./server.ts"
import { createSettingsRuntime, type SettingsRuntime, type SettingsValues } from "../settings.ts"
import type { MextState } from "../state.ts"
import { bridgeResourceUpdates, narrowListenRequest, resourceUpdatedFn, trackBody } from "./subscriptions.ts"
import { hasTaskCommands, requestsTask } from "./tasks.ts"
import { createHttpApi, type HttpApiHandler } from "../http/adapter.ts"
import { resolveApi, type ApiConfig } from "../http/config.ts"
import { createMetaHandler, type MetaOptions } from "../http/meta.ts"
import { docsPage, openApiDocuments, type OpenApiDocuments } from "../http/openapi.ts"
import { assertHttpPaths } from "../http/paths.ts"
import type { VersionFileEntry } from "../http/version.ts"
import { authContextOf, effectivePublicUrl, effectiveResource, normalizePublicUrl } from "../public-url.ts"

export { MAX_BODY_BYTES }

export interface McpAuthRequest {
  /** Authorization 헤더 원문 */
  authorization: string | undefined
  /** 요청 헤더 (세션 쿠키 · 프록시가 붙인 헤더). 복사본 */
  headers: Headers
  /** 어댑터 기본 표면. POST /mcp = "mcp". 반환 Principal.surface 로 논리 표면을 바꿀 수 있다 */
  surface: BuiltinSurface
  /** 요청 _meta 의 clientInfo (2026-07-28). 자가 신고 값: 주체 · 행위자 · 표면 판정에 쓰지 않는다 */
  client: ReportedClient | undefined
  /**
   * 요청이 선언한 프로토콜 판 (POST /mcp 만, 그 밖의 경로 = 필드 없음). 자가 신고 값: 기록 · 진단용, 주체 · 권한 · 표면 판정에 쓰지 않는다.
   * 2026-07-28 = 요청 _meta, 2025 = initialize 의 params.protocolVersion · 그 밖의 요청 = MCP-Protocol-Version 헤더
   */
  protocolVersion?: string
  /**
   * 요청이 선언한 클라이언트 기능 (POST /mcp 만). 자가 신고 값 (protocolVersion 과 같은 취급).
   * 2026-07-28 = 요청 _meta, 2025 = initialize 의 params.capabilities · 그 밖의 요청 = 없음
   */
  clientCapabilities?: Record<string, unknown>
  /** routes/ 요청 (export auth, §12.4) 만. method = 요청 메서드 (HEAD = GET), path = route 파일 패턴 ("/items/[id]"). POST /mcp = 없음 */
  route?: { method: RouteMethod; path: string }
}

/**
 * auth 의 두 번째 인자. 1인자 auth (req) => … 는 그대로 동작
 */
export interface McpAuthContext {
  /**
   * ctx.app 과 같은 인스턴스 (onStart 로 만든 DB 등. 프로세스당 1회) 를 돌려주는 함수. 불투명 토큰 · 철회 목록 조회용.
   * 호출할 때만 app 을 만든다 (부르지 않는 auth 는 onStart 에 영향받지 않는다). app · onStart 미설정 = undefined 로 resolve.
   * 생성 실패 = app() reject = auth 예외와 같음 (500 + onerror, 다음 요청에서 재시도)
   */
  app: () => Promise<MextApp | undefined>
  /**
   * 이 요청의 실효 공개 URL (server.publicUrl > 요청 URL origin, PRM resource 와 같은 결정). 접근마다 새 URL, href 는 "/" 로 끝난다.
   * 모든 auth 호출 경로 (/mcp · routes · HTTP API · 루트 메타) 가 같은 값을 준다
   */
  readonly publicUrl: URL
  /** 실효 resource (PRM resource 와 같은 값: oauth.resource > server.publicUrl + /mcp > 요청 URL origin + /mcp). oauth 설정 없음 = undefined. 토큰 audience 검사는 앱이 한다 */
  readonly resource?: string
}

export interface McpHttpOptions {
  registry: Registry
  app?: () => MextApp | Promise<MextApp>
  /**
   * 요청마다 Authorization → Principal. 없으면 모든 요청 = ANONYMOUS (readOnly 명령어만).
   * 잘못된 토큰은 unauthenticated() 를 던진다 → HTTP 401. anonymous 로 낮추지 않는다
   */
  auth?: (req: McpAuthRequest, ctx: McpAuthContext) => Principal | Promise<Principal>
  tools?: ToolExposure
  server?: {
    /** 기본 127.0.0.1 */
    host?: string
    /** 기본 3100. 0 = 임의 포트 */
    port?: number
    /**
     * Origin 허용 목록 (https://app.example.com · chrome-extension://<id> 형식, "*" = 전체, "loopback" = loopback).
     * 미지정 = loopback (localhost · 127.0.0.1 · [::1], 포트 무관) 만. Origin 헤더 없는 요청은 항상 통과.
     * 함수 = 요청마다 Origin 원문으로 호출, true 만 통과 (예외 = 거부 + onerror)
     */
    allowedOrigins?: AllowedOrigins
    /**
     * Host 허용 목록 (api.example.com = 모든 포트 · api.example.com:8443 = 그 포트만, "loopback" = loopback, "*" = 전체).
     * 미지정 = 검사 없음. 지정 = 목록 밖 Host 의 모든 요청 (/mcp · routes · well-known) = 403 (DNS rebinding 방어).
     * 함수 = 요청마다 Host 원문으로 호출, true 만 통과 (예외 = 거부 + onerror)
     */
    allowedHosts?: AllowedHosts
    /** POST /mcp 본문 상한 (바이트). 기본 MAX_BODY_BYTES (4 MiB). 넘으면 413. route 의 export maxBodyBytes = true 도 이 값 */
    maxBodyBytes?: number
    /**
     * 이 서버의 공개 origin (https · loopback 만 http · path 는 없음 또는 "/" · query · fragment · userinfo 금지, 끝 "/" 정규화). 위반 = TypeError.
     * 보호 자원 메타데이터 resource · 401 resource_metadata 의 기본 origin (oauth.resource 가 있으면 그 값이 우선). 미지정 = 요청 URL origin.
     * 요청 헤더 (X-Forwarded-* · Forwarded) 는 보지 않는다. Host · Origin 판정 (allowedHosts · allowedOrigins) 에는 쓰지 않는다
     */
    publicUrl?: string
  }
  /** serverInfo.name · 안내 문구. 기본 "mext" */
  name?: string
  /** serverInfo.version (specs/mext.md §10 버전). 기본 mext 버전 */
  version?: string
  /** initialize · server/discover 결과 instructions */
  instructions?: string
  /** 서버 capabilities 에 병합 (experimental) */
  capabilities?: McpCoreOptions["capabilities"]
  /** mcp.extensions 의 서버 출력 (specs/extensions.md §2.4). McpCoreOptions.extensions */
  extensions?: McpCoreOptions["extensions"]
  /** serverInfo.icons (인라인 값) */
  icons?: McpCoreOptions["icons"]
  /** 응답에 영향 없는 오류 보고 (auth 예외 · SDK 내부 오류) */
  onerror?: (error: Error) => void
  /** MRTR requestState 서명 키. McpCoreOptions.requestStateKey */
  requestStateKey?: McpCoreOptions["requestStateKey"]
  /** 주기 progress 간격 (ms). McpCoreOptions.progressInterval */
  progressInterval?: number
  /** loadInstrumentation 결과 (onCommandError · span, transport = "http") */
  instrumentation?: Instrumentation
  /** _meta["dev.mext/manifestHash"]. McpCoreOptions.manifestHash (기본 = registry 로 계산) */
  manifestHash?: string
  /**
   * OAuth 보호 자원 메타데이터 (RFC 9728). 지정하면 GET /.well-known/oauth-protected-resource/mcp ·
   * /.well-known/oauth-protected-resource 응답, 401 의 WWW-Authenticate 에 resource_metadata.
   * 클라이언트 (mext login · MCP 클라이언트) 가 인가 서버를 찾는 데 쓴다
   */
  oauth?: OAuthResourceOptions
  /**
   * routes/ (§12.4). MCP 엔드포인트 밖 경로. ctx.app = MCP 와 같은 인스턴스.
   * Origin 검사 · auth = 기본 없음. 모듈의 export origin · auth (없으면 routeDefaults) 가 있으면 allowedOrigins · auth 를 /mcp 와 같은 규칙으로
   */
  routes?: readonly RouteEntry[]
  /** 설정 routes (§12.4): 모든 route 의 auth · origin · maxBodyBytes 기본값. 모듈 export 가 덮어쓴다 */
  routeDefaults?: RouteOptions
  /** 주입 state (§12.1). 자원 구독 · ctx.resourceUpdated (§12.5) */
  state?: MextState
  /** McpCoreOptions.taskTiming (테스트) */
  taskTiming?: McpCoreOptions["taskTiming"]
  /** McpCoreOptions.taskExecution. handler.js = "waitUntil" */
  taskExecution?: McpCoreOptions["taskExecution"]
  /** 감사 (config.audit, §11.1) */
  audit?: McpCoreOptions["audit"]
  /** 이벤트 (config.events, §11.2) */
  events?: McpCoreOptions["events"]
  /** MCP Events 시험 주입 (공개 아님, §11.3) */
  eventsRuntime?: McpCoreOptions["eventsRuntime"]
  /** 승인의 표면별 확인 방식 (config.approval, §4 승인) */
  approval?: McpCoreOptions["approval"]
  /**
   * HTTP API (config.api, specs/http.md). {basePath}/<버전>/** 경로. 없음 = HTTP API 없음.
   * 경로 표 검사 실패 (빌드 오류와 같은 issue) = 생성 시 MextBuildError
   */
  api?: ApiConfig
  /** OpenAPI info.title · docs 제목 (openApiTitle). 기본 = name 또는 "mext" */
  apiTitle?: string
  /** 미리 만든 OpenAPI 문서 (mext start = .mext/openapi/). 없음 = 생성 시 메모리에 만든다 */
  apiDocuments?: OpenApiDocuments
  /** 변환 파일 (specs/http.md §7. loadVersionFiles · manifest). 없음 = 모든 버전이 commands/ 모양 */
  apiVersionFiles?: readonly VersionFileEntry[]
  /** 루트 메타 · /health (config.meta, specs/http.md §9). 없음 = 없음 (GET / = 404) */
  meta?: MetaOptions
}

/** fetch 의 두 번째 인자. waitUntil = 응답 후 실행 유지 (handler.js 플랫폼, tasks §10) */
export interface McpFetchContext {
  waitUntil?: (promise: Promise<unknown>) => void
}

export interface OAuthResourceOptions {
  /** 인가 서버 issuer URL (1개 이상) */
  authorizationServers: string[]
  scopesSupported?: string[]
  /**
   * 토큰 대상 자원 ID (RFC 8707). 우선순위 = 이 값 > server.publicUrl + /mcp > 요청 URL origin + /mcp.
   * 프록시 · TLS · Host 재작성 뒤에서는 server.publicUrl 을 지정한다 (path 까지 바꿀 때만 이 값)
   */
  resource?: string
  /**
   * 앱 인가 서버의 RFC 8414 메타데이터 (정적 객체, snake_case). 있으면 mext 가 /.well-known/oauth-authorization-server[/issuer 경로] 로 그대로 응답한다.
   * 없음 = 응답하지 않음 (routes/.well-known/ route 나 외부 인가 서버를 쓴다). 형식 검사 = 설정 로드 때 (oauth-metadata.ts)
   */
  authorizationServerMetadata?: OAuthAuthorizationServerMetadata
}

/** RFC 8414 §2 인가 서버 메타데이터. 필수 필드 외 RFC 8414 · 확장 필드는 그대로 통과 */
export interface OAuthAuthorizationServerMetadata {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  response_types_supported: string[]
  /** S256 포함 필수 (MCP 클라이언트가 PKCE S256 을 요구) */
  code_challenge_methods_supported: string[]
  jwks_uri?: string
  registration_endpoint?: string
  [field: string]: unknown
}

/** RFC 9728 well-known 경로 */
export const PROTECTED_RESOURCE_METADATA_PATH = PROTECTED_RESOURCE_PREFIX

export type McpHttpListener = ((req: IncomingMessage, res: ServerResponse) => void) & {
  /** subscriptions/listen 스트림을 완료 result 후 닫고 → 진행 중인 요청 abort · SDK handler 정리 */
  close(): Promise<void>
  /** subscriptions/listen 스트림만 완료 result 후 닫는다 (mext dev 자식 교체). 이후 listen 요청은 계속 받는다 */
  closeSubscriptions(): Promise<void>
}

/** Web 표준 (Request → Response) MCP 처리기. handler.js · 다른 런타임 · node:http 어댑터가 공유 */
export interface McpFetchHandler {
  /** 거부하지 않는다 (내부 오류 = 500 JSON-RPC 오류). request.signal abort = 핸들러 ctx.signal abort (task 제외) */
  fetch(request: Request, context?: McpFetchContext): Promise<Response>
  /** SDK handler 정리 (subscriptions/listen 스트림 = 완료 result 후 닫음) · 실행 중 task 취소 (상한 5초) */
  close(): Promise<void>
  /** 열린 subscriptions/listen 스트림을 완료 result 후 닫는다. 소비자가 끝까지 읽으면 resolve (상한 1초) */
  closeSubscriptions(): Promise<void>
}

/**
 * Streamable HTTP (2026-07-28) 의 transport 무관 처리 (Web Request → Response).
 * 순서: Host (allowedHosts, 모든 경로 403) → OAuth well-known → 루트 메타 · /health (meta) → HTTP API (api, specs/http.md) → 경로 (routes · 404) → Origin (403) → 메서드 (POST 외 405) → 본문 (413) → auth (401) → SDK createMcpHandler.
 * SDK 가 요청별 버전 · 헤더 검증 (-32020) · server/discover · Mcp-Param-Command · 2025 레거시 stateless 를 처리.
 * progressToken 있는 2026-07-28 요청 = SSE 응답 (진행률 알림), 그 외 = JSON.
 */
export function createMcpFetchHandler(rawOptions: McpHttpOptions): McpFetchHandler {
  // server.publicUrl = 형식 검사 후 정규화 (origin). 이후 모든 결정이 이 값을 쓴다
  const options: McpHttpOptions =
    rawOptions.server?.publicUrl === undefined ? rawOptions : { ...rawOptions, server: { ...rawOptions.server, publicUrl: normalizePublicUrl(rawOptions.server.publicUrl) } }
  // ctx.app = 프로세스당 1회. 명령어 · route · auth 가 공유
  const app = options.app ? onceApp(options.app) : undefined
  const publicUrl = options.server?.publicUrl
  const authApp = async (): Promise<MextApp | undefined> => (app ? await app() : undefined)
  // 요청별 auth 두 번째 인자: publicUrl · resource 는 요청 URL 에 따라 정해진다 (public-url.ts 의 결정 함수)
  const authContext = (url: URL): McpAuthContext =>
    authContextOf(authApp, publicUrl, url, options.oauth ? resourceOf(options.oauth, publicUrl, url) : undefined)
  const resourceUpdated = resourceUpdatedFn(options.state)
  const report = reporter(options.onerror)
  const originOk = originJudge(options.server?.allowedOrigins, report)
  const routes = options.routes?.length
    ? createRouteDispatcher({
        routes: options.routes,
        app: onceApp(app),
        resourceUpdated,
        ...optionalApprovals(createApprovals(options.approval, options.state)),
        guard: routeGuard(options, originOk, report, authContext),
        maxBodyBytes: options.server?.maxBodyBytes ?? MAX_BODY_BYTES,
        ...(options.server?.publicUrl !== undefined ? { publicUrl: options.server.publicUrl } : {}),
        ...(options.routeDefaults ? { defaults: options.routeDefaults } : {}),
      })
    : undefined
  const factory = createMcpServerFactory({
    registry: options.registry,
    ...(app ? { app } : {}),
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.name ? { name: options.name } : {}),
    ...(options.version ? { version: options.version } : {}),
    ...(options.instructions !== undefined ? { instructions: options.instructions } : {}),
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),
    ...(options.extensions ? { extensions: options.extensions } : {}),
    ...(options.icons ? { icons: options.icons } : {}),
    ...(options.requestStateKey !== undefined ? { requestStateKey: options.requestStateKey } : {}),
    ...(options.progressInterval !== undefined ? { progressInterval: options.progressInterval } : {}),
    ...(options.instrumentation ? { instrumentation: options.instrumentation } : {}),
    ...(options.manifestHash !== undefined ? { manifestHash: options.manifestHash } : {}),
    ...(options.state ? { state: options.state } : {}),
    ...(options.taskTiming ? { taskTiming: options.taskTiming } : {}),
    ...(options.taskExecution ? { taskExecution: options.taskExecution } : {}),
    ...(options.audit ? { audit: options.audit } : {}),
    ...(options.events ? { events: options.events } : {}),
    ...(options.eventsRuntime ? { eventsRuntime: options.eventsRuntime } : {}),
    ...(options.approval ? { approval: options.approval } : {}),
    transport: "http",
  })
  const tasks = options.state?.store !== undefined && hasTaskCommands(options.registry)
  const maxBodyBytes = options.server?.maxBodyBytes ?? MAX_BODY_BYTES
  const sdkOptions = { ...(options.onerror ? { onerror: report } : {}), maxRequestBodySize: maxBodyBytes }
  // subscriptions/listen (§12.5) = 전용 SDK handler (ack · 15초 keepalive · 완료 result). 갱신 = state 허브 → SDK bus
  const listenBus = new InMemoryServerEventBus(report)
  const subscriptions = { state: options.state, resources: options.registry.resources }
  const unbridge = bridgeResourceUpdates(listenBus, { ...subscriptions, onerror: report })
  const createListenHandler = (): McpHttpHandler => createMcpHandler(factory, { ...sdkOptions, bus: listenBus })
  let listenHandler = createListenHandler()
  const listenBodies = new Set<Promise<void>>()
  // 진행률 없는 요청 = JSON (auto: 관련 메시지가 없으면 단일 JSON), 진행률 있는 요청 = SSE
  const jsonHandler = createMcpHandler(factory, { ...sdkOptions, responseMode: "auto" })
  const sseHandler = createMcpHandler(factory, { ...sdkOptions, responseMode: "sse" })

  const allowedHosts = options.server?.allowedHosts
  const authServerMetadata = authorizationServerMetadataRoute(options.oauth, options.server?.publicUrl, report)
  warnResourceOrigin(options.oauth, options.server?.publicUrl, report)
  const httpApi = options.api === undefined ? undefined : httpApiHandler(options, onceApp(app), resourceUpdated, report, maxBodyBytes, originOk, authContext)
  const meta = options.meta === undefined ? undefined : metaHandler(options, options.meta, report, authContext)

  const handle = async (request: Request, context: McpFetchContext | undefined): Promise<Response> => {
    const url = new URL(request.url)
    if (allowedHosts !== undefined) {
      const host = request.headers.get("host") ?? url.host
      if (!(typeof allowedHosts === "function" ? await allowedByFunction(allowedHosts, host, report) : hostAllowed(host, allowedHosts))) {
        await request.body?.cancel().catch(() => {})
        const message = `Forbidden: host ${host} is not allowed.`
        if (url.pathname === MCP_PATH) return jsonResponse(403, rpcError(-32_000, message))
        return jsonResponse(403, { error: { code: "REQUEST_REJECTED", message, reason: "host" } })
      }
    }
    const oauth = options.oauth
    if (oauth && (url.pathname === PROTECTED_RESOURCE_METADATA_PATH || url.pathname === protectedResourceMetadataPath())) {
      if (request.method !== "GET") return jsonResponse(405, { error: "method_not_allowed" }, { Allow: "GET" })
      return jsonResponse(200, protectedResourceMetadata(oauth, options.server?.publicUrl, url))
    }
    if (authServerMetadata && url.pathname === authServerMetadata.path) {
      const head = request.method === "HEAD"
      if (request.method !== "GET" && !head) return jsonResponse(405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" })
      const body = JSON.stringify(authServerMetadata.document)
      return new Response(head ? null : body, { status: 200, headers: { "Content-Type": "application/json" } })
    }
    if (meta) {
      const answered = await meta(request, url)
      if (answered) return answered
    }
    if (httpApi) {
      const answered = await httpApi(request, url, context)
      if (answered) return answered
    }
    if (routes && url.pathname !== MCP_PATH) {
      const routed = await routes(request, url)
      if (routed) return routed
    }
    if (url.pathname !== MCP_PATH) return jsonResponse(404, rpcError(-32_000, `Not found. The MCP endpoint is POST ${MCP_PATH}.`))
    const origin = request.headers.get("origin") ?? undefined
    if (origin !== undefined && origin !== "" && !(await originOk(origin))) {
      return jsonResponse(403, rpcError(-32_000, `Forbidden: origin ${origin} is not allowed.`))
    }
    if (request.method !== "POST") {
      return jsonResponse(405, rpcError(-32_000, "Method not allowed."), { Allow: "POST" })
    }

    const body = await readBody(request.body, maxBodyBytes)
    if (body === "too-large") return jsonResponse(413, rpcError(-32_000, "Request body too large."))
    const parsed = parseJson(body)
    const id = requestId(parsed)

    let principal: Principal = ANONYMOUS
    if (options.auth) {
      try {
        principal = await options.auth(
          {
            authorization: request.headers.get("authorization") ?? undefined,
            headers: new Headers(request.headers),
            surface: defaultSurface("http"),
            client: reportedClientOf(parsed),
            ...negotiationOf(parsed, request.headers),
          },
          authContext(url),
        )
        // actor · surface 형식 오류 = auth 예외와 같음 (500 + onerror)
        assertCallerFields(principal, "auth")
      } catch (error) {
        if (isMextError(error, "UNAUTHENTICATED")) {
          return unauthenticatedResponse(error, id, oauth ? resourceMetadataUrl(oauth, options.server?.publicUrl, url) : undefined)
        }
        report(error)
        return jsonResponse(500, rpcError(-32_603, "Internal server error", undefined, id))
      }
    }

    const sdkRequest = new Request(url, {
      method: "POST",
      headers: statelessHeaders(request.headers),
      body,
      signal: request.signal,
    })
    const parsedBody = parsed === NOT_JSON ? undefined : parsed
    // 2025-11-25 이하 (envelope 없음) = SDK stateless 레거시 경로. 진행률 기반 SSE 전환은 2026-07-28 요청만
    const legacy = await isLegacyRequest(sdkRequest, parsedBody, { maxRequestBodySize: maxBodyBytes })
    const listen = legacy ? undefined : narrowListenRequest(parsedBody, subscriptions, principal)
    if (listen !== undefined) {
      const { response, done } = trackBody(await listenHandler.fetch(sdkRequest, { authInfo: principalAuthInfo(principal), parsedBody: listen }))
      listenBodies.add(done)
      void done.then(() => listenBodies.delete(done))
      return response
    }
    // tools: "command" · 별도 도구 (§12.2) 의 숨긴 명령어 호출 = SDK 가 등록되지 않은 도구로 거부해 mext 콜백이 없다 → 본문을 넘기기 전에 기록
    // (§11.1 includeHidden). 응답은 그대로 SDK 가 만들고, 전달은 기다리지 않는다
    if (options.audit?.includeHidden === true) {
      const hidden = hiddenToolCall(options.registry, principal, parsedBody, options.tools === "command")
      const work =
        hidden &&
        auditHidden(hidden, {
          audit: options.audit,
          principal,
          transport: "http",
          ...optional("client", reportedClientOf(parsedBody)),
          ...optional("traceContext", metaOf(parsedBody)),
        })
      if (work) context?.waitUntil?.(work)
    }
    // task 가 될 수 있는 tools/call = application/json (CreateTaskResult, §12.6)
    // 대상 판정 = 주체의 표면에서 보이는 명령어 (숨긴 task 명령어는 없는 명령어와 같은 응답 형식, §4 expose)
    const sse =
      !legacy && hasProgressToken(parsedBody) && !(tasks && requestsTask(exposedRegistry(options.registry, surfaceOf(principal, "http")), parsedBody))
    const handler: McpHttpHandler = sse ? sseHandler : jsonHandler
    return handler.fetch(sdkRequest, {
      authInfo: principalAuthInfo(principal, context?.waitUntil, effectivePublicUrl(publicUrl, url)),
      ...(parsedBody !== undefined ? { parsedBody } : {}),
    })
  }

  return {
    async fetch(request, context) {
      try {
        return await handle(request, context)
      } catch (error) {
        report(error)
        return jsonResponse(500, rpcError(-32_603, "Internal server error"))
      }
    },
    closeSubscriptions,
    async close() {
      unbridge()
      await closeSubscriptions()
      await Promise.all([listenHandler.close(), jsonHandler.close(), sseHandler.close(), factory.close()])
    },
  }

  async function closeSubscriptions(): Promise<void> {
    // SDK handler.close = 열린 listen 스트림마다 완료 result 후 닫음. 이후 listen 은 새 handler 가 받는다
    const closing = listenHandler
    listenHandler = createListenHandler()
    await closing.close()
    const pending = [...listenBodies]
    if (pending.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([Promise.all(pending), new Promise<void>((resolve) => (timer = setTimeout(resolve, LISTEN_DRAIN_MS)))])
    clearTimeout(timer)
  }
}

/** 서버 종료 시 listen 스트림의 완료 result 를 클라이언트가 읽기까지 기다리는 상한 (ms) */
const LISTEN_DRAIN_MS = 1_000

/** createMcpFetchHandler 의 node:http 어댑터. 응답 · SSE 를 스트리밍, 클라이언트 연결 종료 = request.signal abort */
export function createMcpHttpHandler(options: McpHttpOptions): McpHttpListener {
  const core = createMcpFetchHandler(options)
  const report = reporter(options.onerror)
  const inflight = new Set<AbortController>()

  const listener = ((req: IncomingMessage, res: ServerResponse) => {
    const controller = new AbortController()
    inflight.add(controller)
    res.on("close", () => {
      if (!res.writableFinished) controller.abort(new AbortReason("disconnected"))
      inflight.delete(controller)
    })
    const hasBody = req.method !== "GET" && req.method !== "HEAD"
    const body = hasBody ? nodeBody(req) : undefined
    // 응답이 끝났는데 읽지 않은 본문 (413 · 403 · 401 · 404 · 본문을 읽지 않는 핸들러) = 버리며 읽어 keep-alive 연결을 살린다
    if (body) res.once("finish", () => body.discard(res))
    const request = new Request(requestUrl(req), {
      method: req.method ?? "GET",
      headers: nodeHeaders(req),
      ...(body ? { body: body.stream, duplex: "half" as const } : {}),
      signal: controller.signal,
    })
    core
      .fetch(request)
      .then((response) => {
        // 남은 본문이 버림 상한보다 크다고 선언됨 = 읽지 않고 응답 후 연결 종료
        if (body && !req.complete && Number(req.headers["content-length"] ?? 0) > DISCARD_BODY_BYTES) res.setHeader("Connection", "close")
        return sendResponse(res, response)
      })
      .catch((error: unknown) => {
        report(error)
        if (!res.headersSent && !res.destroyed) sendJson(res, 500, rpcError(-32_603, "Internal server error"))
        else res.destroy()
      })
  }) as McpHttpListener
  listener.closeSubscriptions = () => core.closeSubscriptions()
  listener.close = async () => {
    await core.closeSubscriptions()
    // 완료 result 를 쓴 응답의 end (sendResponse) 가 연결 정리 전에 실행되도록
    await new Promise<void>((resolve) => setImmediate(resolve))
    for (const c of inflight) c.abort(new AbortReason("shutdown"))
    inflight.clear()
    await core.close()
  }
  return listener
}

/** 응답에 영향 없는 오류 보고 (보고 자체의 예외는 삼킨다) */
function reporter(onerror: ((error: Error) => void) | undefined): (error: unknown) => void {
  return (error) => {
    try {
      onerror?.(error instanceof Error ? error : new Error(String(error)))
    } catch {
      // 보고는 응답을 바꾸지 않는다
    }
  }
}

/**
 * routes/ 의 export origin · auth 판정 (§12.4). /mcp 와 같은 allowedOrigins · auth · WWW-Authenticate.
 * 본문 = { error: { code, message, ...details } } (specs/http.md §3.3 오류 본문 모양)
 */
function routeGuard(
  options: McpHttpOptions,
  originOk: (origin: string) => Promise<boolean>,
  report: (error: unknown) => void,
  authContext: (url: URL) => McpAuthContext,
): RouteGuard {
  const warned = new Set<string>()
  const challenge = (error: MextError<"UNAUTHENTICATED">, request: Request): Response => {
    const metadata = options.oauth ? resourceMetadataUrl(options.oauth, options.server?.publicUrl, new URL(request.url)) : undefined
    return jsonResponse(401, { error: error.toJSON() }, { "WWW-Authenticate": bearerChallenge(error, metadata) })
  }
  return {
    async origin(request) {
      const origin = request.headers.get("origin") ?? undefined
      if (origin === undefined || origin === "" || (await originOk(origin))) return undefined
      return jsonResponse(403, { error: { code: "REQUEST_REJECTED", message: `Forbidden: origin ${origin} is not allowed.`, reason: "origin" } })
    },
    async authenticate(request, mode, route) {
      if (!options.auth) {
        if (mode === "optional") return ANONYMOUS
        if (!warned.has(route.path)) {
          warned.add(route.path)
          report(new Error(`route ${route.path}: auth = true (export auth or routes.auth) but mext.config.ts has no auth. Every request is 401`))
        }
        return challenge(unauthenticated("missing_token"), request)
      }
      let principal: Principal
      try {
        principal = await options.auth(
          {
            authorization: request.headers.get("authorization") ?? undefined,
            headers: new Headers(request.headers),
            surface: defaultSurface("http"),
            client: undefined,
            route,
          },
          authContext(new URL(request.url)),
        )
        assertCallerFields(principal, "auth")
      } catch (error) {
        if (isMextError(error, "UNAUTHENTICATED")) return challenge(error, request)
        report(error)
        return new Response("Internal Server Error\n", { status: 500, headers: { "Content-Type": "text/plain; charset=utf-8" } })
      }
      if (mode === true && principal.kind === "anonymous") return challenge(unauthenticated("missing_token"), request)
      return principal
    },
  }
}

/** HTTP API (specs/http.md) 처리기. /mcp 와 같은 Origin 판정 · WWW-Authenticate · 본문 상한 · state · 감사 */
function httpApiHandler(
  options: McpHttpOptions,
  app: () => Promise<MextApp>,
  resourceUpdated: (uri: string) => Promise<void>,
  report: (error: unknown) => void,
  maxBodyBytes: number,
  originOk: (origin: string) => Promise<boolean>,
  authContext: (url: URL) => McpAuthContext,
): HttpApiHandler {
  const { api, table } = assertHttpPaths(options.registry, options.api, options.routes ?? [], options.apiVersionFiles ?? [])
  const title = options.apiTitle ?? options.name ?? "mext"
  const context = { title, auth: api!.auth !== undefined || options.auth !== undefined, ...(options.oauth ? { oauth: options.oauth } : {}) }
  return createHttpApi({
    registry: options.registry,
    api: api!,
    table: table!,
    documents: options.apiDocuments ?? openApiDocuments(options.registry, api!, table!, context),
    ...(api!.docs !== false ? { docs: docsPage(api!, title) } : {}),
    app,
    authContext,
    ...(options.server?.publicUrl !== undefined ? { publicUrl: options.server.publicUrl } : {}),
    resourceUpdated,
    report,
    maxBodyBytes,
    originAllowed: originOk,
    challenge: (error, url) => bearerChallenge(error, options.oauth ? resourceMetadataUrl(options.oauth, options.server?.publicUrl, url) : undefined),
    ...(options.auth ? { auth: options.auth } : {}),
    ...(options.instrumentation ? { instrumentation: options.instrumentation } : {}),
    ...(options.audit ? { audit: options.audit } : {}),
    ...(options.events ? { events: options.events } : {}),
    ...(options.approval ? { approval: options.approval } : {}),
    ...(options.state ? { state: options.state } : {}),
    ...(options.requestStateKey !== undefined ? { requestStateKey: options.requestStateKey } : {}),
    // ctx.settings = MCP 도구 호출과 같은 저장값 (specs/extensions.md §3.3). state 없음은 서버 factory 가 먼저 거부한다
    ...(options.extensions?.settings && options.state
      ? { settings: settingsReader(createSettingsRuntime(options.extensions.settings, options.state)) }
      : {}),
  })
}

function settingsReader(runtime: SettingsRuntime): (principal: Principal) => Promise<SettingsValues> {
  return (principal) => runtime.read(principal)
}

/** 루트 메타 · /health (specs/http.md §9). auth = api.auth > 최상위 auth. routes/index.ts · routes/health.ts 가 있으면 그 경로는 사용자 route */
function metaHandler(
  options: McpHttpOptions,
  meta: MetaOptions,
  report: (error: unknown) => void,
  authContext: (url: URL) => McpAuthContext,
): (request: Request, url: URL) => Promise<Response | undefined> {
  const api = resolveApi(options.api)
  const auth = api?.auth ?? options.auth
  return createMetaHandler({
    meta,
    registry: options.registry,
    ...(options.manifestHash !== undefined ? { manifestHash: options.manifestHash } : {}),
    ...(api ? { api } : {}),
    ...(auth ? { auth } : {}),
    authContext,
    challenge: (error, url) => bearerChallenge(error, options.oauth ? resourceMetadataUrl(options.oauth, options.server?.publicUrl, url) : undefined),
    report,
    routePaths: new Set((options.routes ?? []).map((r) => r.path)),
  })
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


/** server.allowedOrigins → 요청 Origin 판정. 목록 · 미지정 = originAllowed, 함수 = allowedByFunction */
function originJudge(allowed: AllowedOrigins | undefined, report: (error: unknown) => void): (origin: string) => Promise<boolean> {
  if (typeof allowed === "function") return (origin) => allowedByFunction(allowed, origin, report)
  return async (origin) => originAllowed(origin, allowed)
}

/**
 * Origin 허용 여부 (목록). allowed 미지정 = loopback 만, 지정 = 목록의 origin 과 정확히 일치 ("*" = 전체, "loopback" = loopback).
 * http · https 외 scheme (chrome-extension://<id>) = URL.origin 이 "null" 이라 목록과 문자열 비교
 */
export function originAllowed(origin: string, allowed: readonly string[] | undefined): boolean {
  if (allowed?.includes("*")) return true
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return allowed?.includes(origin) ?? false
  if (LOOPBACK_HOSTNAMES.has(url.hostname) && (allowed === undefined || allowed.includes(LOOPBACK_ENTRY))) return true
  if (allowed === undefined) return false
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

function statelessHeaders(source: Headers): Headers {
  const headers = new Headers(source)
  for (const name of DROPPED_HEADERS) headers.delete(name)
  return headers
}

/** 응답 후 버리며 읽는 남은 요청 본문의 상한 (바이트). 넘으면 연결 종료 */
const DISCARD_BODY_BYTES = 64 * 1024 * 1024

/**
 * IncomingMessage → 요청 본문 스트림 (backpressure = pause · resume).
 * Readable.toWeb 대신 직접: Node 22 의 toWeb 스트림은 cancel (413 · 403 조기 거부) 뒤 남은 본문이 도착하면
 * 닫힌 controller 에 enqueue 해 프로세스가 죽는다 (ERR_INVALID_STATE). cancel = 남은 본문 버림.
 * discard = 응답 후 남은 본문을 버리며 읽는다 (pause 된 채 두면 클라이언트의 본문 쓰기가 멈추고 같은 연결의 다음 요청이
 * 처리되지 않는다). DISCARD_BODY_BYTES 를 넘으면 연결 종료
 */
function nodeBody(req: IncomingMessage): { stream: ReadableStream<Uint8Array>; discard(res: ServerResponse): void } {
  let done = false
  const discard = (res: ServerResponse): void => {
    done = true
    if (req.complete || req.destroyed) return
    let size = 0
    req.on("data", (chunk: Buffer) => {
      size += chunk.byteLength
      if (size > DISCARD_BODY_BYTES) req.socket.destroy()
    })
    // Connection: close 응답 = Node 가 응답 후 연결을 닫는다. 남은 본문을 읽을 필요 없음
    if (res.getHeader("connection") !== "close") req.resume()
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      req.on("data", (chunk: Buffer) => {
        if (done) return
        controller.enqueue(new Uint8Array(chunk))
        if ((controller.desiredSize ?? 0) <= 0) req.pause()
      })
      req.once("end", () => {
        if (done) return
        done = true
        controller.close()
      })
      req.once("error", (error) => {
        if (done) return
        done = true
        controller.error(error)
      })
      req.pause()
    },
    pull() {
      req.resume()
    },
    cancel() {
      done = true
      req.resume()
    },
  })
  return { stream, discard }
}

function nodeHeaders(req: IncomingMessage): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || name.startsWith(":")) continue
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

/** 본문을 limit 바이트까지. 넘으면 스트림 취소 후 "too-large" */
async function readBody(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array<ArrayBuffer> | "too-large"> {
  if (body === null) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = body.getReader()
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

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } })
}

function unauthenticatedResponse(
  error: MextError<"UNAUTHENTICATED">,
  id: string | number | null,
  resourceMetadata: string | undefined,
): Response {
  return jsonResponse(401, rpcError(-32_001, error.message, error.toJSON(), id), { "WWW-Authenticate": bearerChallenge(error, resourceMetadata) })
}

/** 401 의 WWW-Authenticate (/mcp · routes 공통) */
function bearerChallenge(error: MextError<"UNAUTHENTICATED">, resourceMetadata: string | undefined): string {
  const params: string[] = []
  if (error.details.reason === "invalid_token") params.push('error="invalid_token"')
  if (resourceMetadata !== undefined) params.push(`resource_metadata="${resourceMetadata}"`)
  return params.length > 0 ? `Bearer ${params.join(", ")}` : "Bearer"
}

/* OAuth 보호 자원 메타데이터 (RFC 9728) */

/** MCP 엔드포인트 경로를 삽입한 well-known 경로 (/.well-known/oauth-protected-resource/mcp) */
function protectedResourceMetadataPath(): string {
  return `${PROTECTED_RESOURCE_METADATA_PATH}${MCP_PATH}`
}

/** origin 파싱. 실패 = undefined (경고 비교만 건너뛴다. oauth.resource 의 형식 오류는 요청 시점에 기존대로 처리) */
function originOf(value: string): string | undefined {
  try {
    return new URL(value).origin
  } catch {
    return undefined
  }
}

/** 경고 비교 대상 = 설정값만 (oauth.resource ?? server.publicUrl). 둘 다 없음 · oauth.resource 파싱 실패 = 비교 없음 */
function configuredResource(oauth: OAuthResourceOptions, publicUrl: string | undefined): { source: string; origin: string } | undefined {
  if (oauth.resource !== undefined) {
    const origin = originOf(oauth.resource)
    return origin === undefined ? undefined : { source: "oauth.resource", origin }
  }
  if (publicUrl !== undefined) return { source: "server.publicUrl", origin: new URL(publicUrl).origin }
  return undefined
}

/** oauth.resource origin 이 server.publicUrl origin 과 다르면 경고 1회 (오류 아님). oauth.resource 파싱 실패 = 건너뜀 */
function warnResourceOrigin(oauth: OAuthResourceOptions | undefined, publicUrl: string | undefined, report: (error: unknown) => void): void {
  if (!oauth || oauth.resource === undefined || publicUrl === undefined) return
  const resourceOrigin = originOf(oauth.resource)
  if (resourceOrigin === undefined) return
  const publicOrigin = new URL(publicUrl).origin
  if (resourceOrigin !== publicOrigin) {
    report(
      new Error(
        `oauth.resource origin ${resourceOrigin} differs from server.publicUrl origin ${publicOrigin}. oauth.resource wins for the OAuth resource, so clients use ${resourceOrigin}. Make them the same origin, or drop one`,
      ),
    )
  }
}

/** oauth.authorizationServerMetadata 의 응답 경로 · 본문 (없음 = undefined). 비교 대상 (oauth.resource ?? server.publicUrl) origin 이 issuer origin 과 다르면 경고 1회 */
function authorizationServerMetadataRoute(
  oauth: OAuthResourceOptions | undefined,
  publicUrl: string | undefined,
  report: (error: unknown) => void,
): { path: string; document: OAuthAuthorizationServerMetadata } | undefined {
  const document = oauth?.authorizationServerMetadata
  if (!oauth || !document) return undefined
  const path = authorizationServerMetadataPath(document.issuer)
  const target = configuredResource(oauth, publicUrl)
  if (target !== undefined) {
    const issuerOrigin = new URL(document.issuer).origin
    if (issuerOrigin !== target.origin) {
      report(
        new Error(
          `oauth.authorizationServerMetadata.issuer origin ${issuerOrigin} differs from ${target.source} origin ${target.origin}. Clients look up the metadata at the issuer origin (${issuerOrigin}${path}), so make that origin reach this server (reverse proxy) or serve it there`,
        ),
      )
    }
  }
  return { path, document }
}

/** 요청별 실효 resource (oauth.resource > server.publicUrl + /mcp > 요청 URL origin + /mcp). public-url.ts 의 결정 함수 */
function resourceOf(oauth: OAuthResourceOptions, publicUrl: string | undefined, url: URL): string {
  return effectiveResource(oauth.resource, publicUrl, url)
}

function resourceMetadataUrl(oauth: OAuthResourceOptions, publicUrl: string | undefined, url: URL): string {
  const resource = new URL(resourceOf(oauth, publicUrl, url))
  const path = resource.pathname.replace(/\/$/, "")
  return `${resource.origin}${PROTECTED_RESOURCE_METADATA_PATH}${path}`
}

function protectedResourceMetadata(oauth: OAuthResourceOptions, publicUrl: string | undefined, url: URL): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    resource: resourceOf(oauth, publicUrl, url),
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

function parseJson(body: Uint8Array): unknown {
  if (body.length === 0) return NOT_JSON
  try {
    return JSON.parse(new TextDecoder().decode(body))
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

/** 요청 본문 params._meta 의 clientInfo (2026-07-28 envelope). 자가 신고 값. 없음 · 형식 오류 = undefined */
function reportedClientOf(body: unknown): ReportedClient | undefined {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined
  const meta = (body as { params?: { _meta?: unknown } }).params?._meta
  if (meta === null || typeof meta !== "object") return undefined
  return reportedClient((meta as Record<string, unknown>)[CLIENT_INFO_META_KEY])
}

/**
 * 요청의 협상 정보 (자가 신고 값). 2026-07-28 = params._meta, 2025 = initialize params (protocolVersion · capabilities),
 * 그 밖의 2025 요청 = MCP-Protocol-Version 헤더 (capabilities 없음). 없음 · 형식 오류 = 필드 없음
 */
function negotiationOf(body: unknown, headers: Headers): { protocolVersion?: string; clientCapabilities?: Record<string, unknown> } {
  const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v)
  const message = isObject(body) ? body : undefined
  const params = isObject(message?.params) ? message.params : undefined
  const meta = isObject(params?._meta) ? params._meta : undefined
  const initialize = message?.method === "initialize"
  const fromMeta = meta?.[PROTOCOL_VERSION_META_KEY]
  const header = headers.get("mcp-protocol-version")
  const version = typeof fromMeta === "string" ? fromMeta : initialize && typeof params?.protocolVersion === "string" ? params.protocolVersion : (header ?? undefined)
  const fromCaps = meta?.[CLIENT_CAPABILITIES_META_KEY]
  const caps = isObject(fromCaps) ? fromCaps : initialize && isObject(params?.capabilities) ? params.capabilities : undefined
  return { ...(version ? { protocolVersion: version } : {}), ...(caps ? { clientCapabilities: caps } : {}) }
}

/** tools/call 의 params._meta (traceparent 등) */
function metaOf(body: unknown): Record<string, unknown> | undefined {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined
  const meta = (body as { params?: { _meta?: unknown } }).params?._meta
  return meta !== null && typeof meta === "object" && !Array.isArray(meta) ? (meta as Record<string, unknown>) : undefined
}

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V }
}

/**
 * tools: "command" 의 tools/call 이 가리키는 명령어가 주체의 표면에서 숨긴 명령어면 그 항목. 도구 이름 = 정식 ID 만 (별칭은 도구가 아니다).
 * 보이는 명령어 · 없는 이름 = undefined
 */
function hiddenToolCall(registry: Registry, principal: Principal, body: unknown, everyCommand: boolean): RegisteredCommand | undefined {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined
  const { method, params } = body as { method?: unknown; params?: { name?: unknown } | null }
  if (method !== "tools/call" || typeof params?.name !== "string") return undefined
  const entry = registry.commands.get(params.name)
  // execute · split = 별도 도구 명령어만 도구 이름이 명령어 ID (그 외 이름 = dispatcher · 더한 도구, 숨김 기록은 invoke 가 한다)
  if (!entry || (!everyCommand && entry.command.tool !== "standalone")) return undefined
  return exposedRegistry(registry, surfaceOf(principal, "http")).commands.has(entry.id) ? undefined : entry
}

function hasProgressToken(body: unknown): boolean {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return false
  const meta = (body as { params?: { _meta?: { progressToken?: unknown } } }).params?._meta
  return meta !== null && typeof meta === "object" && meta.progressToken !== undefined
}

function formatHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
}

/** route ctx.approvals (URL 승인, §4). approval.url + state 가 있을 때만 */
function optionalApprovals(approvals: Approvals | undefined): { approvals?: Approvals } {
  return approvals ? { approvals } : {}
}
