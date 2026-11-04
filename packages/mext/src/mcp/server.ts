import {
  CLIENT_CAPABILITIES_META_KEY,
  McpServer,
  type AuthInfo,
  type CallToolResult,
  type InputRequiredResult,
  type McpRequestContext,
  type McpServerFactory,
  type ServerContext,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server"
import type { MextApp, ProgressUpdate } from "../command.ts"
import type { McpCapabilities } from "../config.ts"
import type { Instrumentation, Transport } from "../instrumentation.ts"
import { ANONYMOUS, type Principal } from "../principal.ts"
import type { JsonSchema, Registry } from "../registry.ts"
import { VERSION } from "../index.ts"
import { describeCommand, manifestHash } from "../manifest.ts"
import { resourceEntries } from "../resource.ts"
import { MANIFEST_HASH_META_KEY, TOOLS_META_KEY } from "./constants.ts"
import { callDispatcher, dispatcherTools, type DispatcherTool, type ToolExposure } from "./dispatch.ts"
import { createRequestStateSigner, type InputRound, type RequestStateSigner } from "./mrtr.ts"
import { installCompletionHandler, installPromptHandlers } from "./prompts.ts"
import { installResourceHandlers, RESOURCE_READ_CACHE } from "./resources.ts"
import { installSubscriptions, resourceUpdatedFn } from "./subscriptions.ts"
import type { MextState } from "../state.ts"

type ServerCapabilities = NonNullable<NonNullable<ConstructorParameters<typeof McpServer>[1]>["capabilities"]>

/** tools/list · server/discover 캐시 힌트. 도구 정의는 principal 과 무관하게 고정 → public */
export const TOOLS_LIST_CACHE = { ttlMs: 300_000, cacheScope: "public" } as const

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
  /** serverInfo.version. 기본 mext 버전 */
  version?: string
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
  /**
   * _meta["dev.mext/manifestHash"] 값. 기본 = registry 명령어로 계산 (mext dev = 스캔 결과).
   * mext start = manifest.json 의 manifestHash (같은 함수로 계산한 값)
   */
  manifestHash?: string
  /** 주입 state (§12.1). 자원 구독 (resources.subscribe · ctx.resourceUpdated, §12.5). 없음 = stateless */
  state?: MextState
  /** 응답에 영향 없는 오류 보고 (state.bus 구독 실패) */
  onerror?: (error: Error) => void
}

/**
 * Registry → MCP 서버 factory (SDK McpServerFactory). 요청 (HTTP) · 연결 (stdio) 마다 새 McpServer.
 * HTTP 의 createMcpHandler 와 stdio 의 serveStdio 가 같은 factory 를 쓴다.
 */
export function createMcpServerFactory(options: McpCoreOptions): McpServerFactory {
  const tools = dispatcherTools(options.registry, options.tools ?? "execute")
  const getApp = memoizeApp(options.app)
  const serverInfo = { name: options.name ?? "mext", version: options.version ?? VERSION }
  const signer = createRequestStateSigner(options.requestStateKey === undefined ? {} : { key: options.requestStateKey })
  const meta = { [MANIFEST_HASH_META_KEY]: options.manifestHash ?? registryManifestHash(options.registry) }
  const discoverMeta = { ...meta, [TOOLS_META_KEY]: options.tools ?? "execute" }
  const experimental = options.capabilities?.experimental
  const resourceUpdated = resourceUpdatedFn(options.state)
  const capabilities = {
    ...(experimental && Object.keys(experimental).length > 0 ? { experimental: { ...experimental } } : {}),
    tools: { listChanged: false },
  } as ServerCapabilities
  return (requestContext) => {
    const principal = resolvePrincipal(options.principal, requestContext)
    const server = new McpServer(serverInfo, {
      capabilities,
      ...(options.instructions !== undefined && options.instructions !== "" ? { instructions: options.instructions } : {}),
      cacheHints: {
        "tools/list": TOOLS_LIST_CACHE,
        "server/discover": TOOLS_LIST_CACHE,
        "resources/list": RESOURCE_LIST_CACHE,
        "resources/templates/list": RESOURCE_LIST_CACHE,
        "resources/read": RESOURCE_READ_CACHE,
        "prompts/list": TOOLS_LIST_CACHE,
      },
    })
    withDiscoverMeta(server, discoverMeta)
    const handlerOptions = {
      principal,
      app: getApp,
      ...(options.instrumentation ? { instrumentation: options.instrumentation, traceContext: traceCarrier } : {}),
      ...(options.transport ? { transport: options.transport } : {}),
    }
    if (options.registry.resources) installResourceHandlers(server, { ...handlerOptions, resources: options.registry.resources })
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
    for (const tool of tools) {
      server.registerTool(
        tool.name,
        {
          title: tool.annotations.title,
          description: tool.description,
          inputSchema: passthroughSchema(tool.inputSchema),
          // 반환값 검증은 invoke (output safeParse, 실패 = EXECUTION_ERROR). SDK 검증은 통과시킨다
          ...(tool.outputSchema ? { outputSchema: passthroughSchema(tool.outputSchema) } : {}),
          annotations: tool.annotations,
          ...(tool._meta ? { _meta: tool._meta } : {}),
        },
        async (args, ctx) => withMeta(await runTool(options, tools, tool, args, ctx, principal, getApp, signer, resourceUpdated), meta),
      )
    }
    return server
  }
}

/** registry 명령어 메타데이터 · 자원 uri · 프롬프트 이름 · 스키마의 manifestHash (빌드 manifest 와 같은 계산) */
export function registryManifestHash(registry: Registry): string {
  const resources = registry.resources ? resourceEntries(registry.resources).map((r) => r.uri) : []
  const prompts = [...(registry.prompts?.values() ?? [])].map((p) => ({ name: p.name, argsSchema: p.argsSchema }))
  return manifestHash([...registry.commands.values()].map(describeCommand), { resources, prompts })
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
  getApp: () => Promise<MextApp>,
  signer: RequestStateSigner,
  resourceUpdated: (uri: string) => Promise<void>,
): Promise<CallToolResult | InputRequiredResult> {
  const progress = progressReporter(ctx, options.progressInterval ?? PROGRESS_INTERVAL_MS)
  try {
    const app = await getApp()
    const result = await callDispatcher(options.registry, tool, args, {
      principal,
      signal: ctx.mcpReq.signal,
      ...(progress ? { progress: progress.report } : {}),
      app,
      tools,
      input: { ...inputRound(ctx), signer },
      resourceUpdated,
      ...(options.instrumentation ? { instrumentation: options.instrumentation, traceContext: traceCarrier(ctx) } : {}),
      ...(options.transport ? { transport: options.transport } : {}),
    })
    return result as CallToolResult | InputRequiredResult
  } finally {
    progress?.stop()
  }
}

/** 요청의 MRTR 입력: elicitation (form · url) 선언 · inputResponses · requestState (SDK 가 params 에서 분리) */
function inputRound(ctx: ServerContext): InputRound {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined
  const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: unknown } | undefined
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

/** HTTP transport: 검증된 principal → SDK authInfo (토큰 원문은 담지 않는다) */
export function principalAuthInfo(principal: Principal): AuthInfo {
  return { token: "", clientId: principal.id, scopes: [...principal.scopes], extra: { [PRINCIPAL_KEY]: principal } }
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
