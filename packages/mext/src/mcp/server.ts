import { randomUUID } from "node:crypto"
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  type AuthInfo,
  type CallToolResult,
  type InputRequiredResult,
  type McpRequestContext,
  type McpServerFactory,
  type ServerContext,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server"
import { isApprovalMark, type ApprovalConfig } from "../approval.ts"
import type { AuditConfig } from "../audit.ts"
import type { EventsConfig } from "../events.ts"
import { reportedClient, surfaceOf, type ReportedClient } from "../caller.ts"
import { exposedRegistry, hasExposure } from "../expose.ts"
import type { MextApp, ProgressUpdate } from "../command.ts"
import type { McpCapabilities, McpServerExtensions } from "../config.ts"
import type { Instrumentation, Transport } from "../instrumentation.ts"
import { ANONYMOUS, type Principal } from "../principal.ts"
import type { JsonSchema, Registry } from "../registry.ts"
import { VERSION } from "../version-constant.ts"
import { registryManifestHash } from "../manifest.ts"
import { withoutUnmetFeatureMeta } from "../features.ts"
import { supportsUi, UI_EXTENSION, UI_READ_TTL_MS, uiResourceEntries, type UiResourceEntry } from "../ui.ts"
import { APPROVAL_META_KEY, MANIFEST_HASH_META_KEY, TOOLS_META_KEY } from "./constants.ts"
import { callDispatcher, dispatcherTools, errorResult, type DispatcherTool, type ToolExposure } from "./dispatch.ts"
import { createRequestStateSigner, type InputRound, type RequestStateSigner } from "./mrtr.ts"
import { installCompletionHandler, installPromptHandlers } from "./prompts.ts"
import { installResourceHandlers, RESOURCE_READ_CACHE } from "./resources.ts"
import { installSubscriptions, resourceUpdatedFn } from "./subscriptions.ts"
import type { MextState } from "../state.ts"
import { assertReadArguments, createSettingsRuntime, settingsReadResult, settingsToolProblems, settingsTools, type SettingsRuntime } from "../settings.ts"
import type { Icon } from "../icons.ts"
import { commandSignal } from "./abort.ts"
import { createMcpEvents, type McpEvents, type McpEventsRuntime } from "./events.ts"
import { createTaskRuntime, declaresTasks, hasTaskCommands, installTaskHandlers, type TaskRuntime, type TaskTiming } from "./tasks.ts"

type ServerCapabilities = NonNullable<NonNullable<ConstructorParameters<typeof McpServer>[1]>["capabilities"]>

/** tools/list · server/discover 캐시 힌트. 도구 정의는 principal 과 무관하게 고정 → public (expose 가 없을 때) */
export const TOOLS_LIST_CACHE = { ttlMs: 300_000, cacheScope: "public" } as const

/** expose 를 쓰는 Registry 의 tools/list · server/discover 캐시 힌트. 목록 · manifestHash 가 호출자의 표면별 → private (§4) */
export const EXPOSED_TOOLS_LIST_CACHE = { ttlMs: TOOLS_LIST_CACHE.ttlMs, cacheScope: "private" } as const

/** resources/list · templates/list 캐시 힌트. ttlMs = tools/list, 결과가 scopes 로 주체별 필터 → private */
export const RESOURCE_LIST_CACHE = { ttlMs: TOOLS_LIST_CACHE.ttlMs, cacheScope: "private" } as const

/**
 * progressToken 있는 요청의 주기 progress 간격 (ms). 마지막 알림 후 이 시간 동안 알림이 없으면 보낸다.
 * TS SDK 클라이언트 기본 타임아웃 60초 · 프록시 유휴 타임아웃 (보통 60초) 보다 충분히 짧게
 */
export const PROGRESS_INTERVAL_MS = 15_000


export interface McpCoreOptions {
  registry: Registry
  /** ctx.app 생성. 처음 필요할 때 한 번 호출 (실패하면 다음 요청에서 재시도) */
  app?: () => MextApp | Promise<MextApp>
  /** 기본 execute. command = 명령어별 도구 (§12.2) */
  tools?: ToolExposure
  /** serverInfo.name. 기본 "mext" */
  name?: string
  /** initialize · server/discover 결과 instructions */
  instructions?: string
  /** 서버 capabilities 에 병합 (experimental). tools capability 는 mext 가 고정 */
  capabilities?: McpCapabilities
  /** mcp.extensions 의 서버 출력 (specs/extensions.md §2.4): capability · settings 도구 */
  extensions?: McpServerExtensions
  /** serverInfo.version. 기본 mext 버전 */
  version?: string
  /** serverInfo.icons (mext.config.ts mcp.icons, 인라인 값). 2025 = initialize serverInfo, 2026-07-28 = 결과 _meta serverInfo */
  icons?: readonly Icon[]
  /**
   * 요청 주체. 기본 = HTTP transport 가 authInfo 로 넘긴 principal, 없으면 ANONYMOUS.
   * stdio = localPrincipal()
   */
  principal?: Principal | ((ctx: McpRequestContext) => Principal)
  /**
   * MRTR requestState 서명 키 (HMAC-SHA256, 32바이트 이상). requestState 는 2번째 이후 ctx.ask 에서만 쓴다.
   * 기본 = 프로세스별 임의 키. 여러 인스턴스 · 재시작을 넘는 재시도에는 공유 키를 지정한다
   */
  requestStateKey?: string | Uint8Array
  /** 주기 progress 간격 (ms). 기본 PROGRESS_INTERVAL_MS, 0 = 끔 */
  progressInterval?: number
  /** loadInstrumentation 결과 (onCommandError · span) */
  instrumentation?: Instrumentation
  /** onCommandError · span 의 transport. HTTP · stdio 어댑터가 지정 */
  transport?: Transport
  /** 감사 (config.audit, §11.1) */
  audit?: AuditConfig
  /** 이벤트 (config.events, §11.2) */
  events?: EventsConfig
  /** 승인의 표면별 확인 방식 (config.approval, §4 승인) */
  approval?: ApprovalConfig
  /**
   * ctx.publicUrl 의 기본값 (정규화된 server.publicUrl origin). 요청 없음 (stdio) = 이 값 또는 undefined.
   * HTTP 요청은 transport 가 authInfo 로 넘긴 요청별 실효 값이 우선
   */
  publicUrl?: string
  /**
   * _meta["dev.mext/manifestHash"] 값. 기본 = registry 명령어로 계산 (mext dev = 스캔 결과).
   * mext start = manifest.json 의 manifestHash (같은 함수로 계산한 값)
   */
  manifestHash?: string
  /** 주입 state (§12.1). 자원 구독 (resources.subscribe · ctx.resourceUpdated, §12.5). 없음 = stateless */
  state?: MextState
  /** 응답에 영향 없는 오류 보고 (state.bus 구독 실패) */
  onerror?: (error: Error) => void
  /** task 시간 간격 (테스트). 기본 TASK_TIMING */
  taskTiming?: Partial<TaskTiming>
  /**
   * task 실행 유지 수단. process (기본) = 이 프로세스가 응답 후 계속 실행 (node 서버 · stdio),
   * waitUntil = 요청이 waitUntil 을 넘긴 경우만 task (handler.js, §10). 없으면 확장 미선언 · 동기 실행
   */
  taskExecution?: "process" | "waitUntil"
  /** MCP Events 시험 주입 (공개 아님): callback fetch · 이름 해석 · 시계. 노출 여부 = events.mcp (§11.3) */
  eventsRuntime?: McpEventsRuntime
}

/** createMcpServerFactory 결과. close = 실행 중 task 취소 · cancelled 기록 (상한 5초, §12.6) */
export type MextServerFactory = McpServerFactory & { close(): Promise<void> }

/**
 * Registry → MCP 서버 factory (SDK McpServerFactory). 요청 (HTTP) · 연결 (stdio) 마다 새 McpServer.
 * HTTP 의 createMcpHandler 와 stdio 의 serveStdio 가 같은 factory 를 쓴다.
 */
export function createMcpServerFactory(options: McpCoreOptions): MextServerFactory {
  // MCP Events (§11.3): events.mcp 가 있을 때만 events/* 등록 · 광고. 이벤트 수집 = invoke 의 저장 경로 (같은 store)
  const mcpEvents = options.events?.mcp
    ? createMcpEvents(options.events, options.registry, {
        ...(options.state ? { state: options.state } : {}),
        ...(options.eventsRuntime ? { runtime: options.eventsRuntime } : {}),
        ...(options.instrumentation ? { instrumentation: options.instrumentation } : {}),
      })
    : undefined
  return createFactory(options, mcpEvents)
}

function createFactory(options: McpCoreOptions, mcpEvents: McpEvents | undefined): MextServerFactory {
  const exposure = options.tools ?? "execute"
  const transport = options.transport ?? "local"
  /**
   * expose (§4): 요청 주체의 표면에서 보이는 Registry 와 그 도구 · manifestHash (보기별 1회 계산).
   * 숨긴 명령어가 없으면 보기 = options.registry (expose 없는 프로젝트 = 항상 같은 목록 · 같은 해시)
   */
  const perView = new WeakMap<
    Registry,
    { tools: DispatcherTool[]; meta: Record<string, unknown>; tasks: boolean; ui: ReadonlyMap<string, UiResourceEntry> | undefined }
  >()
  // UI 자원 (specs/apps.md §4): 화면 있는 ui 명령어가 하나라도 있으면 모든 호출자에게 resources 핸들러 (숨긴 화면 read = 없는 자원)
  const views = options.registry.views && uiResourceEntries(options.registry, options.name).length > 0 ? options.registry.views : undefined
  const viewOf = (principal: Principal) => {
    const registry = exposedRegistry(options.registry, surfaceOf(principal, transport))
    let cached = perView.get(registry)
    if (!cached) {
      const hash = registry === options.registry && options.manifestHash !== undefined ? options.manifestHash : registryManifestHash(registry)
      cached = {
        tools: dispatcherTools(registry, exposure, { serverName: options.name }),
        meta: { [MANIFEST_HASH_META_KEY]: hash },
        tasks: hasTaskCommands(registry),
        ui: views ? new Map(uiResourceEntries(registry, options.name).map((e) => [e.uri, e])) : undefined,
      }
      perView.set(registry, cached)
    }
    return { registry, ...cached }
  }
  // 목록이 호출자별이면 공유 캐시 금지
  const toolsListCache = hasExposure(options.registry) ? EXPOSED_TOOLS_LIST_CACHE : TOOLS_LIST_CACHE
  // UI 자원 read = 빌드 결과 하나뿐 (specs/apps.md §4). 범위 = tools/list 와 같은 판정, mext dev = ttlMs 0
  const uiReadCache = { ttlMs: views?.ttlMs ?? UI_READ_TTL_MS, cacheScope: toolsListCache.cacheScope }
  const getApp = memoizeApp(options.app)
  const serverInfo = { name: options.name ?? "mext", version: options.version ?? VERSION, ...(options.icons !== undefined && options.icons.length > 0 ? { icons: options.icons.map((i) => ({ ...i })) } : {}) }
  const signer = createRequestStateSigner(options.requestStateKey === undefined ? {} : { key: options.requestStateKey })
  // scope server 기능 capability = extensions + experimental (OpenAI 원문: 2025 initialize = experimental, server/discover = extensions)
  const extensionCapabilities = options.extensions?.capabilities ?? {}
  const experimental = { ...options.capabilities?.experimental, ...extensionCapabilities }
  const resourceUpdated = resourceUpdatedFn(options.state)
  const capabilities = {
    ...(Object.keys(experimental).length > 0 ? { experimental } : {}),
    ...(Object.keys(extensionCapabilities).length > 0 ? { extensions: { ...extensionCapabilities } } : {}),
    tools: { listChanged: false },
  } as ServerCapabilities
  const settings = settingsRuntimeOf(options, exposure)
  const tasks =
    options.state?.store && hasTaskCommands(options.registry)
      ? createTaskRuntime({ state: options.state, ...(options.taskTiming ? { timing: options.taskTiming } : {}) })
      : undefined
  const factory = (requestContext: McpRequestContext): McpServer => {
    const principal = resolvePrincipal(options.principal, requestContext)
    const view = viewOf(principal)
    const { tools, meta } = view
    const discoverMeta = { ...meta, [TOOLS_META_KEY]: exposure }
    // 이 주체에게 보이는 task 명령어가 있을 때만 (숨긴 task 명령어는 선언 · 응답 형식에 드러나지 않는다)
    const viewTasks = view.tasks ? tasks : undefined
    const waitUntil = waitUntilFromAuthInfo(requestContext.authInfo)
    const publicUrl = publicUrlFromAuthInfo(requestContext.authInfo) ?? options.publicUrl
    // 숨긴 명령어 호출 시도의 감사 전달 (§11.1): 응답은 기다리지 않는다. handler.js = waitUntil 로 실행 유지
    const background = (work: Promise<void>): void => waitUntil?.(work)
    // 생성 가능 = runtime + (process 실행 또는 요청의 waitUntil)
    const taskCreation = viewTasks && (options.taskExecution !== "waitUntil" || waitUntil) ? { runtime: viewTasks, waitUntil, meta } : undefined
    const server = new McpServer(serverInfo, {
      capabilities,
      ...(options.instructions !== undefined && options.instructions !== "" ? { instructions: options.instructions } : {}),
      cacheHints: {
        "tools/list": toolsListCache,
        "server/discover": toolsListCache,
        "resources/list": RESOURCE_LIST_CACHE,
        "resources/templates/list": RESOURCE_LIST_CACHE,
        "resources/read": RESOURCE_READ_CACHE,
        "prompts/list": TOOLS_LIST_CACHE,
      },
    })
    withDiscoverMeta(server, discoverMeta)
    if (tasks) {
      rethrowStoreErrors(server)
      skipTaskOutputValidation(server)
    }
    const handlerOptions = {
      principal,
      app: getApp,
      ...(options.instrumentation ? { instrumentation: options.instrumentation, traceContext: traceCarrier } : {}),
      ...(options.transport ? { transport: options.transport } : {}),
    }
    installResourceHandlers(server, {
      ...handlerOptions,
      ...(options.registry.resources ? { resources: options.registry.resources } : {}),
      // 캐시 필드 = 2026-07-28 만 (2025 응답은 바꾸지 않는다)
      ...(views && view.ui ? { ui: { entries: view.ui, views, ...(requestContext.era === "modern" ? { cache: uiReadCache } : {}) } } : {}),
    })
    if (options.registry.prompts) installPromptHandlers(server, { ...handlerOptions, prompts: options.registry.prompts })
    installCompletionHandler(server, {
      ...handlerOptions,
      ...(options.registry.prompts ? { prompts: options.registry.prompts } : {}),
      ...(options.registry.resources ? { resources: options.registry.resources } : {}),
    })
    installSubscriptions(server, {
      state: options.state,
      resources: options.registry.resources,
      era: requestContext.era,
      // HTTP = 진입점이 SDK bus 로 전달 (createMcpFetchHandler), stdio = 연결 인스턴스가 전달
      deliver: options.transport === "stdio",
      ...(options.onerror ? { onerror: options.onerror } : {}),
    })
    // 선언 = 2026-07-28 (server/discover) 만. 2025 initialize 는 task 를 만들 수 없으니 광고하지 않는다 (§12.6 선언)
    if (viewTasks) installTaskHandlers(server, viewTasks, principal, taskCreation !== undefined && requestContext.era === "modern")
    mcpEvents?.install(server, principal)
    // MCP Apps (specs/apps.md §7): 이 호출자에게 보이는 ui 명령어가 있을 때만 확장 선언 · 미지원 클라이언트의 목록 처리
    const appsTools = tools.some((t) => t._meta?.ui !== undefined)
    if (appsTools) server.server.registerCapabilities({ extensions: { [UI_EXTENSION]: {} } })
    for (const tool of tools) {
      server.registerTool(
        tool.name,
        {
          title: tool.title ?? tool.annotations.title,
          description: tool.description,
          ...(tool.icons !== undefined ? { icons: tool.icons.map((i) => ({ ...i })) } : {}),
          inputSchema: passthroughSchema(tool.inputSchema),
          // 반환값 검증은 invoke (output safeParse, 실패 = EXECUTION_ERROR). SDK 검증은 통과시킨다
          ...(tool.outputSchema ? { outputSchema: passthroughSchema(tool.outputSchema) } : {}),
          annotations: tool.annotations,
          ...(tool._meta ? { _meta: tool._meta } : {}),
        },
        async (args, ctx) => {
          // 자가 신고 clientInfo: 2026-07-28 = 요청 _meta, 2025 stdio = initialize (HTTP 2025 = 요청별 인스턴스라 없음)
          const client = reportedClient(requestEnvelope(ctx)?.[CLIENT_INFO_META_KEY]) ?? reportedClient(server.server.getClientVersion())
          return withMeta(await runTool(options, tools, tool, args, ctx, principal, client, getApp, signer, resourceUpdated, taskCreation, background, settings, publicUrl), meta)
        },
      )
    }
    if (settings) installSettingsTools(server, settings, principal, meta)
    // 확장 기능 출력의 클라이언트 조건 (specs/extensions.md §4) 도 같은 목록 처리기
    if (appsTools || tools.some((t) => t.featureMeta?.some((e) => e.requires !== undefined))) filterToolList(server, tools, appsTools)
    return server
  }
  return Object.assign(factory, { close: async () => void (await Promise.all([tasks?.close(), mcpEvents?.close()])) })
}

/**
 * settings 선언 (specs/extensions.md §3.3) → 저장 · 도구 처리. 없음 = undefined.
 * 서버 생성 시 검사: state 없음 · 도구 이름 충돌 · layout tool = TypeError (시작 실패)
 */
function settingsRuntimeOf(options: McpCoreOptions, exposure: ToolExposure): SettingsRuntime | undefined {
  const declaration = options.extensions?.settings
  if (declaration === undefined) return undefined
  if (options.state?.store === undefined) throw new TypeError("com.openai/settings needs state (state: memoryState() for one process)")
  const tools = dispatcherTools(options.registry, exposure, { serverName: options.name }).map((t) => ({
    name: t.name,
    acceptsEmpty: !(Array.isArray(t.inputSchema.required) && t.inputSchema.required.length > 0),
  }))
  const problems = settingsToolProblems(declaration, tools)
  if (problems.length > 0) throw new TypeError(problems.join("\n"))
  return createSettingsRuntime(declaration, options.state)
}

/** settings read · update 도구 (명령어가 아니다: help · 감사 · expose 대상 아님). 결과 = structuredContent + 같은 값 JSON text */
function installSettingsTools(server: McpServer, settings: SettingsRuntime, principal: Principal, meta: Record<string, unknown>): void {
  const { read, update } = settingsTools(settings.declaration)
  const respond = async (work: () => Promise<Record<string, unknown>>): Promise<CallToolResult> => {
    try {
      const value = await work()
      const result: CallToolResult = { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value }
      return withMeta(result, meta)
    } catch (error) {
      return withMeta(errorResult(error) as CallToolResult, meta)
    }
  }
  const register = (tool: typeof read, handler: (args: unknown) => Promise<Record<string, unknown>>): void => {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: passthroughSchema(tool.inputSchema as JsonSchema),
        outputSchema: passthroughSchema(tool.outputSchema as JsonSchema),
        annotations: tool.annotations,
      },
      (args) => respond(() => handler(args)),
    )
  }
  register(read, async (args) => {
    assertReadArguments(settings.declaration, args)
    return settingsReadResult(settings.declaration, await settings.read(principal))
  })
  register(update, async (args) => ({ values: await settings.update(principal, args) }))
}

/** registry 의 manifestHash (manifest.ts). 이 모듈의 기존 export 경로 유지 */
export { registryManifestHash }

/** runTool 이 store 예외를 알리는 오류 message (프로세스별 임의 값, 핸들러 오류와 겹치지 않는다) */
let storeErrorSentinel: string | undefined
// 첫 사용에서 생성 (전역 범위 난수 = Cloudflare Workers 시작 오류)
const STORE_ERROR_SENTINEL = (): string => (storeErrorSentinel ??= `mext.state-store-error.${randomUUID()}`)

/**
 * McpServer 는 도구 핸들러 예외를 isError 결과로 바꾼다 (createToolError). store 예외만 JSON-RPC -32603 으로 내보내도록
 * 인스턴스의 createToolError 를 감싼다 (공개 API 에 도구 오류 → 프로토콜 오류 경로 없음)
 */
function rethrowStoreErrors(server: McpServer): void {
  const target = server as unknown as { createToolError?: (message: string) => unknown }
  const original = target.createToolError
  if (typeof original !== "function") return
  target.createToolError = function (this: unknown, message: string) {
    if (message === STORE_ERROR_SENTINEL()) throw new ProtocolError(ProtocolErrorCode.InternalError, "State store error")
    return original.call(server, message)
  }
}

/**
 * McpServer 는 outputSchema 가 있는 도구 (command 노출) 의 결과에 structuredContent 를 요구한다 (validateToolOutput).
 * CreateTaskResult (resultType "task") 는 structuredContent 가 없으므로 검증을 건너뛴다. 완료 result 는 tasks/get 으로
 * 전달되고 mext 가 output 을 이미 검증했다 (invoke). createToolError 와 같은 인스턴스 seam (공개 API 에 옵션 없음)
 */
function skipTaskOutputValidation(server: McpServer): void {
  const target = server as unknown as { validateToolOutput?: (tool: unknown, result: unknown, name: string) => Promise<void> }
  const original = target.validateToolOutput
  if (typeof original !== "function") return
  target.validateToolOutput = function (this: unknown, tool: unknown, result: unknown, name: string) {
    if ((result as { resultType?: unknown } | undefined)?.resultType === "task") return Promise.resolve()
    return original.call(server, tool, result, name)
  }
}

/**
 * 클라이언트 선언에 따른 tools/list (요청마다 판정):
 * - MCP Apps 미지원 클라이언트 (specs/apps.md §7): 도구 _meta.ui · 화면 전용 도구 · execute · split 에 더한 도구를 뺀다
 * - 확장 기능 출력 (specs/extensions.md §4): requires 를 채우지 못한 기능의 키만 뺀다
 * 등록은 그대로라 이름으로 부르면 실행한다. 판정 = 요청 _meta clientCapabilities (2026-07-28) · initialize capabilities (2025 stdio),
 * 둘 다 없음 (2025 HTTP) = 판정 불가 = 지원. SDK 의 tools/list 처리기 (보호 접근자) 를 감싼다 (공개 API 에 목록 필터 없음)
 */
function filterToolList(server: McpServer, tools: readonly DispatcherTool[], apps: boolean): void {
  type ListHandler = (request: unknown, ctx: ServerContext) => Promise<{ tools: { name: string; _meta?: Record<string, unknown> }[] }>
  const inner = server.server as unknown as { _getRequestHandler?: (method: string) => ListHandler | undefined }
  const original = inner._getRequestHandler?.("tools/list")
  if (typeof original !== "function") return
  const hidden = new Set(tools.filter((t) => t.appOnly || t.added).map((t) => t.name))
  const conditional = new Map(tools.filter((t) => t.featureMeta?.some((e) => e.requires !== undefined)).map((t) => [t.name, t.featureMeta!]))
  server.server.setRequestHandler("tools/list", async (request, ctx) => {
    const result = await original(request, ctx)
    const capabilities = clientCapabilities(ctx) ?? server.server.getClientCapabilities()
    const ui = !apps || supportsUi(capabilities)
    return {
      ...result,
      tools: result.tools
        .filter((t) => ui || !hidden.has(t.name))
        .map((t) => {
          let meta = t._meta
          if (meta === undefined) return t
          if (!ui && meta.ui !== undefined) {
            // openai/ui (entrypoints, §5.1) = 기능 requires (MCP Apps) 로 아래에서 뺀다
            const { ui: _ui, ...rest } = meta
            meta = rest
          }
          const features = conditional.get(t.name)
          if (features) meta = withoutUnmetFeatureMeta(meta, features, capabilities)
          return meta === t._meta ? t : { ...t, _meta: meta }
        }),
    } as never
  })
}

/** 결과 _meta 에 mext 키 추가 (SDK 의 serverInfo 등 기존 _meta 유지) */
function withMeta<T extends { _meta?: Record<string, unknown> }>(result: T, meta: Record<string, unknown>): T {
  return { ...result, _meta: { ...result._meta, ...meta } }
}

/**
 * server/discover 결과에 _meta 추가. SDK 의 discover handler 는 McpServer 생성 후 transport 진입점이
 * (재)설치하고 매번 server._ondiscover() 를 부르므로 인스턴스 메서드를 감싼다 (공개 API 에 discover _meta 옵션 없음)
 */
function withDiscoverMeta(server: McpServer, meta: Record<string, unknown>): void {
  const inner = server.server as unknown as { _ondiscover?: () => Record<string, unknown> }
  const original = inner._ondiscover
  if (typeof original !== "function") return
  inner._ondiscover = function (this: unknown) {
    return withMeta(original.call(inner) as { _meta?: Record<string, unknown> }, meta)
  }
}

async function runTool(
  options: McpCoreOptions,
  tools: readonly DispatcherTool[],
  tool: DispatcherTool,
  args: unknown,
  ctx: ServerContext,
  principal: Principal,
  client: ReportedClient | undefined,
  getApp: () => Promise<MextApp>,
  signer: RequestStateSigner,
  resourceUpdated: (uri: string) => Promise<void>,
  taskCreation:
    | { runtime: TaskRuntime; waitUntil: ((promise: Promise<unknown>) => void) | undefined; meta: Record<string, unknown> }
    | undefined,
  background: (work: Promise<void>) => void,
  settings: SettingsRuntime | undefined,
  publicUrl: string | undefined,
): Promise<CallToolResult | InputRequiredResult> {
  const progress = progressReporter(ctx, options.progressInterval ?? PROGRESS_INTERVAL_MS)
  // ctx.signal (§4): reason 을 AbortReason 으로 맞추고, 핸들러가 끝난 뒤 (응답을 쓰는 중 · 쓴 뒤) 의 연결 정리 abort 는 전하지 않는다
  const cmd = commandSignal(ctx.mcpReq.signal, ctx.http?.req?.signal)
  try {
    const app = await getApp()
    const round = inputRound(ctx)
    // tasks (§12.6): 확장을 선언한 요청만. 분리 실행 = 별도 signal (R2: 응답 종료 ≠ 취소)
    const task =
      taskCreation && declaresTasks(clientCapabilities(ctx))
        ? taskCreation.runtime.request({
            principal,
            modes: { form: round.elicitation, url: round.urlElicitation === true },
            meta: taskCreation.meta,
            ...(taskCreation.waitUntil ? { waitUntil: taskCreation.waitUntil } : {}),
          })
        : undefined
    const carrier = traceCarrier(ctx)
    // registry = 전체. 주체의 표면 판정 (help · 실행 · 숨긴 명령어 기록) 은 callDispatcher · invoke 가 한다 (§4 expose)
    const result = await callDispatcher(options.registry, tool, args, {
      principal,
      background,
      ...(client ? { client } : {}),
      signal: cmd.signal,
      ...(progress ? { progress: progress.report } : {}),
      app,
      tools,
      input: { ...round, signer },
      resourceUpdated,
      ...(settings ? { settings: () => settings.read(principal) } : {}),
      ...(publicUrl !== undefined ? { publicUrl } : {}),
      ...(options.instrumentation ? { instrumentation: options.instrumentation } : {}),
      // 요청의 trace context = span 의 부모 (instrumentation) · 감사 이벤트의 traceId (§11.1: span 이 없어도 남긴다)
      ...(carrier ? { traceContext: carrier } : {}),
      ...(options.transport ? { transport: options.transport } : {}),
      ...(options.audit ? { audit: options.audit } : {}),
      ...(options.events ? { events: options.events } : {}),
      ...(options.approval ? { approval: options.approval } : {}),
      ...(options.state ? { state: options.state } : {}),
      // 2025 레거시 요청 = URL 승인 링크를 -32042 로 (§4 URL 승인)
      ...(requestEnvelope(ctx) === undefined ? { urlElicitationError: true } : {}),
      // 요청 _meta 의 확인 표시 (§4 승인). 인정 여부는 invoke 가 표면의 확인 방식 · 행위자로 판정한다
      confirmed: isApprovalMark((ctx.mcpReq._meta as Record<string, unknown> | undefined)?.[APPROVAL_META_KEY]),
      ...(task ? { detach: task.detach } : {}),
    })
    // task 생성 중 store 예외 = 요청 실패 (-32603, §12.1). McpServer 의 도구 오류 변환을 rethrowStoreErrors 가 건너뛴다
    if (task?.failure !== undefined) throw new Error(STORE_ERROR_SENTINEL())
    return result as CallToolResult | InputRequiredResult
  } finally {
    cmd.dispose()
    progress?.stop()
  }
}

/** 요청 _meta envelope (SDK 가 분리). 2025 레거시 = 없음 */
function requestEnvelope(ctx: ServerContext): Record<string, unknown> | undefined {
  return ctx.mcpReq.envelope as Record<string, unknown> | undefined
}

/** 요청 _meta 의 clientCapabilities (2025 레거시 = envelope 없음 → undefined) */
function clientCapabilities(ctx: ServerContext): Record<string, unknown> | undefined {
  return requestEnvelope(ctx)?.[CLIENT_CAPABILITIES_META_KEY] as Record<string, unknown> | undefined
}

/** 요청의 MRTR 입력: elicitation (form · url) 선언 · inputResponses · requestState (SDK 가 params 에서 분리) */
function inputRound(ctx: ServerContext): InputRound {
  const capabilities = clientCapabilities(ctx) as { elicitation?: unknown } | undefined
  const state = ctx.mcpReq.requestState()
  return {
    elicitation: declaresFormElicitation(capabilities?.elicitation),
    urlElicitation: declaresUrlElicitation(capabilities?.elicitation),
    ...(ctx.mcpReq.inputResponses ? { inputResponses: ctx.mcpReq.inputResponses } : {}),
    ...(typeof state === "string" ? { requestState: state } : {}),
  }
}

/** D6: params._meta 의 W3C trace context (traceparent · tracestate · baggage). 등록된 propagator 가 해석 */
function traceCarrier(ctx: ServerContext): Record<string, string> | undefined {
  const meta = ctx.mcpReq._meta as Record<string, unknown> | undefined
  let carrier: Record<string, string> | undefined
  for (const key of ["traceparent", "tracestate", "baggage"]) {
    const value = meta?.[key]
    if (typeof value === "string") (carrier ??= {})[key] = value
  }
  return carrier
}

/** elicitation.form 선언 또는 mode 없는 elicitation: {} (SDK 와 같은 해석). 2025 레거시 요청 = envelope 없음 → false */
function declaresFormElicitation(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const modes = value as { form?: unknown; url?: unknown }
  return modes.form !== undefined || modes.url === undefined
}

/** elicitation.url 선언 (URL 모드는 명시 선언만) */
function declaresUrlElicitation(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  return (value as { url?: unknown }).url !== undefined
}

/**
 * ctx.progress → notifications/progress. 요청에 progressToken 이 있을 때만 (없으면 undefined = 무시).
 * HTTP 는 progressToken 이 있는 요청을 SSE 로 응답하므로 알림이 스트림으로 간다.
 * 주기 progress: 마지막 알림 후 intervalMs 동안 알림이 없으면 마지막 total · message 를 다시 보낸다 (keepalive).
 * progress 값은 항상 증가 (사양 MUST): 증가하지 않는 값 · keepalive 는 직전 값에 아주 작은 값을 더한다.
 */
function progressReporter(
  ctx: ServerContext,
  intervalMs: number,
): { report: (update: ProgressUpdate) => void; stop: () => void } | undefined {
  const token = ctx.mcpReq._meta?.progressToken
  if (token === undefined) return undefined
  let last: ProgressUpdate | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const schedule = () => {
    if (timer !== undefined) clearTimeout(timer)
    if (intervalMs > 0 && !stopped) timer = setTimeout(() => report({ ...(last ?? { progress: 0 }) }), intervalMs)
  }
  const report = (update: ProgressUpdate) => {
    if (stopped || ctx.mcpReq.signal.aborted) return
    const progress = last === undefined || update.progress > last.progress ? update.progress : increase(last.progress)
    last = { progress, ...(update.total !== undefined ? { total: update.total } : {}), ...(update.message !== undefined ? { message: update.message } : {}) }
    const params: Record<string, unknown> = { progressToken: token, ...last }
    void ctx.mcpReq.notify({ method: "notifications/progress", params }).catch(() => {})
    schedule()
  }
  schedule()
  return {
    report,
    stop() {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
    },
  }
}

/** 직전 값보다 큰 가장 가까운 값 (표시에는 드러나지 않는 크기) */
function increase(value: number): number {
  return value + Math.max(Math.abs(value), 1) * 1e-9
}

/* principal 은 SDK 의 pass-through authInfo 로 transport → factory 에 전달 */

const PRINCIPAL_KEY = "mext.principal"
const WAIT_UNTIL_KEY = "mext.waitUntil"
const PUBLIC_URL_KEY = "mext.publicUrl"

/**
 * HTTP transport: 검증된 principal → SDK authInfo (토큰 원문은 담지 않는다).
 * waitUntil = handler.js 요청의 응답 후 실행 유지 수단 (tasks, §10) 을 같은 경로로 factory 에 전달
 */
export function principalAuthInfo(principal: Principal, waitUntil?: (promise: Promise<unknown>) => void, publicUrl?: string): AuthInfo {
  const extra: Record<string, unknown> = { [PRINCIPAL_KEY]: principal }
  if (waitUntil) extra[WAIT_UNTIL_KEY] = waitUntil
  // 요청의 실효 공개 origin (server.publicUrl > 요청 URL origin) → 명령어 ctx.publicUrl
  if (publicUrl !== undefined) extra[PUBLIC_URL_KEY] = publicUrl
  return { token: "", clientId: principal.id, scopes: [...principal.scopes], extra }
}

function publicUrlFromAuthInfo(authInfo: AuthInfo | undefined): string | undefined {
  const value = authInfo?.extra?.[PUBLIC_URL_KEY]
  return typeof value === "string" ? value : undefined
}

function waitUntilFromAuthInfo(authInfo: AuthInfo | undefined): ((promise: Promise<unknown>) => void) | undefined {
  const value = authInfo?.extra?.[WAIT_UNTIL_KEY]
  return typeof value === "function" ? (value as (promise: Promise<unknown>) => void) : undefined
}

export function principalFromAuthInfo(authInfo: AuthInfo | undefined): Principal | undefined {
  const value = authInfo?.extra?.[PRINCIPAL_KEY]
  return isPrincipal(value) ? value : undefined
}

function resolvePrincipal(option: McpCoreOptions["principal"], ctx: McpRequestContext): Principal {
  if (typeof option === "function") return option(ctx)
  if (option) return option
  return principalFromAuthInfo(ctx.authInfo) ?? ANONYMOUS
}

function isPrincipal(value: unknown): value is Principal {
  const p = value as Partial<Principal> | undefined
  return typeof p?.id === "string" && typeof p.kind === "string" && Array.isArray(p.scopes)
}

function memoizeApp(factory: McpCoreOptions["app"]): () => Promise<MextApp> {
  if (!factory) return async () => ({}) as MextApp
  let pending: Promise<MextApp> | undefined
  return () => {
    pending ??= Promise.resolve()
      .then(factory)
      .catch((error: unknown) => {
        pending = undefined
        throw error
      })
    return pending
  }
}

/**
 * 고정 JSON Schema 를 그대로 광고하고 검증은 하지 않는 Standard Schema.
 * dispatcher 인자 검증은 callDispatcher 가 구조화 오류 (INVALID_ARGUMENT) 로 수행한다.
 */
function passthroughSchema(schema: JsonSchema): StandardSchemaWithJSON<Record<string, unknown>> {
  return {
    "~standard": {
      version: 1,
      vendor: "mext",
      validate: (value: unknown) => ({ value: value as Record<string, unknown> }),
      jsonSchema: { input: () => schema, output: () => schema },
    },
  }
}
