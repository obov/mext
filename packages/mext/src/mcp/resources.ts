import { ProtocolError, ProtocolErrorCode, ResourceNotFoundError, type McpServer, type ServerContext } from "@modelcontextprotocol/server"
import type { MextApp } from "../command.ts"
import { isDeclaredError } from "../errors.ts"
import { mergeFeatureMeta } from "../features.ts"
import { observeSpan, reportCommandError, type Instrumentation, type Transport } from "../instrumentation.ts"
import { hasScope, type Principal } from "../principal.ts"
import { matchResource, type RegisteredResource, type ResourceContext, type ResourceListItem, type ResourceSet } from "../resource.ts"
import { UI_MIME_TYPE, type UiResourceEntry, type UiViews } from "../ui.ts"

/**
 * MCP resources (§12.3): resources/list · resources/templates/list · resources/read.
 * R1: SDK McpServer.registerResource 는 쓰지 않는다 (템플릿 매칭 = 등록 순, URI = new URL 정규화, 목록 = 주체 무관 · 미정렬,
 * capability listChanged 기본 true). 저수준 Server.setRequestHandler 로 직접 처리한다
 */

/** resources/read 캐시 힌트. 내용은 주체 · 시점에 따라 다르다 */
export const RESOURCE_READ_CACHE = { ttlMs: 0, cacheScope: "private" } as const

/** scopes 부족 (명령어 UNAUTHENTICATED 와 같은 -32001, data = PERMISSION_DENIED 본문) */
export const PERMISSION_DENIED_RPC_CODE = -32_001
/** MextError · CommandError (data = 오류 본문) */
export const DECLARED_ERROR_RPC_CODE = -32_000

export interface ResourceHandlerOptions {
  /** resources/ 자원. 없음 = UI 자원만 */
  resources?: ResourceSet
  /** mext 생성 UI 자원 (specs/apps.md §4). 없음 = 없다 */
  ui?: UiResourceSource
  principal: Principal
  /** ctx.app (memoized) */
  app: () => Promise<MextApp>
  instrumentation?: Instrumentation
  transport?: Transport
  /** span 의 부모 trace context (params._meta) */
  traceContext?: (ctx: ServerContext) => Record<string, string> | undefined
}

/**
 * mext 생성 UI 자원 (specs/apps.md §4): uri = ui://<mcp.name>/<명령어 ID>, 내용 = 번들 HTML. scopes 검사 없음 (정적 템플릿).
 * entries = 호출자에게 보이는 명령어만 (expose). 그 외 uri = 없는 자원
 */
export interface UiResourceSource {
  /** uri → 자원 (uri 순) */
  entries: ReadonlyMap<string, UiResourceEntry>
  views: UiViews
  /** read 결과 캐시 필드 (2026-07-28 만). 없음 = 다른 자원과 같다 (resources/read 기본 힌트) */
  cache?: { ttlMs: number; cacheScope: "public" | "private" }
}

/**
 * server 에 resources capability { subscribe: false, listChanged: false } 선언 + 핸들러 3개 (자원 · UI 자원 없음 = 아무것도 안 함).
 * transport 연결 전에 호출
 */
export function installResourceHandlers(server: McpServer, options: ResourceHandlerOptions): void {
  const resources = options.resources
  const hasResources = resources !== undefined && (resources.fixed.size > 0 || resources.templates.length > 0)
  if (!hasResources && options.ui === undefined) return
  const inner = server.server
  inner.registerCapabilities({ resources: { subscribe: false, listChanged: false } })
  inner.setRequestHandler("resources/list", async (_request, ctx) => ({ resources: await listResources(options, ctx) }))
  inner.setRequestHandler("resources/templates/list", () => ({
    resourceTemplates: (resources?.templates ?? [])
      .filter((entry) => permitted(entry, options.principal))
      .map((entry) => ({ uriTemplate: entry.uri, name: entry.uri, ...describe(entry) }))
      .sort((a, b) => compare(a.uriTemplate, b.uriTemplate)),
  }))
  inner.setRequestHandler("resources/read", async (request, ctx) => {
    const view = options.ui?.entries.get(request.params.uri)
    if (view) return readUiResource(options, options.ui!, view, ctx)
    return { contents: [await readResource(options, request.params.uri, ctx)] }
  })
}

/** UI 자원 read: contents[0] = { uri, mimeType, text, _meta.ui } + 캐시 필드. span = mext.resource <uri> */
async function readUiResource(
  options: ResourceHandlerOptions,
  ui: UiResourceSource,
  entry: UiResourceEntry,
  ctx: ServerContext,
): Promise<{ contents: ResourceContents[]; ttlMs?: number; cacheScope?: "public" | "private" }> {
  const target = { span: `mext.resource ${entry.uri}`, attributes: { "mext.resource.uri": entry.uri }, name: entry.uri, info: { resource: entry.uri } }
  const html = await runHandler(options, target, ctx, () => ui.views.html(entry.id))
  if (html === undefined) throw new ResourceNotFoundError(entry.uri)
  // _meta = ui (화면 csp 등) + 기능 출력 (예 openai/ui 표시 방식, specs/extensions.md §4)
  const meta = mergeFeatureMeta(entry.meta ? { ui: entry.meta } : {}, entry.featureMeta)
  const content: ResourceContents = { uri: entry.uri, mimeType: UI_MIME_TYPE, text: html, ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}) }
  return { contents: [content], ...ui.cache }
}

/** 고정 URI 자원 + 템플릿 list 결과. scopes 없는 자원 제외, uri 순 */
async function listResources(options: ResourceHandlerOptions, ctx: ServerContext): Promise<(ResourceListItem & { _meta?: Record<string, unknown> })[]> {
  const items: (ResourceListItem & { _meta?: Record<string, unknown> })[] = []
  // UI 자원: name = 명령어 ID. scopes 검사 없음 (specs/apps.md §4)
  for (const entry of options.ui?.entries.values() ?? []) {
    items.push({ uri: entry.uri, name: entry.id, description: entry.description, mimeType: UI_MIME_TYPE, ...(entry.meta ? { _meta: { ui: entry.meta } } : {}) })
  }
  for (const entry of options.resources?.fixed.values() ?? []) {
    if (permitted(entry, options.principal)) items.push({ uri: entry.uri, name: entry.uri, ...describe(entry) })
  }
  for (const entry of options.resources?.templates ?? []) {
    if (!entry.list || !permitted(entry, options.principal)) continue
    const listed = await runResourceHandler(options, entry, ctx, async (rctx) => {
      const resource = await entry.load()
      const result = await resource.list!(rctx)
      if (!Array.isArray(result)) throw new TypeError(`${entry.uri}: list must return an array`)
      return result as readonly ResourceListItem[]
    })
    for (const item of listed) {
      if (typeof item?.uri !== "string") throw new ProtocolError(ProtocolErrorCode.InternalError, `${entry.uri}: list item without a uri`)
      items.push({ ...describe(entry), ...item, name: typeof item.name === "string" ? item.name : item.uri })
    }
  }
  return items.sort((a, b) => compare(a.uri, b.uri))
}

type ResourceContents = { uri: string; mimeType?: string; _meta?: Record<string, unknown> } & ({ text: string } | { blob: string })

async function readResource(options: ResourceHandlerOptions, uri: string, ctx: ServerContext): Promise<ResourceContents> {
  const matched = options.resources ? matchResource(options.resources, uri) : undefined
  if (!matched) throw new ResourceNotFoundError(uri)
  const { entry, variables } = matched
  const missing = entry.scopes.filter((s) => !hasScope(options.principal, s))
  if (missing.length > 0) {
    const message = `${uri} requires scopes: ${missing.join(", ")}.`
    throw new ProtocolError(PERMISSION_DENIED_RPC_CODE, message, {
      code: "PERMISSION_DENIED",
      message,
      resource: uri,
      reason: "scope",
      required_scopes: [...entry.scopes],
      held_scopes: [...options.principal.scopes],
    })
  }
  return runResourceHandler(options, entry, ctx, async (rctx) => {
    const resource = await entry.load()
    return contents(uri, entry, await resource.read(variables, rctx))
  })
}

/** D3: contents[].uri = 요청 URI 그대로. string = text · Uint8Array = blob (base64) · 그 외 = JSON text */
function contents(uri: string, entry: RegisteredResource, value: unknown): ResourceContents {
  if (typeof value === "string") return { uri, ...(entry.mimeType !== undefined ? { mimeType: entry.mimeType } : {}), text: value }
  if (value instanceof Uint8Array) {
    return { uri, ...(entry.mimeType !== undefined ? { mimeType: entry.mimeType } : {}), blob: Buffer.from(value).toString("base64") }
  }
  const text = JSON.stringify(value === undefined ? null : value, null, 2)
  return { uri, mimeType: entry.mimeType ?? "application/json", text }
}

/** 자원 핸들러 (read · list · complete) 1회: `mext.resource <uri 템플릿>` span + 오류 변환 (runHandler) */
export function runResourceHandler<T>(
  options: HandlerRunOptions,
  entry: RegisteredResource,
  ctx: ServerContext,
  fn: (rctx: ResourceContext) => Promise<T>,
): Promise<T> {
  const target = { span: `mext.resource ${entry.uri}`, attributes: { "mext.resource.uri": entry.uri }, name: entry.uri, info: { resource: entry.uri } }
  return runHandler(options, target, ctx, fn)
}

/** runHandler 의 옵션 (자원 · 프롬프트 핸들러 공통) */
export type HandlerRunOptions = Omit<ResourceHandlerOptions, "resources" | "ui">

/**
 * MCP 핸들러 (자원 · 프롬프트, §12.3) 1회: span + 오류 변환.
 * MextError · CommandError = -32000 + data 본문, 그 외 = onCommandError 보고 후 -32603. 취소 · ProtocolError = 그대로 전파
 */
export async function runHandler<T>(
  options: HandlerRunOptions,
  target: { span: string; attributes: Record<string, string>; name: string; info: { resource?: string; prompt?: string } },
  ctx: ServerContext,
  fn: (rctx: ResourceContext) => Promise<T>,
): Promise<T> {
  const signal = ctx.mcpReq.signal
  const traceContext = options.traceContext?.(ctx)
  const observe = {
    principal: options.principal,
    ...(options.instrumentation ? { instrumentation: options.instrumentation } : {}),
    ...(options.transport ? { transport: options.transport } : {}),
    ...(traceContext ? { traceContext } : {}),
  }
  try {
    return await observeSpan(target.span, target.attributes, observe, () => signal, async () => {
      const rctx: ResourceContext = { principal: options.principal, signal, app: await options.app() }
      try {
        return await fn(rctx)
      } catch (error) {
        await reportCommandError(error, target.name, observe, signal, target.info)
        throw error
      }
    })
  } catch (error) {
    if (signal.aborted || error instanceof ProtocolError) throw error
    if (isDeclaredError(error)) throw new ProtocolError(DECLARED_ERROR_RPC_CODE, error.message, error.toJSON())
    throw new ProtocolError(ProtocolErrorCode.InternalError, error instanceof Error ? error.message : String(error))
  }
}

function describe(entry: RegisteredResource): { title?: string; description: string; mimeType?: string } {
  return {
    ...(entry.title !== undefined ? { title: entry.title } : {}),
    description: entry.description,
    ...(entry.mimeType !== undefined ? { mimeType: entry.mimeType } : {}),
  }
}

function permitted(entry: RegisteredResource, principal: Principal): boolean {
  return entry.scopes.every((s) => hasScope(principal, s))
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
