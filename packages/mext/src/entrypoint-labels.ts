// entrypoint 표시 (specs/extensions.md §3.3 "entrypoint 표시"): ChatGPT 사이드바 · 대화 탭 · 파일 메뉴의 이름 · 아이콘.
// OpenAI 원문에 entrypoint 전용 필드가 없다 (제목 = 도구 title → annotations.title → name, 아이콘 = 도구 icons → 서버 아이콘 → 기본).
// 기본값에 기대지 않게 title · icons 를 필수로 판정한다. 같은 판정을 빌드 (Registry) · mext test (실서버 tools/list) 가 쓴다
import { extname } from "node:path"
import { ICON_MIME_TYPES, type Icon } from "./icons.ts"
import type { Registry } from "./registry.ts"

/** entrypoint 아이콘으로 받는 형식 */
export const ENTRYPOINT_ICON_TYPES: readonly string[] = ["image/png", "image/svg+xml", "image/webp"]

/** error = 묶음 (--target openai) 오류 · warning = 경고 · info = mext test 안내 */
export interface LabelFinding {
  level: "error" | "warning" | "info"
  message: string
}

/** 판정 대상 도구: tools/list 항목 또는 Registry 명령어 */
export interface LabelTool {
  name: string
  /** 도구 title (없으면 annotations.title). 이름과 같음 = 없음 */
  title?: string | undefined
  icons?: readonly Icon[] | undefined
}

/** 아이콘의 mimeType: 선언 → data: URI → 경로 확장자. 알 수 없음 = undefined */
export function iconMimeType(icon: Icon): string | undefined {
  if (icon.mimeType !== undefined) return icon.mimeType
  const data = /^data:([^;,]+)[;,]/.exec(icon.src)
  if (data) return data[1]
  let path = icon.src
  try {
    path = new URL(icon.src).pathname
  } catch {
    // 상대 경로
  }
  return ICON_MIME_TYPES[extname(path).toLowerCase()]
}

/** 표시용 한 줄: "image/svg+xml any light" */
export function iconLabel(icon: Icon): string {
  return [iconMimeType(icon) ?? "unknown type", ...(icon.sizes ?? []), ...(icon.theme ? [icon.theme] : [])].join(" ")
}

/** 아이콘 목록 형식 판정 (mimeType · sizes · theme). formatLevel = 형식 밖 mimeType 의 수준 */
function iconFindings(icons: readonly Icon[], where: string, formatLevel: LabelFinding["level"]): LabelFinding[] {
  const out: LabelFinding[] = []
  for (const [i, icon] of icons.entries()) {
    const type = iconMimeType(icon)
    if (type === undefined) out.push({ level: "warning", message: `${where}[${i}]: mimeType unknown (set mimeType: image/png · image/svg+xml · image/webp)` })
    else if (!ENTRYPOINT_ICON_TYPES.includes(type)) out.push({ level: formatLevel, message: `${where}[${i}]: ${type} is not an entrypoint icon type (png · svg · webp)` })
    if (icon.sizes === undefined || icon.sizes.length === 0) out.push({ level: "warning", message: `${where}[${i}]: sizes missing (e.g. ["48x48"], svg ["any"])` })
  }
  const themes = new Set(icons.map((i) => i.theme).filter((t) => t !== undefined))
  if (icons.length > 0 && themes.size < 2) out.push({ level: "info", message: `${where}: light and dark variants recommended (theme)` })
  return out
}

/** entrypoint 도구 하나: title · icons 필수 + 아이콘 형식 */
export function entrypointLabelFindings(tool: LabelTool): LabelFinding[] {
  const out: LabelFinding[] = []
  if (tool.title === undefined || tool.title === "" || tool.title === tool.name) {
    out.push({ level: "error", message: `title missing: ChatGPT shows "${tool.name}" for the entrypoint (set defineCommand title)` })
  }
  if (tool.icons === undefined || tool.icons.length === 0) {
    out.push({ level: "error", message: "icons missing: ChatGPT falls back to the server icon or a generic icon (set defineCommand icons)" })
  } else {
    out.push(...iconFindings(tool.icons, "icons", "error"))
  }
  return out
}

/** 서버 아이콘 (mcp.icons · serverInfo.icons). entrypoint 가 있을 때만 부른다. 도구 icons 가 우선이라 모두 경고 이하 */
export function serverIconFindings(icons: readonly Icon[] | undefined): LabelFinding[] {
  if (icons === undefined || icons.length === 0) return [{ level: "warning", message: "mcp.icons missing: no server icon for the app (serverInfo.icons)" }]
  return iconFindings(icons, "mcp.icons", "warning").map((f) => (f.level === "error" ? { ...f, level: "warning" } : f))
}

/** 명령어의 entrypoints 선언 (extensions["com.openai"].entrypoints 정규형) */
export function declaredEntrypoints(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((e) => (typeof e === "string" ? [e] : typeof (e as { type?: unknown } | null)?.type === "string" ? [(e as { type: string }).type] : []))
}

/** target 없는 빌드 · mext dev 경고: 묶음 오류 항목 (title · icons · 형식) 만. 서버 아이콘 · sizes 는 --target openai 에서 */
export function entrypointLabelWarnings(registry: Registry): string[] {
  return registryLabelFindings(registry, undefined)
    .filter((f) => f.level === "error")
    .map((f) => `com.openai/entrypoints: ${f.message} (an error with --target openai)`)
}

/** Registry 판정: entrypoint 명령어 (ID 순) + 서버 아이콘. 명령어 메시지 앞 = "<ID>: " */
export function registryLabelFindings(registry: Registry, serverIcons: readonly Icon[] | undefined): LabelFinding[] {
  const out: LabelFinding[] = []
  let any = false
  for (const entry of registry.commands.values()) {
    if (declaredEntrypoints(entry.extensions?.["com.openai"]?.entrypoints).length === 0) continue
    any = true
    for (const f of entrypointLabelFindings({ name: entry.id, title: entry.command.title, icons: entry.icons })) out.push({ ...f, message: `${entry.id}: ${f.message}` })
  }
  if (any) out.push(...serverIconFindings(serverIcons))
  return out
}
