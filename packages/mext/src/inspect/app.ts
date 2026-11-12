import { createRemoteClient, isRecord, RemoteRpcError, type RemoteTool } from "../remote/client.ts"
import { htmlExternals, UiBundleError, uiExternalWarnings } from "../ui-bundle.ts"
import { cspProblems, UI_EXTENSION, UI_MIME_TYPE, UI_SCHEME, UI_VISIBILITY, type UiCsp } from "../ui.ts"
import { VERSION } from "../version-constant.ts"

/**
 * mext inspect app (specs/apps.md §10.7): 화면 명령어 CLI 점검 (브라우저 없음). MCP Apps 를 선언한 클라이언트로 tools/list ·
 * resources/read 만 보낸다 (렌더 · 화면발 호출 없음). 대상 = _meta.ui 가 있는 도구. mext 서버가 아니어도 같다 (표준 MCP Apps)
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
  const baseFetch = options.fetch ?? fetch
  const headers = options.headers ?? {}
  const client = createRemoteClient({
    url: options.url,
    ...(options.token !== undefined ? { token: () => options.token } : {}),
    fetch: (input, init) => {
      const merged = new Headers(init?.headers)
      for (const [name, value] of Object.entries(headers)) merged.set(name, value)
      return baseFetch(input, { ...init, headers: merged })
    },
    clientInfo: { name: "mext-inspect", version: VERSION },
    extensions: { [UI_EXTENSION]: { mimeTypes: [UI_MIME_TYPE] } },
  })
  const tools = await client.listTools()
  const read = (uri: string): Promise<Record<string, unknown>> => client.readResource(uri)
  const views: AppView[] = []
  if (options.tool !== undefined) {
    const tool = tools.find((t) => t.name === options.tool)
    if (!tool) views.push({ tool: options.tool, errors: [`no tool named ${options.tool} in tools/list (for this profile)`], warnings: [] })
    else if (!isRecord(tool._meta?.ui)) views.push({ tool: tool.name, errors: [`${tool.name} has no _meta.ui (not a view command)`], warnings: [] })
    else views.push(await checkView(tool, read))
  } else {
    for (const tool of tools) if (isRecord(tool._meta?.ui)) views.push(await checkView(tool, read))
  }
  const appOnly = views.filter((v) => Array.isArray(v.visibility) && !v.visibility.includes("model")).map((v) => v.tool)
  return { views, appOnly }
}

async function checkView(tool: RemoteTool, read: (uri: string) => Promise<Record<string, unknown>>): Promise<AppView> {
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
  if (typeof ui.resourceUri !== "string" || !ui.resourceUri.startsWith(UI_SCHEME)) {
    view.errors.push(`_meta.ui.resourceUri must be a ${UI_SCHEME} URI (got ${JSON.stringify(ui.resourceUri)})`)
    return view
  }
  const uri = ui.resourceUri
  view.resourceUri = uri
  let result: Record<string, unknown>
  try {
    result = await read(uri)
  } catch (error) {
    const code = error instanceof RemoteRpcError ? ` (${error.code})` : ""
    view.errors.push(`resources/read ${uri} failed${code}: ${error instanceof Error ? error.message : String(error)}`)
    return view
  }
  const contents = Array.isArray(result.contents) ? result.contents.filter(isRecord) : []
  const content = contents.find((c) => c.uri === uri) ?? contents[0]
  if (!content) {
    view.errors.push(`resources/read ${uri} returned no contents`)
    return view
  }
  const html = typeof content.text === "string" ? content.text : typeof content.blob === "string" ? Buffer.from(content.blob, "base64").toString("utf8") : undefined
  const meta = isRecord(content._meta) && isRecord(content._meta.ui) ? content._meta.ui : undefined
  view.resource = { ...(content.mimeType !== undefined ? { mimeType: content.mimeType } : {}), size: html === undefined ? 0 : Buffer.byteLength(html), ...(meta ? { meta } : {}) }
  if (content.mimeType !== UI_MIME_TYPE) view.errors.push(`mimeType is ${JSON.stringify(content.mimeType)} (expected "${UI_MIME_TYPE}")`)
  if (html === undefined) view.errors.push(`resources/read ${uri} returned no text or blob`)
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
