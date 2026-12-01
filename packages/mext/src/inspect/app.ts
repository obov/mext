import { createRemoteClient, isRecord, RemoteRpcError, type RemoteTool } from "../remote/client.ts"
import { featureCatalog, fileEntrypointWarnings, openAiEntrypoints } from "../catalog.ts"
import { htmlExternals, UiBundleError, uiExternalWarnings } from "../ui-bundle.ts"
import { cspProblems, OPENAI_UI_META_KEY, UI_EXTENSION, UI_MIME_TYPE, UI_SCHEME, UI_VISIBILITY, type UiCsp } from "../ui.ts"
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
  /** entrypoint type (specs/apps.md §5.1). _meta["openai/ui"].entrypoints 의 type, 선언 순서. 없음 = 선언 없음 */
  entrypoints?: string[]
  /** _meta.ui.entrypoints (MCP Apps draft 키) 의 type. mext 서버는 내보내지 않는다. 없음 = 선언 없음 */
  draftEntrypoints?: string[]
  /** UI 자원 read 결과 (size = HTML 바이트). read 하지 않음 · 실패 = 없음 */
  resource?: { mimeType?: unknown; size: number; meta?: Record<string, unknown> }
  /** UI 자원 content item 의 _meta["openai/ui"] (표시 방식, specs/extensions.md §3.3). 없음 = 선언 없음 */
  resourceOpenAi?: unknown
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
  /** false = MCP Apps 를 선언하지 않는 클라이언트 (미지원 호스트 비교, §10.3). 기본 true */
  declare?: boolean
}

/** 클라이언트의 MCP Apps 선언 (clientCapabilities.extensions, specs/apps.md §7) */
export const UI_EXTENSIONS: Readonly<Record<string, unknown>> = Object.freeze({ [UI_EXTENSION]: { mimeTypes: [UI_MIME_TYPE] } })

/** MCP Apps 를 선언한 클라이언트 (extensions["io.modelcontextprotocol/ui"].mimeTypes). declare false = 선언 없음 */
export interface AppsClient {
  /** tools/list 전체 */
  tools(): Promise<RemoteTool[]>
  /** resources/read (Mcp-Name = uri). 실패 = 던진다 */
  readResource(uri: string): Promise<Record<string, unknown>>
  /** tools/call (CallToolResult 그대로). 입력 요청 (MRTR) · JSON-RPC 오류 = 던진다 */
  callTool(tool: RemoteTool, args: Record<string, unknown>): Promise<Record<string, unknown>>
  /** server/discover 결과 _meta["io.modelcontextprotocol/serverInfo"] (없음 = undefined). 실패 = 던진다 */
  serverInfo(): Promise<Record<string, unknown> | undefined>
  /** server/discover 결과 capabilities (없음 = undefined). 실패 = 던진다 */
  capabilities(): Promise<Record<string, unknown> | undefined>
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
    ...(options.declare === false ? {} : { extensions: { ...UI_EXTENSIONS } }),
  })
  return {
    tools: () => client.listTools(),
    readResource: (uri) => client.readResource(uri),
    callTool: (tool, args) => client.callTool(tool, args),
    async serverInfo() {
      const result = await client.request("server/discover")
      const info = isRecord(result._meta) ? result._meta[SERVER_INFO_META_KEY] : undefined
      return isRecord(info) ? info : undefined
    },
    async capabilities() {
      const result = await client.request("server/discover")
      return isRecord(result.capabilities) ? result.capabilities : undefined
    },
  }
}

/** 2026-07-28 결과 _meta 의 serverInfo 키 */
const SERVER_INFO_META_KEY = "io.modelcontextprotocol/serverInfo"

/** 선언 · 미선언 한쪽의 결과 */
export interface AppsSide {
  /** tools/list 의 도구 이름 */
  tools: string[]
  /** 그 도구의 _meta.ui (목록에 있고 _meta.ui 가 있을 때) */
  ui?: Record<string, unknown>
  /** 목록에 그 도구가 있는지 (없어도 이름으로 부른다, §7) */
  listed: boolean
  /** tools/call 결과 (CallToolResult). 실패 = error */
  result?: Record<string, unknown>
  error?: { message: string; code?: number }
}

/** MCP Apps 선언 · 미선언 비교 (specs/apps.md §10.3) */
export interface AppsComparison {
  tool: string
  declared: AppsSide
  undeclared: AppsSide
  /** 선언한 쪽에만 있는 도구 (화면 도구 · 화면 전용 도구, §7) */
  onlyDeclared: string[]
  /** 모델이 받을 내용 (content · structuredContent · isError) 이 같은지 */
  sameResult: boolean
}

export async function compareApps(tool: string, input: Record<string, unknown>, clients: { declared: AppsClient; plain: AppsClient }): Promise<AppsComparison> {
  const side = async (client: AppsClient): Promise<AppsSide> => {
    const tools = await client.tools()
    const found = tools.find((t) => t.name === tool)
    const out: AppsSide = { tools: tools.map((t) => t.name), listed: found !== undefined }
    if (found && isRecord(found._meta?.ui)) out.ui = found._meta.ui
    try {
      out.result = await client.callTool(found ?? { name: tool }, input)
    } catch (error) {
      out.error = { message: error instanceof Error ? error.message : String(error), ...(error instanceof RemoteRpcError ? { code: error.code } : {}) }
    }
    return out
  }
  const declared = await side(clients.declared)
  const undeclared = await side(clients.plain)
  const model = (s: AppsSide): string => JSON.stringify(s.result ? [s.result.content, s.result.structuredContent, s.result.isError === true] : s.error)
  return { tool, declared, undeclared, onlyDeclared: declared.tools.filter((name) => !undeclared.tools.includes(name)), sameResult: model(declared) === model(undeclared) }
}

/** _meta.ui 가 있는 도구 */
export function isViewTool(tool: RemoteTool): boolean {
  return isRecord(tool._meta?.ui)
}

/** UI 자원 read 결과. errors = ui:// 아님 · read 실패 · 내용 없음 · mimeType · 본문 없음 (하나라도 있으면 렌더하지 않는다) */
export interface ViewResource {
  /** 읽은 내용이 있을 때 */
  content?: { mimeType?: unknown; meta?: Record<string, unknown> }
  /** read 결과 content item 그대로 (기능 checks 의 resource) */
  item?: Record<string, unknown>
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
  out.item = content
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
  view.warnings.push(...entrypointWarnings(tool, view))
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
  view.warnings.push(...resourceWarnings(meta, html))
  // 기능 checks (UI 자원 포함, specs/extensions.md §3.1). entrypoints 는 위 entrypointWarnings 가 draft 키까지 본다
  const item = read.item
  if (item && isRecord(item._meta) && item._meta[OPENAI_UI_META_KEY] !== undefined) view.resourceOpenAi = item._meta[OPENAI_UI_META_KEY]
  for (const feature of featureCatalog().values()) {
    if (feature.id === openAiEntrypoints.id) continue
    view.warnings.push(...(feature.checks?.(tool, { client: { extensions: UI_EXTENSIONS }, ...(item ? { resource: item } : {}) }) ?? []))
  }
  return view
}

/** 사양 · OpenAI 문서의 entrypoint type. 그 외 (접두 없는 값) = 경고 */
const ENTRYPOINT_TYPES = ["global", "thread", "file"]

/**
 * entrypoints 점검 (specs/apps.md §5.1): 두 키의 형식 (객체 배열 · type 문자열) · 모르는 type · 두 키 불일치 ·
 * resourceUri 없음 · 입력 {} 불가 (inputSchema.required) · readOnlyHint 아님 · visibility 에 model 없음. 전부 경고. view.entrypoints 를 채운다
 */
function entrypointWarnings(tool: RemoteTool, view: AppView): string[] {
  const ui = tool._meta!.ui as Record<string, unknown>
  const openai = tool._meta![OPENAI_UI_META_KEY]
  const sources: [string, unknown][] = [
    ["_meta.ui.entrypoints", ui.entrypoints],
    [`_meta["${OPENAI_UI_META_KEY}"].entrypoints`, isRecord(openai) ? openai.entrypoints : undefined],
  ]
  if (openai !== undefined && !isRecord(openai)) return [`_meta["${OPENAI_UI_META_KEY}"] must be an object`]
  const warnings: string[] = []
  const declared: string[][] = []
  for (const [where, list] of sources) {
    if (list === undefined) continue
    if (!Array.isArray(list)) {
      warnings.push(`${where} must be an array of { type }`)
      continue
    }
    const types: string[] = []
    for (const entry of list) {
      if (!isRecord(entry) || typeof entry.type !== "string") warnings.push(`${where}: ${JSON.stringify(entry)} is not { type: string } (hosts skip it)`)
      else {
        if (!ENTRYPOINT_TYPES.includes(entry.type) && !entry.type.includes("/")) warnings.push(`${where}: unknown type ${JSON.stringify(entry.type)}`)
        // file = 확장자 · FileInput 점검 (specs/apps.md §5.1). 표시 = "file (.stl, .step)"
        if (entry.type === "file") {
          warnings.push(...fileEntrypointWarnings(entry, tool.inputSchema, where))
          types.push(Array.isArray(entry.extensions) ? `file (${entry.extensions.map(String).join(", ")})` : "file")
        } else types.push(entry.type)
      }
    }
    declared.push(types)
  }
  if (declared.length === 0) return warnings
  if (declared.length === 2 && JSON.stringify(declared[0]) !== JSON.stringify(declared[1])) {
    warnings.push(`_meta.ui.entrypoints and _meta["${OPENAI_UI_META_KEY}"].entrypoints differ (${declared.map((t) => t.join(", ") || "none").join(" vs ")})`)
  }
  // 키별 표시: openai/ui = ChatGPT 가 읽는 키 · _meta.ui.entrypoints = MCP Apps draft (PR #847) 키 (mext 는 내보내지 않는다, 다른 서버 점검용)
  const [draft, openaiTypes] = [Array.isArray(ui.entrypoints) ? declared[0] : undefined, isRecord(openai) && Array.isArray(openai.entrypoints) ? declared.at(-1) : undefined]
  if (openaiTypes !== undefined) view.entrypoints = openaiTypes
  if (draft !== undefined) view.draftEntrypoints = draft
  if (declared.flat().length === 0) return warnings
  if (ui.resourceUri === undefined) warnings.push("entrypoints without _meta.ui.resourceUri (there is no view to open)")
  const required = isRecord(tool.inputSchema) && Array.isArray(tool.inputSchema.required) ? tool.inputSchema.required : []
  // {} 로 여는 종류 (global · thread) 만. file = FileInput (위 점검)
  const opensWithEmpty = declared.flat().some((t) => t === "global" || t === "thread")
  if (opensWithEmpty && required.length > 0) warnings.push(`entrypoints: hosts call the tool with {}, but inputSchema requires ${required.map(String).join(", ")}`)
  if (tool.annotations?.readOnlyHint !== true) warnings.push("entrypoints: opening the view should not change anything (annotations.readOnlyHint is not true)")
  if (Array.isArray(ui.visibility) && !ui.visibility.includes("model")) warnings.push("entrypoints: visibility has no \"model\"; hosts that open entrypoints through the agent cannot open it")
  return warnings
}

/**
 * UI 자원의 정적 점검 (specs/apps.md §10.5): csp origin 형식 · csp 밖 외부 URL (§9 빌드 경고와 같은 규칙).
 * mext inspect app · 웹 UI 의 Apps 패널 (렌더 전) 이 같은 함수
 */
export function resourceWarnings(meta: Record<string, unknown> | undefined, html: string | undefined): string[] {
  const warnings: string[] = []
  if (meta?.csp !== undefined) warnings.push(...cspProblems(meta.csp))
  if (html !== undefined) {
    try {
      const externals = htmlExternals(html)
      const csp = cspOf(meta?.csp)
      warnings.push(...uiExternalWarnings(externals.resources, csp), ...uiExternalWarnings(externals.frames, csp, "frameDomains"))
    } catch (error) {
      if (!(error instanceof UiBundleError)) throw error
      warnings.push(`cannot scan the HTML for external URLs: ${error.message}`)
    }
  }
  return warnings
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
