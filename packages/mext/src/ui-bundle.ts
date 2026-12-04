import { readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path"
import { stripVTControlCharacters } from "node:util"
import type { RolldownModule } from "./build.ts"
import { MextBuildError, type BuildIssue } from "./errors.ts"
import type { Registry } from "./registry.ts"
import { captureView, type InlineScriptMap, type RawSourceMap, type ViewCapture } from "./feedback-view.ts"
import { resolveUiEntry, uiCommands, uiProjectIssues, uiUri, type UiCsp, type UiProjectOptions, type UiViews } from "./ui.ts"

/**
 * MCP Apps 화면 번들 (specs/apps.md §9). entry HTML 의 로컬 module script · stylesheet · 이미지를 단일 HTML 로 인라인한다.
 * HTML 은 의존 없는 최소 태그 스캐너로 읽는다 (D1). 스크립트 = rolldown (platform browser, 분할 없음), JS 안 CSS import = 내용 인라인.
 * 결정적 출력: 시각 · 절대 경로 · 모듈 경로 주석 · 임의 값 없음. CSS 순서 = 번들 모듈 실행 순서
 */

/** 화면 번들 1개 */
export interface UiBundle {
  /** 단일 파일 HTML */
  html: string
  /** 번들 입력 파일 (절대 경로, 정렬, entry 포함). mext dev 감시 대상 */
  inputs: string[]
  /** 그대로 둔 외부 URL (문서 순서, 중복 없음). csp 검사 (uiExternalWarnings) 입력 */
  externals: string[]
  /** sourcemap 번들만: 인라인 스크립트별 위치 · 소스맵 (feedback view, specs/feedback.md §9.2) */
  scripts?: InlineScriptMap[]
  /** 포착기를 넣은 화면만: 화면 번들 해시 */
  viewHash?: string
  /** 포착기를 넣은 화면만: index source map (.mext/ui/<경로>.html.map) */
  map?: string
}

/** 번들 실패 (entry 파싱 · 로컬 파일 없음 · 인라인할 수 없는 파일 · rolldown 오류). 호출자가 INVALID_UI 로 바꾼다 */
export class UiBundleError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "UiBundleError"
  }
}

/** data: URL 로 인라인하는 파일 (D2: 이미지 · 글꼴 · 미디어, 크기 상한 없음). JS import 도 같은 확장자 = data: URL */
const DATA_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
}

const CSS_ID = /\.css(?:\?.*)?$/
/** 자원 URL 을 담는 태그 속성 (외부 = csp 검사, 로컬 = data: URL). script · link 는 따로 */
const MEDIA_ATTRS: Readonly<Record<string, readonly string[]>> = {
  img: ["src"],
  source: ["src"],
  video: ["src", "poster"],
  audio: ["src"],
  track: ["src"],
  input: ["src"],
}
/** 내용을 태그로 읽지 않는 요소 */
const RAW_TEXT = new Set(["script", "style", "textarea", "title"])

interface Attr {
  name: string
  value: string | undefined
}

interface Tag {
  name: string
  start: number
  /** 여는 태그 끝 */
  end: number
  attrs: Attr[]
  /** RAW_TEXT 요소: 내용 범위 · 닫는 태그 끝 */
  content?: { start: number; end: number; close: number }
}

interface Context {
  cwd: string
  rolldown: RolldownModule
  inputs: Set<string>
  externals: Set<string>
  sourcemap: boolean
}

/** entry HTML (절대 경로) → 단일 파일 HTML */
export async function bundleUi(options: { entry: string; cwd: string; rolldown: RolldownModule; sourcemap?: boolean }): Promise<UiBundle> {
  // 실제 경로 기준 (rolldown 모듈 ID = symlink 해석 경로. 메시지 · 감시 경로를 그와 맞춘다)
  const cwd = realpathSync(resolve(options.cwd))
  const entry = realpathSync(options.entry)
  const ctx: Context = { cwd, rolldown: options.rolldown, inputs: new Set([entry]), externals: new Set(), sourcemap: options.sourcemap === true }
  const html = readText(entry, entry, ctx)
  const base = dirname(entry)
  const edits: { start: number; end: number; text: string; map?: { at: number; map: RawSourceMap } }[] = []
  for (const tag of scanTags(html, shown(entry, cwd))) {
    const attr = (name: string): string | undefined => tag.attrs.find((a) => a.name === name)?.value
    if (tag.name === "script") {
      const src = attr("src")
      if (src === undefined) continue
      if (isExternal(src)) {
        ctx.externals.add(src)
        continue
      }
      if (!isLocal(src)) continue
      if (attr("type") !== "module") throw new UiBundleError(`<script src="${src}"> must be type="module" (local scripts are bundled as ES modules)`)
      const { code, css, map } = await bundleScript(localPath(src, base, cwd, entry), ctx)
      const attrs = serializeAttrs(tag.attrs.filter((a) => a.name !== "src" && a.name !== "type"))
      const style = css === "" ? "" : `<style>${escapeStyle(css)}</style>`
      const open = `${style}<script type="module"${attrs}>`
      edits.push({
        start: tag.start,
        end: tag.content?.close ?? tag.end,
        text: `${open}${escapeScript(code)}</script>`,
        ...(map !== undefined ? { map: { at: open.length, map } } : {}),
      })
    } else if (tag.name === "link") {
      const href = attr("href")
      const rel = (attr("rel") ?? "").toLowerCase().split(/\s+/)
      if (href === undefined) continue
      const stylesheet = rel.includes("stylesheet")
      if (!stylesheet && !rel.some((r) => r === "icon" || r.endsWith("-icon"))) continue
      if (isExternal(href)) ctx.externals.add(href)
      else if (isLocal(href)) {
        const file = localPath(href, base, cwd, entry)
        if (stylesheet) {
          const media = attr("media")
          const css = inlineCss(readText(file, entry, ctx), file, ctx, new Set([file]))
          edits.push({ start: tag.start, end: tag.end, text: `<style${media === undefined ? "" : serializeAttrs([{ name: "media", value: media }])}>${escapeStyle(css)}</style>` })
        } else edits.push(attrEdit(html, tag, "href", dataUrl(file, href, entry, ctx)))
      }
    } else if (tag.name === "style" && tag.content) {
      const css = html.slice(tag.content.start, tag.content.end)
      const out = inlineCss(css, entry, ctx, new Set([entry]))
      if (out !== css) edits.push({ start: tag.content.start, end: tag.content.end, text: escapeStyle(out) })
    } else {
      for (const name of MEDIA_ATTRS[tag.name] ?? []) {
        const value = attr(name)
        if (value === undefined) continue
        if (isExternal(value)) ctx.externals.add(value)
        else if (isLocal(value)) edits.push(attrEdit(html, tag, name, dataUrl(localPath(value, base, cwd, entry), value, entry, ctx)))
      }
    }
  }
  let out = ""
  let at = 0
  const scripts: InlineScriptMap[] = []
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    out += html.slice(at, edit.start)
    if (edit.map) scripts.push({ start: out.length + edit.map.at, map: edit.map.map })
    out += edit.text
    at = edit.end
  }
  out += html.slice(at)
  return { html: out, inputs: [...ctx.inputs].sort(), externals: [...ctx.externals], ...(ctx.sourcemap ? { scripts } : {}) }
}

/** 외부 URL 중 csp[key] (기본 resourceDomains) 밖 origin. origin 당 1줄 (호스트가 막는다, specs/apps.md §9) */
export function uiExternalWarnings(
  externals: readonly string[],
  csp: UiCsp | undefined,
  key: "resourceDomains" | "frameDomains" = "resourceDomains",
): string[] {
  const allowed = csp?.[key] ?? []
  const seen = new Set<string>()
  const warnings: string[] = []
  for (const raw of externals) {
    let url: URL
    try {
      url = new URL(raw.startsWith("//") ? `https:${raw}` : raw)
    } catch {
      continue
    }
    if (seen.has(url.origin) || allowed.some((d) => originMatches(url, d))) continue
    seen.add(url.origin)
    warnings.push(`${url.origin} is not in ui.csp.${key}; hosts block ${raw}`)
  }
  return warnings
}

/**
 * 완성된 HTML (서버가 준 UI 자원) 의 외부 URL (specs/apps.md §10.5 정적 점검). 번들과 같은 태그 · CSS 규칙 + iframe (frameDomains 대조).
 * 읽을 수 없는 태그 = UiBundleError
 */
export function htmlExternals(html: string): { resources: string[]; frames: string[] } {
  const resources = new Set<string>()
  const frames = new Set<string>()
  const add = (set: Set<string>, url: string | undefined): void => {
    if (url !== undefined && isExternal(url)) set.add(url)
  }
  for (const tag of scanTags(html, "HTML")) {
    const attr = (name: string): string | undefined => tag.attrs.find((a) => a.name === name)?.value
    if (tag.name === "script") add(resources, attr("src"))
    else if (tag.name === "iframe") add(frames, attr("src"))
    else if (tag.name === "link") {
      const rel = (attr("rel") ?? "").toLowerCase().split(/\s+/)
      if (rel.includes("stylesheet") || rel.some((r) => r === "icon" || r.endsWith("-icon"))) add(resources, attr("href"))
    } else if (tag.name === "style" && tag.content) {
      for (const m of html.slice(tag.content.start, tag.content.end).matchAll(CSS_REF)) add(resources, m[2] ?? m[4] ?? m[7])
    } else for (const name of MEDIA_ATTRS[tag.name] ?? []) add(resources, attr(name))
  }
  return { resources: [...resources], frames: [...frames] }
}

function originMatches(url: URL, allowed: string): boolean {
  if (url.origin === allowed) return true
  const wild = /^([a-z]+:)\/\/\*\.([^:]+)(?::([0-9]+))?$/.exec(allowed)
  return wild !== null && url.protocol === wild[1] && url.hostname.endsWith(`.${wild[2]}`) && url.port === (wild[3] ?? "")
}

/** 프로젝트 화면 번들 결과 */
export interface UiViewSet {
  /** 명령어 ID → 번들 (entry 가 있고 번들에 성공한 명령어) */
  bundles: Map<string, UiBundle>
  /** 번들 실패 (INVALID_UI) */
  issues: BuildIssue[]
  /** "<명령어 ID>: <csp 경고>" */
  warnings: string[]
}

/**
 * entry 가 있는 ui 명령어 전부 번들 (ID 순). 같은 entry 는 1번 (D3). 프로젝트 검사 (uiProjectIssues) 에 걸린 명령어는 건너뛴다
 * (그 issue 는 검사가 보고). 던지지 않는다
 */
export async function bundleUiViews(registry: Registry, options: UiProjectOptions & { rolldown: RolldownModule; capture?: ViewCapture | undefined }): Promise<UiViewSet> {
  const skip = new Set(uiProjectIssues(registry, options).map((i) => i.id))
  const cache = new Map<string, Promise<UiBundle>>()
  const result: UiViewSet = { bundles: new Map(), issues: [], warnings: [] }
  for (const c of uiCommands(registry)) {
    const entry = c.ui!.entry
    if (entry === undefined || c.file === undefined || skip.has(c.id)) continue
    const abs = resolveUiEntry(options.commandsDir, c.file, entry)
    let pending = cache.get(abs)
    if (!pending) cache.set(abs, (pending = bundleUi({ entry: abs, cwd: options.cwd, rolldown: options.rolldown, sourcemap: options.capture !== undefined })))
    try {
      const bundle = await pending
      result.bundles.set(c.id, captured(bundle, uiUri(options.serverName, c.id), options.capture))
      result.warnings.push(...uiExternalWarnings(bundle.externals, c.ui!.csp).map((w) => `${c.id}: ${w}`))
    } catch (error) {
      result.issues.push({ code: "INVALID_UI", message: `ui.entry ${entry}: ${messageOf(error)}`, id: c.id, file: c.file })
    }
  }
  return result
}

/** entry 가 있는 ui 명령어가 있는지 (rolldown 필요 여부) */
export function hasUiViews(registry: Registry): boolean {
  return uiCommands(registry).some((c) => c.ui!.entry !== undefined)
}

export interface SourceUiViewsOptions extends UiProjectOptions {
  /** feedback view (specs/feedback.md §9): 포착기 주입 · 소스맵 */
  capture?: ViewCapture | undefined
  /** eager = 시작 시 전부 번들, 실패 = MextBuildError (mext serve). lazy = 첫 html() 에서 번들 · 보관 (mext dev) */
  mode: "eager" | "lazy"
  /** rolldown 로더. 없음 = 설치 안내 오류 (RolldownUnavailableError) */
  importRolldown: () => Promise<RolldownModule>
  /** 경고 · lazy 번들 오류 1줄 */
  warn: (line: string) => void
  /** lazy: 번들 성공 시 입력 파일 (감시 대상 추가) */
  onInputs?: (files: readonly string[]) => void
}

/**
 * 소스 실행 (mext dev · mext serve) 의 화면 공급. entry 있는 ui 명령어가 없으면 undefined (rolldown 을 찾지 않는다).
 * lazy 번들 오류 = 그 html() 만 실패 (보관하지 않아 다음 호출에서 다시 번들)
 */
export async function sourceUiViews(registry: Registry, options: SourceUiViewsOptions): Promise<UiViews | undefined> {
  if (!hasUiViews(registry)) return undefined
  const rolldown = await options.importRolldown()
  if (options.mode === "eager") {
    const set = await bundleUiViews(registry, { ...options, rolldown })
    if (set.issues.length > 0) throw new MextBuildError(set.issues)
    for (const w of set.warnings) options.warn(w)
    return memoryUiViews(set.bundles)
  }
  const done = new Map<string, UiBundle>()
  const pending = new Map<string, Promise<UiBundle>>()
  const warned = new Set<string>()
  /** 명령어별 포착기 화면 (번들 객체가 바뀌면 다시) */
  const views = new Map<string, { from: UiBundle; view: UiBundle }>()
  const view = async (id: string): Promise<UiBundle | undefined> => {
    const c = registry.commands.get(id)
    const entry = c?.ui?.entry
    if (c === undefined || entry === undefined || c.file === undefined) return undefined
    const abs = resolveUiEntry(options.commandsDir, c.file, entry)
    let bundle = done.get(abs)
    if (!bundle) {
      let p = pending.get(abs)
      if (!p) {
        p = bundleUi({ entry: abs, cwd: options.cwd, rolldown, sourcemap: options.capture !== undefined })
        pending.set(abs, p)
        p.then(
          (b) => {
            done.set(abs, b)
            options.onInputs?.(b.inputs)
          },
          () => {},
        ).finally(() => pending.delete(abs))
      }
      try {
        bundle = await p
      } catch (error) {
        const message = `${id}: ui.entry ${entry}: ${messageOf(error)}`
        options.warn(message)
        throw new UiBundleError(message, { cause: error })
      }
    }
    if (!warned.has(id)) {
      warned.add(id)
      for (const w of uiExternalWarnings(bundle.externals, c.ui!.csp)) options.warn(`${id}: ${w}`)
    }
    const cached = views.get(id)
    if (cached?.from === bundle) return cached.view
    const out = captured(bundle, uiUri(options.serverName, id), options.capture)
    views.set(id, { from: bundle, view: out })
    return out
  }
  return {
    // 화면 수정이 바로 보이게 (specs/apps.md §4)
    ttlMs: 0,
    html: async (id) => (await view(id))?.html,
    source: async (id) => sourceOf(await view(id)),
  }
}

/** 번들 결과 Map 의 화면 공급 (mext serve) */
export function memoryUiViews(bundles: ReadonlyMap<string, UiBundle>): UiViews {
  return { html: async (id) => bundles.get(id)?.html, source: async (id) => sourceOf(bundles.get(id)) }
}

/** 포착기 주입 (capture 있을 때). 같은 entry 를 쓰는 명령어도 resourceUri 가 달라 명령어마다 만든다 */
function captured(bundle: UiBundle, uri: string, capture: ViewCapture | undefined): UiBundle {
  if (capture === undefined) return bundle
  const view = captureView(bundle.html, bundle.scripts ?? [], uri, capture)
  return { ...bundle, html: view.html, viewHash: view.viewHash, ...(view.map !== undefined ? { map: view.map } : {}) }
}

function sourceOf(bundle: UiBundle | undefined): { viewHash: string; map?: string } | undefined {
  return bundle?.viewHash === undefined ? undefined : { viewHash: bundle.viewHash, ...(bundle.map !== undefined ? { map: bundle.map } : {}) }
}

/* ---------------------------------------------------------------- HTML */

const TAG_NAME = /<([a-zA-Z][a-zA-Z0-9-]*)/y
const ATTR = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y
const GAP = /[\s/]*/y

/** 여는 태그 목록 (주석 · RAW_TEXT 내용 제외). 닫히지 않은 태그 · 속성 = UiBundleError */
function scanTags(html: string, file: string): Tag[] {
  const tags: Tag[] = []
  let i = 0
  while (i < html.length) {
    const lt = html.indexOf("<", i)
    if (lt < 0) break
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4)
      i = end < 0 ? html.length : end + 3
      continue
    }
    TAG_NAME.lastIndex = lt
    const m = TAG_NAME.exec(html)
    if (!m) {
      i = lt + 1
      continue
    }
    const name = m[1]!.toLowerCase()
    const attrs: Attr[] = []
    let p = TAG_NAME.lastIndex
    for (;;) {
      GAP.lastIndex = p
      GAP.exec(html)
      p = GAP.lastIndex
      if (p >= html.length) throw new UiBundleError(`${file}:${lineOf(html, lt)}: unterminated <${name}> tag`)
      if (html[p] === ">") {
        p++
        break
      }
      ATTR.lastIndex = p
      const a = ATTR.exec(html)
      if (!a) throw new UiBundleError(`${file}:${lineOf(html, p)}: cannot parse <${name}> attributes`)
      const raw = a[2] ?? a[3] ?? a[4]
      attrs.push({ name: a[1]!.toLowerCase(), value: raw === undefined ? undefined : decodeEntities(raw) })
      p = ATTR.lastIndex
    }
    const tag: Tag = { name, start: lt, end: p, attrs }
    if (RAW_TEXT.has(name)) {
      const close = new RegExp(`</${name}\\s*>`, "ig")
      close.lastIndex = p
      const c = close.exec(html)
      if (!c) throw new UiBundleError(`${file}:${lineOf(html, lt)}: <${name}> is not closed`)
      tag.content = { start: p, end: c.index, close: close.lastIndex }
      p = close.lastIndex
    }
    tags.push(tag)
    i = p
  }
  return tags
}

function decodeEntities(value: string): string {
  return value.replace(/&(amp|quot|apos|lt|gt|#39);/g, (_, e: string) => ({ amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", "#39": "'" })[e]!)
}

function serializeAttrs(attrs: readonly Attr[]): string {
  return attrs.map((a) => (a.value === undefined ? ` ${a.name}` : ` ${a.name}="${a.value.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`)).join("")
}

/** 여는 태그를 속성 하나만 바꿔 다시 쓴다 */
function attrEdit(html: string, tag: Tag, name: string, value: string): { start: number; end: number; text: string } {
  const attrs = tag.attrs.map((a) => (a.name === name ? { name, value } : a))
  const selfClosing = html.slice(tag.start, tag.end).endsWith("/>")
  return { start: tag.start, end: tag.end, text: `<${tag.name}${serializeAttrs(attrs)}${selfClosing ? " />" : ">"}` }
}

function lineOf(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++
  return line
}

/** 인라인 스크립트 안 </script 가 태그를 닫지 않게 */
function escapeScript(code: string): string {
  return code.replace(/<\/(script)/gi, "<\\/$1")
}

function escapeStyle(css: string): string {
  return css.replace(/<\/(style)/gi, "<\\/$1")
}

/* ---------------------------------------------------------------- 스크립트 · CSS */

/** 이 프로세스의 사용자 조건 (--conditions · -C, NODE_OPTIONS 포함) */
const NODE_CONDITIONS: readonly string[] = (() => {
  const args = [...process.execArgv, ...(process.env.NODE_OPTIONS ?? "").split(/\s+/).filter(Boolean)]
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const eq = /^(?:--conditions|-C)=(.+)$/.exec(arg)
    if (eq) out.push(eq[1]!)
    else if ((arg === "--conditions" || arg === "-C") && args[i + 1] !== undefined) out.push(args[++i]!)
  }
  return [...new Set(out)]
})()

async function bundleScript(file: string, ctx: Context): Promise<{ code: string; css: string; map?: RawSourceMap }> {
  let output: Awaited<ReturnType<RolldownModule["build"]>>["output"]
  /** 해석 못 한 import (rolldown 은 외부로 남긴다. 브라우저에서 깨지므로 오류) */
  const unresolved: string[] = []
  try {
    ;({ output } = await ctx.rolldown.build({
      cwd: ctx.cwd,
      input: { view: file },
      platform: "browser",
      // node 의 --conditions (예: 저장소 원본 실행 src) 를 화면 번들에도. 없으면 rolldown 기본
      ...(NODE_CONDITIONS.length > 0 ? { resolve: { conditionNames: [...NODE_CONDITIONS, "browser", "import", "module", "default"] } } : {}),
      write: false,
      logLevel: "warn",
      onLog: (_level: string, log: { code?: string; message: string }) => {
        if (log.code === "UNRESOLVED_IMPORT") unresolved.push(stripVTControlCharacters(log.message).split("\n")[0]!.trim())
      },
      moduleTypes: Object.fromEntries(Object.keys(DATA_MIME).map((ext) => [ext, "dataurl"])),
      transform: { define: { "process.env.NODE_ENV": JSON.stringify("production") } },
      // CSS import = 빈 모듈 (부수 효과 유지). 내용은 moduleIds 순서로 따로 인라인
      plugins: [
        {
          name: "mext-ui-css",
          load(id: string) {
            // 입력 파일 = 읽은 모듈 전부 (트리 셰이킹 · 상수 인라인으로 chunk 에 남지 않은 모듈 포함, mext dev 감시)
            if (!id.startsWith("\0") && isAbsolute(id)) ctx.inputs.add(id.replace(/\?.*$/, ""))
            return CSS_ID.test(id) ? { code: "", moduleType: "js", moduleSideEffects: "no-treeshake" } : undefined
          },
        },
      ],
      // 모듈 경로 주석 없음 (결정적 출력, §9)
      experimental: { attachDebugInfo: "none" },
      // sourcemap = feedback view 설정 시만 (hidden: 코드 바이트 같음, sourceMappingURL 없음). sources = 프로젝트 기준 (dir = cwd)
      output: {
        format: "esm",
        codeSplitting: false,
        sourcemap: ctx.sourcemap ? "hidden" : false,
        ...(ctx.sourcemap ? { dir: ctx.cwd, sourcemapExcludeSources: true } : {}),
        comments: { legal: true, annotation: false, jsdoc: false },
      },
    }))
  } catch (error) {
    // rolldown 오류 문구의 터미널 색 코드 제거
    const message = stripVTControlCharacters(messageOf(error))
    throw new UiBundleError(`cannot bundle ${shown(file, ctx.cwd)}: ${message}`, { cause: error })
  }
  if (unresolved.length > 0) throw new UiBundleError(`cannot bundle ${shown(file, ctx.cwd)}: ${unresolved.join("; ")} (install the package in the project)`)
  const chunks = output.filter((o) => o.type === "chunk")
  const extra = output.filter((o) => o.type !== "chunk" && !(ctx.sourcemap && o.fileName.endsWith(".map")))
  if (chunks.length !== 1 || extra.length > 0) {
    throw new UiBundleError(`${shown(file, ctx.cwd)} emits extra files (${output.map((o) => o.fileName).join(", ")}); a view must bundle into one script`)
  }
  const chunk = chunks[0]!
  let css = ""
  for (const id of chunk.moduleIds ?? []) {
    if (id.startsWith("\0") || !isAbsolute(id)) continue
    const path = id.replace(/\?.*$/, "")
    ctx.inputs.add(path)
    if (!CSS_ID.test(id)) continue
    const text = inlineCss(readText(path, file, ctx), path, ctx, new Set([path]))
    css += css === "" || css.endsWith("\n") ? text : `\n${text}`
  }
  const raw = (chunk as { map?: { sources?: unknown; names?: unknown; mappings?: unknown } | null }).map
  const map =
    ctx.sourcemap && raw && Array.isArray(raw.sources) && typeof raw.mappings === "string"
      ? { version: 3, sources: (raw.sources as string[]).map((s) => s.replaceAll("\\", "/")), names: Array.isArray(raw.names) ? (raw.names as string[]) : [], mappings: raw.mappings }
      : undefined
  return { code: chunk.code ?? "", css, ...(map ? { map } : {}) }
}

/** url(...) · @import (url 또는 문자열) */
const CSS_REF = /@import\s+(?:url\(\s*(["']?)([^"')]+)\1\s*\)|(["'])([^"']+)\3)([^;]*);|url\(\s*(["']?)([^"')]+?)\6\s*\)/g

/** CSS 의 로컬 @import = 내용 인라인 (재귀, 순환 = 생략), 로컬 url() = data: URL, 외부 = 그대로 (externals) */
function inlineCss(css: string, file: string, ctx: Context, stack: Set<string>): string {
  const base = dirname(file)
  return css.replace(CSS_REF, (all, _q1, importUrl?: string, _q2?: string, importText?: string, media?: string, _q3?: string, url?: string) => {
    const imported = importUrl ?? importText
    if (imported !== undefined) {
      if (isExternal(imported)) {
        ctx.externals.add(imported)
        return all
      }
      if (!isLocal(imported)) return all
      const path = localPath(imported, base, ctx.cwd, file)
      if (stack.has(path)) return ""
      const inner = inlineCss(readText(path, file, ctx), path, ctx, new Set([...stack, path]))
      const condition = media!.trim()
      return condition === "" ? inner : `@media ${condition} {\n${inner}\n}`
    }
    if (isExternal(url!)) {
      ctx.externals.add(url!)
      return all
    }
    if (!isLocal(url!)) return all
    return `url("${dataUrl(localPath(url!, base, ctx.cwd, file), url!, file, ctx)}")`
  })
}

/* ---------------------------------------------------------------- 파일 */

function isExternal(url: string): boolean {
  return /^(?:https?:)?\/\//i.test(url.trim())
}

/** 로컬 파일 참조 (scheme · # · 빈 값 아님) */
function isLocal(url: string): boolean {
  const u = url.trim()
  return u !== "" && !u.startsWith("#") && !/^[a-z][a-z0-9+.-]*:/i.test(u)
}

/** 참조 → 절대 경로. / 시작 = 프로젝트 루트 기준, 그 외 = 참조한 파일 폴더 기준. query · hash 제거 */
function localPath(ref: string, base: string, cwd: string, from: string): string {
  let clean = ref.trim().replace(/[?#].*$/, "")
  try {
    clean = decodeURI(clean)
  } catch {
    // 잘못된 % 인코딩 = 그대로
  }
  const path = clean.startsWith("/") ? join(cwd, clean) : resolve(base, clean)
  if (!isFile(path)) throw new UiBundleError(`${ref} not found (referenced by ${shown(from, cwd)})`)
  return path
}

function dataUrl(path: string, ref: string, from: string, ctx: Context): string {
  const mime = DATA_MIME[extname(path).toLowerCase()]
  if (mime === undefined) {
    throw new UiBundleError(`cannot inline ${ref} (referenced by ${shown(from, ctx.cwd)}): supported files are ${Object.keys(DATA_MIME).join(" ")}`)
  }
  ctx.inputs.add(path)
  return `data:${mime};base64,${readFileSync(path).toString("base64")}`
}

/** 텍스트 입력 (입력 파일 목록에 추가) */
function readText(path: string, from: string, ctx: Context): string {
  ctx.inputs.add(path)
  try {
    return readFileSync(path, "utf8")
  } catch (error) {
    throw new UiBundleError(`cannot read ${shown(path, ctx.cwd)} (referenced by ${shown(from, ctx.cwd)}): ${messageOf(error)}`, { cause: error })
  }
}

/** 메시지용 경로 (프로젝트 기준 posix) */
function shown(path: string, cwd: string): string {
  return relative(cwd, path).split("\\").join("/") || "."
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
