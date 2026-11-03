import {
  McpServer,
  type AuthInfo,
  type CallToolResult,
  type McpRequestContext,
  type McpServerFactory,
  type ServerContext,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server"
import type { MextApp, ProgressUpdate } from "../command.ts"
import type { AskHandler } from "../invoke.ts"
import { ANONYMOUS, type Principal } from "../principal.ts"
import type { JsonSchema, Registry } from "../registry.ts"
import { VERSION } from "../index.ts"
import { callDispatcher, dispatcherTools, type DispatcherTool, type ToolExposure } from "./dispatch.ts"

/** tools/list · server/discover 캐시 힌트. 도구 정의는 principal 과 무관하게 고정 → public */
export const TOOLS_LIST_CACHE = { ttlMs: 300_000, cacheScope: "public" } as const

export interface McpCoreOptions {
  registry: Registry
  /** ctx.app 생성. 처음 필요할 때 한 번 호출 (실패하면 다음 요청에서 재시도) */
  app?: () => MextApp | Promise<MextApp>
  /** 기본 execute */
  tools?: ToolExposure
  /** serverInfo.name. 기본 "mext" */
  name?: string
  /** serverInfo.version. 기본 mext 버전 */
  version?: string
  /**
   * 요청 주체. 기본 = HTTP transport 가 authInfo 로 넘긴 principal, 없으면 ANONYMOUS.
   * stdio = localPrincipal()
   */
  principal?: Principal | ((ctx: McpRequestContext) => Principal)
  /**
   * ctx.ask 구현 주입 지점 (8단계 MRTR). 기본 = 미주입 → ctx.ask 호출 시 INPUT_UNAVAILABLE
   */
  ask?: (call: { ctx: ServerContext; principal: Principal }) => AskHandler | undefined
}

/**
 * Registry → MCP 서버 factory (SDK McpServerFactory). 요청 (HTTP) · 연결 (stdio) 마다 새 McpServer.
 * HTTP 의 createMcpHandler 와 stdio 의 serveStdio 가 같은 factory 를 쓴다.
 */
export function createMcpServerFactory(options: McpCoreOptions): McpServerFactory {
  const tools = dispatcherTools(options.registry, options.tools ?? "execute")
  const getApp = memoizeApp(options.app)
  const serverInfo = { name: options.name ?? "mext", version: options.version ?? VERSION }
  return (requestContext) => {
    const principal = resolvePrincipal(options.principal, requestContext)
    const server = new McpServer(serverInfo, {
      capabilities: { tools: { listChanged: false } },
      cacheHints: { "tools/list": TOOLS_LIST_CACHE, "server/discover": TOOLS_LIST_CACHE },
    })
    for (const tool of tools) {
      server.registerTool(
        tool.name,
        {
          title: tool.annotations.title,
          description: tool.description,
          inputSchema: passthroughSchema(tool.inputSchema),
          annotations: tool.annotations,
        },
        (args, ctx) => runTool(options, tools, tool, args, ctx, principal, getApp),
      )
    }
    return server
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
): Promise<CallToolResult> {
  const app = await getApp()
  const ask = options.ask?.({ ctx, principal })
  const result = await callDispatcher(options.registry, tool, args, {
    principal,
    signal: ctx.mcpReq.signal,
    progress: progressReporter(ctx),
    app,
    tools,
    ...(ask ? { ask } : {}),
  })
  return result as CallToolResult
}

/**
 * ctx.progress → notifications/progress. 요청에 progressToken 이 있을 때만 (없으면 무시).
 * HTTP 는 progressToken 이 있는 요청을 SSE 로 응답하므로 알림이 스트림으로 간다.
 */
function progressReporter(ctx: ServerContext): ((update: ProgressUpdate) => void) | undefined {
  const token = ctx.mcpReq._meta?.progressToken
  if (token === undefined) return undefined
  return (update) => {
    if (ctx.mcpReq.signal.aborted) return
    const params: Record<string, unknown> = { progressToken: token, progress: update.progress }
    if (update.total !== undefined) params.total = update.total
    if (update.message !== undefined) params.message = update.message
    void ctx.mcpReq.notify({ method: "notifications/progress", params }).catch(() => {})
  }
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
