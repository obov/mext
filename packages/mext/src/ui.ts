import { statSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { MextBuildError, type BuildIssue } from "./errors.ts"
import type { FeatureMetaEntry } from "./features.ts"
import { filterRegistry, type RegisteredCommand, type Registry } from "./registry.ts"
import { resourceEntries } from "./resource.ts"

/**
 * MCP Apps 화면 (specs/apps.md). defineCommand ui 필드의 형식 검사 · 정규화 · URI · 프로젝트 검사 (entry 파일 · 예약 접두 ·
 * dispatcher 이름) · 승인 빌드 경고. 형식 검사는 Registry 생성 (collectRegistry) 이 INVALID_UI 로 모은다
 */

/** 확장 ID (SEP-1865) */
export const UI_EXTENSION = "io.modelcontextprotocol/ui"
/** UI 자원 mimeType */
export const UI_MIME_TYPE = "text/html;profile=mcp-app"
/** ui:// 자원 scheme */
export const UI_SCHEME = "ui://"

export const UI_VISIBILITY = ["model", "app"] as const
export type UiVisibility = (typeof UI_VISIBILITY)[number]

/** 사용자가 호스트 UI 에서 직접 여는 화면 (specs/apps.md §5.1). file = 범위 밖 */
export const UI_ENTRYPOINTS = ["global", "thread"] as const
export type UiEntrypoint = (typeof UI_ENTRYPOINTS)[number]

/** OpenAI MCP extensions 의 도구 _meta 키 (entrypoints 출력 = 기능 com.openai/entrypoints, specs/apps.md §5.1) */
export const OPENAI_UI_META_KEY = "openai/ui"

export const UI_PERMISSIONS = ["camera", "microphone", "geolocation", "clipboardWrite"] as const
export type UiPermission = (typeof UI_PERMISSIONS)[number]

const CSP_KEYS = ["connectDomains", "resourceDomains", "frameDomains", "baseUriDomains"] as const
type CspKey = (typeof CSP_KEYS)[number]

/** 사양 _meta.ui.csp (specs/apps.md §2). 항목 = origin */
export type UiCsp = { readonly [K in CspKey]?: readonly string[] }

/** defineCommand ui (specs/apps.md §3). 문자열 = { entry } */
export interface CommandUi {
  /** 화면 HTML (명령어 파일 기준 상대 경로, .html). 없음 = 화면 없는 명령어 (visibility 만 표시) */
  entry?: string
  /** 사양 visibility. 없음 = 사양 기본 (["model", "app"]) */
  visibility?: readonly UiVisibility[]
  csp?: UiCsp
  permissions?: readonly UiPermission[]
  /** 없음 = 호스트가 정한다 */
  prefersBorder?: boolean
  /** 호스트별 형식 그대로 */
  domain?: string
  /**
   * @deprecated extensions: { "com.openai": { entrypoints } } (specs/apps.md §5.1). 같은 값 · 같은 출력 + 빌드 경고 EXTENSION_ALIAS.
   * 정규형 (RegisteredCommand.ui) 에는 남지 않는다 (extensions 로 옮긴다)
   */
  entrypoints?: readonly UiEntrypoint[]
}

const UI_KEYS = ["entry", "visibility", "csp", "permissions", "prefersBorder", "domain", "entrypoints"] as const
/** 자원 _meta.ui 키 (entry 가 있어야 쓸 수 있다) */
const RESOURCE_KEYS = ["csp", "permissions", "prefersBorder", "domain"] as const
/** entry 가 있어야 쓸 수 있는 키 = 자원 키 + 화면을 여는 entrypoints */
const ENTRY_KEYS = [...RESOURCE_KEYS, "entrypoints"] as const

/** scheme://host[:port]. host = 이름 · IPv4. resourceDomains 만 *. 서브도메인 와일드카드 */
const ORIGIN = /^(https?|wss?):\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::[0-9]{1,5})?$/
const WILDCARD_ORIGIN = /^(https?|wss?):\/\/\*\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::[0-9]{1,5})?$/

/**
 * ui 형식 문제 (빈 배열 = 없음). Registry 생성이 INVALID_UI 로 모은다.
 * aliasKeys = 기능 별칭 키 (ui.<키>, specs/extensions.md §2.1). 형식은 그 기능이 검사한다
 */
export function uiProblems(value: unknown, aliasKeys: readonly string[] = []): string[] {
  if (typeof value === "string") return entryProblems(value)
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ['ui must be an entry path ("./view.html") or an object ({ entry, visibility, csp, permissions, prefersBorder, domain, entrypoints })']
  }
  const u = value as Record<string, unknown>
  const problems: string[] = []
  const unknown = Object.keys(u).filter((k) => !(UI_KEYS as readonly string[]).includes(k) && !aliasKeys.includes(k))
  if (unknown.length > 0) problems.push(`unknown ui key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`)
  if (u.entry === undefined && u.visibility === undefined) problems.push("ui needs entry or visibility")
  if (u.entry !== undefined) problems.push(...entryProblems(u.entry))
  if (u.visibility !== undefined) {
    if (!Array.isArray(u.visibility) || u.visibility.length === 0) problems.push('ui.visibility must be a non-empty array of "model" · "app"')
    else {
      for (const v of u.visibility) if (!(UI_VISIBILITY as readonly unknown[]).includes(v)) problems.push(`ui.visibility: unknown value ${JSON.stringify(v)} (use "model" · "app")`)
      if (new Set(u.visibility).size !== u.visibility.length) problems.push("ui.visibility has duplicates")
    }
  }
  if (u.csp !== undefined) problems.push(...cspProblems(u.csp))
  if (u.permissions !== undefined) {
    if (!Array.isArray(u.permissions)) problems.push(`ui.permissions must be an array of ${UI_PERMISSIONS.join(" · ")}`)
    else {
      for (const p of u.permissions) if (!(UI_PERMISSIONS as readonly unknown[]).includes(p)) problems.push(`ui.permissions: unknown permission ${JSON.stringify(p)} (use ${UI_PERMISSIONS.join(" · ")})`)
      if (new Set(u.permissions).size !== u.permissions.length) problems.push("ui.permissions has duplicates")
    }
  }
  if (u.prefersBorder !== undefined && typeof u.prefersBorder !== "boolean") problems.push("ui.prefersBorder must be a boolean")
  if (u.domain !== undefined && (typeof u.domain !== "string" || u.domain.trim() === "")) problems.push("ui.domain must be a non-empty string")
  if (u.entrypoints !== undefined) {
    if (!Array.isArray(u.entrypoints) || u.entrypoints.length === 0) problems.push(`ui.entrypoints must be a non-empty array of ${UI_ENTRYPOINTS.map((e) => `"${e}"`).join(" · ")}`)
    else {
      for (const e of u.entrypoints) {
        if (!(UI_ENTRYPOINTS as readonly unknown[]).includes(e)) problems.push(`ui.entrypoints: unknown value ${JSON.stringify(e)} (use ${UI_ENTRYPOINTS.map((v) => `"${v}"`).join(" · ")})`)
      }
      if (new Set(u.entrypoints).size !== u.entrypoints.length) problems.push("ui.entrypoints has duplicates")
    }
  }
  if (u.entry === undefined) {
    const without = ENTRY_KEYS.filter((k) => u[k] !== undefined)
    if (without.length > 0) problems.push(`ui.${without.join(" · ui.")} need${without.length === 1 ? "s" : ""} ui.entry (they describe the view resource)`)
  }
  return problems
}

function entryProblems(entry: unknown): string[] {
  if (typeof entry !== "string" || entry.trim() === "") return ["ui.entry must be a non-empty path to an .html file"]
  if (isAbsolute(entry)) return [`ui.entry must be relative to the command file (got ${entry})`]
  if (!entry.endsWith(".html")) return [`ui.entry must be an .html file (got ${entry})`]
  return []
}

/** csp 형식 문제 (키 · origin 형식). 빌드 (INVALID_UI) · mext inspect app (서버가 준 _meta.ui.csp) 이 같은 규칙 */
export function cspProblems(csp: unknown): string[] {
  if (typeof csp !== "object" || csp === null || Array.isArray(csp)) return [`ui.csp must be an object ({ ${CSP_KEYS.join(", ")} })`]
  const c = csp as Record<string, unknown>
  const problems: string[] = []
  const unknown = Object.keys(c).filter((k) => !(CSP_KEYS as readonly string[]).includes(k))
  if (unknown.length > 0) problems.push(`unknown ui.csp key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`)
  for (const key of CSP_KEYS) {
    const list = c[key]
    if (list === undefined) continue
    if (!Array.isArray(list)) {
      problems.push(`ui.csp.${key} must be an array of origins`)
      continue
    }
    for (const origin of list) {
      const ok = typeof origin === "string" && (ORIGIN.test(origin) || (key === "resourceDomains" && WILDCARD_ORIGIN.test(origin)))
      if (!ok) {
        const hint = key === "resourceDomains" ? "scheme://host[:port] or https://*.example.com" : "scheme://host[:port]"
        problems.push(`ui.csp.${key}: ${JSON.stringify(origin)} is not an origin (${hint})`)
      }
    }
  }
  return problems
}

/** 형식 검사를 통과한 ui 의 정규형 (얼린 사본, 키 순서 고정). entrypoints (별칭) = 기능 선언으로 옮겨 남기지 않는다 */
export function normalizeUi(value: string | CommandUi): Readonly<CommandUi> {
  if (typeof value === "string") return Object.freeze({ entry: value })
  const csp = value.csp
  const cspOut =
    csp === undefined
      ? undefined
      : Object.freeze(Object.fromEntries(CSP_KEYS.filter((k) => csp[k] !== undefined).map((k) => [k, Object.freeze([...csp[k]!])]))) as UiCsp
  return Object.freeze({
    ...(value.entry !== undefined ? { entry: value.entry } : {}),
    ...(value.visibility !== undefined ? { visibility: Object.freeze([...value.visibility]) } : {}),
    ...(cspOut !== undefined ? { csp: cspOut } : {}),
    ...(value.permissions !== undefined ? { permissions: Object.freeze([...value.permissions]) } : {}),
    ...(value.prefersBorder !== undefined ? { prefersBorder: value.prefersBorder } : {}),
    ...(value.domain !== undefined ? { domain: value.domain } : {}),
  })
}

/** 사양 기본을 적용한 visibility */
export function effectiveVisibility(ui: Readonly<CommandUi>): readonly UiVisibility[] {
  return ui.visibility ?? UI_VISIBILITY
}

/** 화면 전용 명령어 (visibility 에 model 없음, specs/apps.md §1) */
export function isAppOnly(ui: Readonly<CommandUi> | undefined): boolean {
  return ui !== undefined && !effectiveVisibility(ui).includes("model")
}

/** UI 자원 URI = ui://<mcp.name>/<명령어 ID>. mcp.name 은 URI 에 쓸 수 있게 인코딩한다 */
export function uiUri(serverName: string | undefined, id: string): string {
  return `${uiPrefix(serverName)}${id}`
}

/** mext 생성 UI 자원의 예약 접두 (specs/apps.md §4) */
export function uiPrefix(serverName: string | undefined): string {
  return `${UI_SCHEME}${encodeURIComponent(serverName ?? "mext")}/`
}

/** .mext/manifest.json 의 commands[].ui (BuildManifestUi). entry 가 있으면 uri · file (.mext 기준 번들 HTML) 을 앞에 */
export function manifestUi(ui: Readonly<CommandUi>, uri: string, file?: string): { uri?: string; file?: string } & CommandUi {
  const { entry, ...rest } = structuredClone(ui) as CommandUi
  return entry !== undefined ? { uri, entry, ...(file !== undefined ? { file } : {}), ...rest } : rest
}

/** manifest commands[].ui → 정규형 (mext start · handler.js 의 lazy Registry) */
export function uiFromManifest(value: ({ uri?: string; file?: string } & CommandUi) | undefined): Readonly<CommandUi> | undefined {
  if (value === undefined) return undefined
  const { uri: _uri, file: _file, ...ui } = value
  return normalizeUi(ui)
}

/** 번들 HTML 의 .mext 기준 경로 = ui/<명령어 파일 경로>.html (specs/apps.md §9) */
export function uiViewFile(commandFile: string): string {
  return `ui/${commandFile.replace(/\.ts$/, "")}.html`
}

/**
 * 명령어 화면 HTML 공급 (specs/apps.md §9). mext start = .mext/ui/ 파일, mext serve = 시작 시 번들, mext dev = 첫 요청에서 번들.
 * UI 자원 read (§4) 가 쓴다
 */
export interface UiViews {
  /** 번들 HTML. entry 없는 · 모르는 명령어 = undefined. 번들 · 읽기 실패 = reject */
  html(id: string): Promise<string | undefined>
  /** UI 자원 read 캐시 ttlMs (§4). 없음 = UI_READ_TTL_MS. mext dev = 0 (화면 수정이 바로 보이게) */
  readonly ttlMs?: number
  /** feedback view (specs/feedback.md §9.2): 포착기를 넣은 화면의 viewHash · index source map. 포착기 없음 = undefined */
  source?(id: string): Promise<{ viewHash: string; map?: string } | undefined>
}

/** UI 자원 read 캐시 ttlMs (tools/list 와 같은 값, specs/apps.md §4) */
export const UI_READ_TTL_MS = 300_000

/** mext 생성 UI 자원 1개 (resources/list 항목 · read 대상) */
export interface UiResourceEntry {
  uri: string
  /** 명령어 ID */
  id: string
  description: string
  /** _meta.ui (csp · permissions · prefersBorder · domain 중 적은 것). 없음 = _meta 없음 */
  meta?: Record<string, unknown>
  /** 기능 출력 (on uiResource, specs/extensions.md §4). read 응답 content item 에만 병합 (목록 항목에는 없다) */
  featureMeta?: readonly FeatureMetaEntry[]
}

/** 자원 _meta.ui 값 (적은 것만, 키 순서 고정). permissions = 사양 모양 { <이름>: {} }. 없음 = undefined */
export function uiResourceMeta(ui: Readonly<CommandUi>): Record<string, unknown> | undefined {
  const value = (k: (typeof RESOURCE_KEYS)[number]): unknown =>
    k === "permissions" ? Object.fromEntries(ui.permissions!.map((p) => [p, {}])) : structuredClone(ui[k])
  const meta = Object.fromEntries(RESOURCE_KEYS.filter((k) => ui[k] !== undefined).map((k) => [k, value(k)]))
  return Object.keys(meta).length > 0 ? meta : undefined
}

/** registry (호출자 보기) 의 entry 있는 ui 명령어 → UI 자원 (uri 순) */
export function uiResourceEntries(registry: Registry, serverName: string | undefined): UiResourceEntry[] {
  return uiCommands(registry)
    .filter((c) => c.ui!.entry !== undefined)
    .map((c) => {
      const meta = uiResourceMeta(c.ui!)
      const featureMeta = (c.featureMeta ?? []).filter((e) => e.on === "uiResource")
      return {
        uri: uiUri(serverName, c.id),
        id: c.id,
        description: c.command.description,
        ...(meta ? { meta } : {}),
        ...(featureMeta.length > 0 ? { featureMeta } : {}),
      }
    })
    .sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0))
}

export function withViews<R extends object>(registry: R, views: UiViews | undefined): R & { views?: UiViews } {
  return views ? { ...registry, views } : registry
}

/** ui 를 쓰는 명령어 (ID 순) */
export function uiCommands(registry: Registry): RegisteredCommand[] {
  return [...registry.commands.values()].filter((c) => c.ui !== undefined)
}

/** 도구 _meta.ui (specs/apps.md §5): resourceUri = entry 가 있을 때, visibility = 적었을 때. 기능 출력은 mergeFeatureMeta 가 더한다 */
export function uiToolMeta(ui: Readonly<CommandUi>, serverName: string | undefined, id: string): Record<string, unknown> {
  return {
    ...(ui.entry !== undefined ? { resourceUri: uiUri(serverName, id) } : {}),
    ...(ui.visibility !== undefined ? { visibility: [...ui.visibility] } : {}),
  }
}

/** 화면 전용 명령어를 뺀 보기 (MCP help · dispatcher 설명, specs/apps.md §5). 없으면 registry 그대로 */
export function withoutAppOnly(registry: Registry): Registry {
  if (![...registry.commands.values()].some((c) => isAppOnly(c.ui))) return registry
  return filterRegistry(registry, (c) => !isAppOnly(c.ui))
}

/**
 * 클라이언트 MCP Apps 지원 (specs/apps.md §7): capabilities.extensions["io.modelcontextprotocol/ui"].mimeTypes 에 UI_MIME_TYPE.
 * capabilities 없음 (2025 HTTP = 판정 불가) = 지원으로 간주
 */
export function supportsUi(capabilities: unknown): boolean {
  if (capabilities === undefined) return true
  const extensions = (capabilities as { extensions?: unknown } | null)?.extensions
  if (typeof extensions !== "object" || extensions === null) return false
  const mimeTypes = (extensions as Record<string, { mimeTypes?: unknown } | undefined>)[UI_EXTENSION]?.mimeTypes
  return Array.isArray(mimeTypes) && mimeTypes.includes(UI_MIME_TYPE)
}

/** 노출 방식별 dispatcher 도구 이름 (ui 명령어 도구와 겹치면 안 된다, specs/apps.md §5) */
const DISPATCHER_TOOLS: Readonly<Record<string, readonly string[]>> = { execute: ["execute"], split: ["query", "mutate"], command: [] }

export interface UiProjectOptions {
  /** commands/ 절대 경로 (entry 해석 기준 = 명령어 파일 폴더) */
  commandsDir: string
  /** 도입 프로젝트 루트. entry 는 이 안에 있어야 한다 */
  cwd: string
  /** mext.config.ts tools. 기본 execute */
  tools?: string | undefined
  /** mext.config.ts mcp.name */
  serverName?: string | undefined
  /** resources/ 자원 uri (고정 · 템플릿 원문) */
  resourceUris?: readonly string[]
}

/** entry 파일 절대 경로 (명령어 파일 폴더 기준) */
export function resolveUiEntry(commandsDir: string, commandFile: string, entry: string): string {
  return resolve(dirname(join(commandsDir, commandFile)), entry)
}

/**
 * 프로젝트 단위 검사 (INVALID_UI): entry 파일 존재 · 프로젝트 루트 안, ui:// 예약 접두를 쓰는 resources/ 자원, dispatcher 이름 충돌.
 * ui 명령어가 없으면 검사하지 않는다 (빈 배열)
 */
export function uiProjectIssues(registry: Registry, options: UiProjectOptions): BuildIssue[] {
  const commands = uiCommands(registry)
  if (commands.length === 0) return []
  const issues: BuildIssue[] = []
  const root = resolve(options.cwd)
  for (const c of commands) {
    const where = { id: c.id, ...(c.file !== undefined ? { file: c.file } : {}) }
    const entry = c.ui!.entry
    if (entry !== undefined && c.file !== undefined) {
      const abs = resolveUiEntry(options.commandsDir, c.file, entry)
      const up = relative(root, abs)
      if (up.startsWith("..") || isAbsolute(up)) issues.push({ code: "INVALID_UI", message: `ui.entry ${entry} is outside the project directory`, ...where })
      else if (!isFile(abs)) issues.push({ code: "INVALID_UI", message: `ui.entry ${entry} not found (${up.split("\\").join("/")})`, ...where })
    }
    const dispatchers = DISPATCHER_TOOLS[options.tools ?? "execute"] ?? []
    if (dispatchers.includes(c.id)) {
      issues.push({ code: "INVALID_UI", message: `command ID "${c.id}" is the ${options.tools ?? "execute"} dispatcher tool name; a ui command gets its own tool with this name`, ...where })
    }
  }
  const prefix = uiPrefix(options.serverName)
  for (const uri of options.resourceUris ?? []) {
    if (uri.startsWith(prefix)) issues.push({ code: "INVALID_UI", message: `resource ${uri}: ${prefix} is reserved for command views (specs/apps.md §4)` })
  }
  return issues
}

/** 소스 실행의 검사 옵션: 설정 (tools · mcp.name) + Registry 의 자원 (withResources 결과) */
export function uiProjectOptions(
  cwd: string,
  commandsDir: string,
  config: { tools?: string | undefined; mcp?: { name?: string | undefined } | undefined },
  registry: Registry,
): UiProjectOptions {
  return {
    commandsDir,
    cwd,
    tools: config.tools,
    serverName: config.mcp?.name,
    resourceUris: registry.resources ? resourceEntries(registry.resources).map((r) => r.uri) : [],
  }
}

/** 소스 실행 (mext dev · mext serve) 의 검사: 문제가 있으면 MextBuildError (로드 오류) */
export function assertUiProject(registry: Registry, options: UiProjectOptions): void {
  const issues = uiProjectIssues(registry, options)
  if (issues.length > 0) throw new MextBuildError(issues)
}

/**
 * 승인 빌드 경고 (specs/apps.md §8): visibility 에 app 이 포함된 ui 명령어 + needsApproval · requiresConfirmation.
 * ID 순 메시지
 */
export function uiApprovalWarnings(registry: Registry): string[] {
  return uiCommands(registry)
    .filter((c) => effectiveVisibility(c.ui!).includes("app") && (c.command.requiresConfirmation || c.command.needsApproval !== undefined))
    .map((c) => `${c.id}: approval from a view may not reach the server on some hosts; prefer domain-state approval (specs/apps.md §8)`)
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}
