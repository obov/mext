import { createRemoteClient, isRecord, RemoteRpcError, type RemoteTool } from "../remote/client.ts"
import { htmlExternals, UiBundleError, uiExternalWarnings } from "../ui-bundle.ts"
import { cspProblems, UI_EXTENSION, UI_MIME_TYPE, UI_SCHEME, UI_VISIBILITY, type UiCsp } from "../ui.ts"
import { VERSION } from "../version-constant.ts"

/**
 * mext inspect app (specs/apps.md §10.7): 화면 명령어 CLI 점검 (브라우저 없음). MCP Apps 를 선언한 클라이언트로 tools/list ·
 * resources/read 만 보낸다 (렌더 · 화면발 호출 없음). 대상 = _meta.ui 가 있는 도구. mext 서버가 아니어도 같다 (표준 MCP Apps).
 * 웹 UI 의 Apps 패널 (§10.1 ~ 10.2) 도 같은 클라이언트 · 같은 UI 자원 검사를 쓴다
 */

/** 화면 도구 1개의 점검 결과 */
export interface AppView {
  /** 도구 이름 (mext = 명령어 ID) */
  tool: string
  resourceUri?: string
  /** 도구 _meta.ui.visibility. 없음 = 사양 기본 (model · app) */
  visibility?: unknown[]
  /** UI 자원 read 결과 (size = HTML 바이트). read 하지 않음 · 실패 = 없음 */
  resource?: { mimeType?: unknown; size: number; meta?: Record<string, unknown> }
  /** read 실패 · mimeType · URI (exit 1) */
  errors: string[]
  /** csp origin 형식 · csp 밖 외부 URL · visibility 값 (--strict = exit 1) */
  warnings: string[]
}

export interface AppReport {
  views: AppView[]
  /** 화면 전용 도구 (visibility 에 model 없음) */
  appOnly: string[]
}

export interface AppsClientOptions {
  /** MCP 엔드포인트 */
  url: string
  /** 요청마다 읽는다 (프로필 값을 저장하지 않는다) */
  token?: () => string | undefined
  headers?: () => Record<string, string>
  fetch?: typeof fetch
}

/** MCP Apps 를 선언한 클라이언트 (extensions["io.modelcontextprotocol/ui"].mimeTypes) */
export interface AppsClient {
  /** tools/list 전체 */
  tools(): Promise<RemoteTool[]>
  /** resources/read (Mcp-Name = uri). 실패 = 던진다 */
  readResource(uri: string): Promise<Record<string, unknown>>
}

export function createAppsClient(options: AppsClientOptions): AppsClient {
  const baseFetch = options.fetch ?? fetch
  const client = createRemoteClient({
    url: options.url,
    ...(options.token ? { token: options.token } : {}),
    fetch: (input, init) => {
      const merged = new Headers(init?.headers)
      for (const [name, value] of Object.entries(options.headers?.() ?? {})) merged.set(name, value)
      return baseFetch(input, { ...init, headers: merged })
    },
    clientInfo: { name: "mext-inspect", version: VERSION },
    extensions: { [UI_EXTENSION]: { mimeTypes: [UI_MIME_TYPE] } },
  })
  return { tools: () => client.listTools(), readResource: (uri) => client.readResource(uri) }
}

/** _meta.ui 가 있는 도구 */
export function isViewTool(tool: RemoteTool): boolean {
  return isRecord(tool._meta?.ui)
}

/** UI 자원 read 결과. errors = ui:// 아님 · read 실패 · 내용 없음 · mimeType · 본문 없음 (하나라도 있으면 렌더하지 않는다) */
export interface ViewResource {
  /** 읽은 내용이 있을 때 */
  content?: { mimeType?: unknown; meta?: Record<string, unknown> }
  html?: string
  errors: string[]
}

export async function readViewResource(client: Pick<AppsClient, "readResource">, uri: unknown): Promise<ViewResource> {
  if (typeof uri !== "string" || !uri.startsWith(UI_SCHEME)) return { errors: [`_meta.ui.resourceUri must be a ${UI_SCHEME} URI (got ${JSON.stringify(uri)})`] }
  const out: ViewResource = { errors: [] }
  let result: Record<string, unknown>
  try {
    result = await client.readResource(uri)
  } catch (error) {
    const code = error instanceof RemoteRpcError ? ` (${error.code})` : ""
    out.errors.push(`resources/read ${uri} failed${code}: ${error instanceof Error ? error.message : String(error)}`)
    return out
  }
  const contents = Array.isArray(result.contents) ? result.contents.filter(isRecord) : []
  const content = contents.find((c) => c.uri === uri) ?? contents[0]
  if (!content) {
    out.errors.push(`resources/read ${uri} returned no contents`)
    return out
  }
  const meta = isRecord(content._meta) && isRecord(content._meta.ui) ? content._meta.ui : undefined
  out.content = { ...(content.mimeType !== undefined ? { mimeType: content.mimeType } : {}), ...(meta ? { meta } : {}) }
  if (typeof content.text === "string") out.html = content.text
  else if (typeof content.blob === "string") out.html = Buffer.from(content.blob, "base64").toString("utf8")
  if (content.mimeType !== UI_MIME_TYPE) out.errors.push(`mimeType is ${JSON.stringify(content.mimeType)} (expected "${UI_MIME_TYPE}")`)
  if (out.html === undefined) out.errors.push(`resources/read ${uri} returned no text or blob`)
  return out
}

export interface CheckAppsOptions {
  /** MCP 엔드포인트 */
  url: string
  token?: string
  headers?: Record<string, string>
  fetch?: typeof fetch
  /** 이 도구만. 없음 · 화면 도구 아님 = 그 도구의 오류 */
  tool?: string
}

/** 도구 목록 실패 (연결 · 401 · JSON-RPC 오류) = 그대로 던진다 */
export async function checkApps(options: CheckAppsOptions): Promise<AppReport> {
  const { token, headers } = options
  const client = createAppsClient({
    url: options.url,
    ...(token !== undefined ? { token: () => token } : {}),
    ...(headers ? { headers: () => headers } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  })
  const tools = await client.tools()
  const views: AppView[] = []
  if (options.tool !== undefined) {
    const tool = tools.find((t) => t.name === options.tool)
    if (!tool) views.push({ tool: options.tool, errors: [`no tool named ${options.tool} in tools/list (for this profile)`], warnings: [] })
    else if (!isViewTool(tool)) views.push({ tool: tool.name, errors: [`${tool.name} has no _meta.ui (not a view command)`], warnings: [] })
    else views.push(await checkView(tool, client))
  } else {
    for (const tool of tools) if (isViewTool(tool)) views.push(await checkView(tool, client))
  }
  const appOnly = views.filter((v) => Array.isArray(v.visibility) && !v.visibility.includes("model")).map((v) => v.tool)
  return { views, appOnly }
}

async function checkView(tool: RemoteTool, client: AppsClient): Promise<AppView> {
  const ui = tool._meta!.ui as Record<string, unknown>
  const view: AppView = { tool: tool.name, errors: [], warnings: [] }
  if (ui.visibility !== undefined) {
    if (!Array.isArray(ui.visibility) || ui.visibility.length === 0) view.warnings.push('_meta.ui.visibility must be a non-empty array of "model" · "app"')
    else {
      view.visibility = [...ui.visibility]
      for (const v of ui.visibility) if (!(UI_VISIBILITY as readonly unknown[]).includes(v)) view.warnings.push(`_meta.ui.visibility: unknown value ${JSON.stringify(v)}`)
    }
  }
  if (ui.resourceUri === undefined) {
    if (ui.visibility === undefined) view.warnings.push("_meta.ui has neither resourceUri nor visibility")
    return view
  }
  const read = await readViewResource(client, ui.resourceUri)
  view.errors.push(...read.errors)
  if (typeof ui.resourceUri === "string" && ui.resourceUri.startsWith(UI_SCHEME)) view.resourceUri = ui.resourceUri
  if (!read.content) return view
  const { html } = read
  const meta = read.content.meta
  view.resource = {
    ...(read.content.mimeType !== undefined ? { mimeType: read.content.mimeType } : {}),
    size: html === undefined ? 0 : Buffer.byteLength(html),
    ...(meta ? { meta } : {}),
  }
  if (meta?.csp !== undefined) view.warnings.push(...cspProblems(meta.csp))
  if (html !== undefined) {
    try {
      const externals = htmlExternals(html)
      const csp = cspOf(meta?.csp)
      view.warnings.push(...uiExternalWarnings(externals.resources, csp), ...uiExternalWarnings(externals.frames, csp, "frameDomains"))
    } catch (error) {
      if (!(error instanceof UiBundleError)) throw error
      view.warnings.push(`cannot scan the HTML for external URLs: ${error.message}`)
    }
  }
  return view
}

/** 서버가 준 csp 에서 문자열 배열만 (형식 문제는 cspProblems 가 따로 알린다) */
function cspOf(value: unknown): UiCsp | undefined {
  if (!isRecord(value)) return undefined
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]))
      .map(([key, list]) => [key, list.filter((v): v is string => typeof v === "string")]),
  ) as UiCsp
}
