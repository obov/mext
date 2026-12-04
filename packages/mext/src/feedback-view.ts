import { createHash } from "node:crypto"

/**
 * 화면 (MCP Apps) 오류 수집의 서버 쪽 (specs/feedback.md §9). 조기 포착기 주입 · 소스맵 색인 · stack 해석.
 * 포착기는 화면 번들 <head> 맨 앞의 고정 classic script 1개. 큐만 쌓고 보내지 않는다 (전송 = @obov/mext/ui installFeedback)
 */

export const VIEW_CAPTURE_KINDS = ["error", "rejection", "tool", "csp"] as const
export type ViewCaptureKind = (typeof VIEW_CAPTURE_KINDS)[number]
export const VIEW_REPORT_KINDS = ["error", "rejection", "tool", "csp", "user", "envelope"] as const
export type ViewReportKind = (typeof VIEW_REPORT_KINDS)[number]

export interface FeedbackViewConfig {
  /** 포착할 종류. 기본 전부 */
  capture?: ViewCaptureKind[]
  /** false = stack 을 싣지 않는다 */
  stack?: boolean
  /** true = 보고와 함께 ui/update-model-context 로 모델에게 1줄 */
  notifyModel?: boolean
  /** 화면 1회 로드당 보내는 상한. 기본 10 */
  maxPerLoad?: number
}

export const VIEW_MESSAGE_MAX = 500
export const VIEW_STACK_MAX = 4000
/** viewTransport envelope 상한 (문자, base64 이면 인코딩 후) */
export const VIEW_ENVELOPE_MAX = 65_536
export const VIEW_HASH = /^[0-9a-f]{16}$/
const DEFAULT_MAX_PER_LOAD = 10

/** 포착기에 싣는 값 (window.__mextFeedback). 키 이름 = 짧게 (번들 크기) */
interface CatcherSettings {
  /** viewHash */
  v: string
  /** resourceUri */
  u: string
  /** feedback.view 명령어 ID */
  t: string
  /** capture */
  c: ViewCaptureKind[]
  /** stack */
  s: boolean
  /** maxPerLoad */
  m: number
  /** notifyModel */
  n: boolean
}

/** 화면 번들 → 포착기를 넣은 화면. tool = feedback.view 명령어 ID, uri = 이 명령어의 ui:// 자원 */
export interface ViewCapture {
  tool: string
  config: FeedbackViewConfig
}

/** 번들 안 인라인 스크립트 1개의 소스맵 (UiBundle.scripts) */
export interface InlineScriptMap {
  /** 번들 HTML 안 스크립트 내용 시작 위치 (문자) */
  start: number
  /** rolldown 소스맵 (version 3, sources = 프로젝트 기준 상대 경로) */
  map: RawSourceMap
}

export interface RawSourceMap {
  version: number
  sources: string[]
  names?: string[]
  mappings: string
}

export interface CapturedView {
  html: string
  viewHash: string
  /** index source map (sections). 인라인 스크립트가 없으면 undefined */
  map?: string
}

/**
 * 포착기를 <head> 맨 앞 (없으면 문서 맨 앞, doctype 뒤) 에 넣는다. 결정적: viewHash = sha256(uri + 번들 HTML) 앞 16자.
 * scripts 의 위치는 삽입만큼 밀어서 최종 HTML 의 (줄, 열) 로 바꾼다
 */
export function captureView(html: string, scripts: readonly InlineScriptMap[], uri: string, capture: ViewCapture): CapturedView {
  const viewHash = createHash("sha256").update(`${uri}\n${html}`).digest("hex").slice(0, 16)
  const settings: CatcherSettings = {
    v: viewHash,
    u: uri,
    t: capture.tool,
    c: capture.config.capture ?? [...VIEW_CAPTURE_KINDS],
    s: capture.config.stack !== false,
    m: capture.config.maxPerLoad ?? DEFAULT_MAX_PER_LOAD,
    n: capture.config.notifyModel === true,
  }
  const script = `<script>${catcherScript(settings)}</script>`
  const at = insertionPoint(html)
  const out = html.slice(0, at) + script + html.slice(at)
  const sections = scripts.map((s) => {
    const start = s.start >= at ? s.start + script.length : s.start
    return { offset: position(out, start), map: { version: 3, sources: s.map.sources, names: s.map.names ?? [], mappings: s.map.mappings } }
  })
  return { html: out, viewHash, ...(sections.length > 0 ? { map: JSON.stringify({ version: 3, sections }) } : {}) }
}

/** 포착기가 넣은 viewHash (mext start: 번들 파일에서 읽는다). 없음 = 포착기 없는 화면 */
export function viewHashOf(html: string): string | undefined {
  return /window\.__mextFeedback=\{"v":"([0-9a-f]{16})"/.exec(html)?.[1]
}

/**
 * 포착기 (classic script, 의존 없음). error · unhandledrejection · securitypolicyviolation → 큐 (같은 kind · message · stack 첫 줄 = count 증가).
 * f.on (installFeedback 가 설정) 이 있으면 바로 넘긴다. postMessage 를 쓰지 않는다
 */
function catcherScript(settings: CatcherSettings): string {
  return (
    `(function(){if(window.__mextFeedback)return;var f=window.__mextFeedback=${JSON.stringify(settings).replaceAll("<", "\\u003c")};` +
    `f.q=[];f.k={};` +
    `function add(kind,message,stack,ref){message=String(message==null?"":message).slice(0,${VIEW_MESSAGE_MAX});` +
    `stack=f.s&&stack?String(stack).slice(0,${VIEW_STACK_MAX}):undefined;` +
    `var key=kind+"\\n"+message+"\\n"+(stack?stack.split("\\n").slice(0,2).join("\\n"):"");var e=f.k[key];` +
    `if(e){e.count++;e.extra=(e.extra||0)+1;if(f.on)f.on(e,true);return}` +
    `if(f.q.length>=f.m)return;e={kind:kind,message:message,count:1};if(stack)e.stack=stack;if(typeof ref==="string")e.ref=ref.slice(0,1000);f.k[key]=e;f.q.push(e);if(f.on)f.on(e,false)}` +
    `f.add=add;function on(k){return f.c.indexOf(k)>=0}` +
    `if(on("error"))addEventListener("error",function(ev){var er=ev.error;add("error",er&&er.message||ev.message,er&&er.stack)});` +
    `if(on("rejection"))addEventListener("unhandledrejection",function(ev){var r=ev.reason;add("rejection",r&&r.message||r,r&&r.stack)});` +
    `if(on("csp"))document.addEventListener("securitypolicyviolation",function(ev){var b=ev.blockedURI||"";` +
    `try{b=new URL(b).origin}catch(x){}add("csp",(ev.effectiveDirective||ev.violatedDirective)+" "+b)})` +
    `})()`
  )
}

/** <head ...> 바로 뒤. head 없음 = <html ...> 뒤, 그것도 없음 = doctype 뒤 · 문서 맨 앞 */
function insertionPoint(html: string): number {
  for (const tag of [/<head(?:\s[^>]*)?>/i, /<html(?:\s[^>]*)?>/i, /<!doctype[^>]*>/i]) {
    const m = tag.exec(html)
    if (m) return m.index + m[0].length
  }
  return 0
}

function position(text: string, index: number): { line: number; column: number } {
  let line = 0
  let last = -1
  for (let i = text.indexOf("\n"); i !== -1 && i < index; i = text.indexOf("\n", i + 1)) {
    line++
    last = i
  }
  return { line, column: index - last - 1 }
}

/* ---------------------------------------------------------------- stack 해석 */

export interface ViewFrame {
  /** 원본 파일 (프로젝트 기준) */
  file: string
  line: number
  column: number
  function?: string
}

interface IndexMap {
  sections: { offset: { line: number; column: number }; map: RawSourceMap }[]
}

/** stack 의 URL query · fragment 제거 (개인정보, §9.3) */
export function sanitizeStack(stack: string): string {
  return stack.replace(/(\b[a-z][\w+.-]*:\/\/[^\s()?#]*)[?#][^\s()]*?((?::\d+){1,2})?(?=[\s)]|$)/gi, (_m, url: string, pos: string | undefined) => url + (pos ?? ""))
}

/** stack → 원본 위치 (해석된 frame 만, 위에서부터 최대 20개). 소스맵이 없거나 읽을 수 없으면 [] */
export function resolveFrames(stack: string, map: string | undefined): ViewFrame[] {
  if (map === undefined) return []
  let index: IndexMap
  try {
    index = JSON.parse(map) as IndexMap
    if (!Array.isArray(index.sections)) return []
  } catch {
    return []
  }
  const frames: ViewFrame[] = []
  for (const line of stack.split("\n")) {
    const frame = parseFrame(line)
    if (!frame) continue
    // "<anonymous>" = 문서 밖에서 평가된 스크립트 (document.write · eval): 위치가 스크립트 기준. 그 외 (about:srcdoc · blob · URL) = 문서 기준
    const resolved = frame.anonymous ? lookupScript(index, frame.line - 1, frame.column - 1) : lookup(index, frame.line - 1, frame.column - 1)
    if (resolved) frames.push({ ...resolved, ...(frame.fn !== undefined ? { function: frame.fn } : {}) })
    if (frames.length >= 20) break
  }
  return frames
}

/** V8 "at fn (url:1:2)" · "at url:1:2", SpiderMonkey · JSC "fn@url:1:2" */
function parseFrame(line: string): { fn?: string; anonymous: boolean; line: number; column: number } | undefined {
  const v8 = /^\s*at (?:(.+?) \()?(.*?):(\d+):(\d+)\)?\s*$/.exec(line)
  const other = v8 ? undefined : /^\s*([^@\s]*)@(.*?):(\d+):(\d+)\s*$/.exec(line)
  const m = v8 ?? other
  if (!m) return undefined
  const fn = m[1] !== undefined && m[1] !== "" && m[1] !== "<anonymous>" ? m[1] : undefined
  return { ...(fn !== undefined ? { fn } : {}), anonymous: m[2] === "<anonymous>", line: Number(m[3]), column: Number(m[4]) }
}

/** 스크립트 기준 위치: 해석되는 첫 스크립트 (화면 번들은 보통 module script 1개) */
function lookupScript(index: IndexMap, line: number, column: number): Omit<ViewFrame, "function"> | undefined {
  for (const s of index.sections) {
    const found = lookup({ sections: [{ offset: { line: 0, column: 0 }, map: s.map }] }, line, column)
    if (found) return found
  }
  return undefined
}

const decoded = new WeakMap<RawSourceMap, number[][][]>()

function lookup(index: IndexMap, line: number, column: number): Omit<ViewFrame, "function"> | undefined {
  let section: IndexMap["sections"][number] | undefined
  for (const s of index.sections) {
    if (s.offset.line < line || (s.offset.line === line && s.offset.column <= column)) section = s
  }
  if (!section) return undefined
  const relLine = line - section.offset.line
  const relColumn = relLine === 0 ? column - section.offset.column : column
  let lines = decoded.get(section.map)
  if (!lines) decoded.set(section.map, (lines = decodeMappings(section.map.mappings)))
  const segments = lines[relLine]
  if (!segments) return undefined
  let best: number[] | undefined
  for (const seg of segments) {
    if (seg[0]! <= relColumn && seg.length >= 4) best = seg
    else if (seg[0]! > relColumn) break
  }
  if (!best) return undefined
  const file = section.map.sources[best[1]!]
  return file === undefined ? undefined : { file, line: best[2]! + 1, column: best[3]! + 1 }
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

/** mappings → 줄별 [생성 열, source, 원본 줄, 원본 열] (절대값) */
function decodeMappings(mappings: string): number[][][] {
  const lines: number[][][] = []
  let source = 0
  let origLine = 0
  let origColumn = 0
  for (const text of mappings.split(";")) {
    const segments: number[][] = []
    let column = 0
    for (const segment of text.split(",")) {
      if (segment === "") continue
      const values = vlq(segment)
      column += values[0] ?? 0
      if (values.length >= 4) {
        source += values[1]!
        origLine += values[2]!
        origColumn += values[3]!
        segments.push([column, source, origLine, origColumn])
      } else segments.push([column])
    }
    lines.push(segments)
  }
  return lines
}

function vlq(segment: string): number[] {
  const out: number[] = []
  let value = 0
  let shift = 0
  for (const ch of segment) {
    const digit = B64.indexOf(ch)
    if (digit < 0) return out
    value += (digit & 31) << shift
    if (digit & 32) shift += 5
    else {
      out.push(value & 1 ? -(value >>> 1) : value >>> 1)
      value = 0
      shift = 0
    }
  }
  return out
}

/** 서버 fingerprint 용 message 정규화: 숫자 · 16진 id · uuid 제거 */
export function normalizeViewMessage(message: string): string {
  return message.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "#").replace(/\b[0-9a-f]*\d[0-9a-f]*\b/gi, "#").slice(0, 200)
}
