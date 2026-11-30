// 아이콘 (specs/mext.md §4 아이콘): 명령어 icons · mext.config.ts mcp.icons 공통. MCP Icon 모양 그대로 출력한다.
// 상대 경로 = 로드 · 빌드 때 data: URI 로 인라인 (D1: 추가 경로 · 인증 · 공개 주소 없이 모든 transport 에 같은 값)
import { readFileSync, statSync } from "node:fs"
import { extname, resolve } from "node:path"

/** MCP Icon (2025-11-25 · 2026-07-28 같은 모양) */
export interface Icon {
  src: string
  mimeType?: string
  /** "48x48" · "any" 등 */
  sizes?: string[]
  theme?: "light" | "dark"
}

/** 인라인 파일 1개 상한 (바이트) */
export const ICON_MAX_BYTES = 64 * 1024

/** 상대 경로의 확장자 → mimeType */
export const ICON_MIME_TYPES: Readonly<Record<string, string>> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
}

const KEYS = new Set(["src", "mimeType", "sizes", "theme"])

/** 상대 경로 (./ · ../ 로 시작) 인가 */
export function isRelativeIconSrc(src: string): boolean {
  return src.startsWith("./") || src.startsWith("../")
}

/** 형식 문제 (파일은 읽지 않는다). where = 메시지 앞 ("icons" · "mcp.icons") */
export function iconsProblem(value: unknown, where: string): string | undefined {
  if (!Array.isArray(value)) return `${where} must be an array of { src, mimeType?, sizes?, theme? }`
  for (const [i, icon] of value.entries()) {
    const at = `${where}[${i}]`
    if (icon === null || typeof icon !== "object" || Array.isArray(icon)) return `${at} must be an object { src, mimeType?, sizes?, theme? }`
    const unknown = Object.keys(icon).find((k) => !KEYS.has(k))
    if (unknown !== undefined) return `${at}: unknown key "${unknown}"`
    const { src, mimeType, sizes, theme } = icon as Record<string, unknown>
    if (typeof src !== "string" || src.trim() === "") return `${at}.src must be a non-empty string`
    if (isRelativeIconSrc(src)) {
      if (mimeType === undefined && ICON_MIME_TYPES[extname(src).toLowerCase()] === undefined) {
        return `${at}.src: unknown image extension "${extname(src)}" (${Object.keys(ICON_MIME_TYPES).join(" ")}, or set mimeType)`
      }
    } else if (!src.startsWith("https://") && !src.startsWith("data:")) {
      return `${at}.src must be an https URL, a data: URI or a relative path (./ · ../)`
    }
    if (mimeType !== undefined && (typeof mimeType !== "string" || !mimeType.startsWith("image/"))) return `${at}.mimeType must be an image/* string`
    if (sizes !== undefined && (!Array.isArray(sizes) || sizes.some((s) => typeof s !== "string" || s === ""))) return `${at}.sizes must be an array of strings ("48x48", "any")`
    if (theme !== undefined && theme !== "light" && theme !== "dark") return `${at}.theme must be "light" or "dark"`
  }
  return undefined
}

/** 형식 검사를 통과한 값의 사본 (얼린 배열) */
export function copyIcons(icons: readonly Icon[]): readonly Icon[] {
  return Object.freeze(icons.map((i) => Object.freeze({ ...i, ...(i.sizes ? { sizes: [...i.sizes] } : {}) })))
}

/**
 * 상대 경로 → data: URI (base = 기준 폴더). 그 외 src = 그대로.
 * 파일 없음 · 상한 초과 = { problems } (INVALID_ICON · 설정 오류 메시지)
 */
export function inlineIcons(icons: readonly Icon[], base: string | undefined, where: string): { icons: Icon[]; problems: string[] } {
  const out: Icon[] = []
  const problems: string[] = []
  for (const [i, icon] of icons.entries()) {
    if (!isRelativeIconSrc(icon.src)) {
      out.push({ ...icon })
      continue
    }
    const at = `${where}[${i}] ${icon.src}`
    if (base === undefined) {
      problems.push(`${at}: relative paths need a project folder (use an https URL or a data: URI)`)
      continue
    }
    const file = resolve(base, icon.src)
    let size: number
    try {
      size = statSync(file).size
    } catch {
      problems.push(`${at}: file not found`)
      continue
    }
    if (size > ICON_MAX_BYTES) {
      problems.push(`${at}: ${size} bytes (max ${ICON_MAX_BYTES}; use an https URL)`)
      continue
    }
    const mimeType = icon.mimeType ?? ICON_MIME_TYPES[extname(icon.src).toLowerCase()]!
    out.push({ ...icon, src: `data:${mimeType};base64,${readFileSync(file).toString("base64")}`, mimeType })
  }
  return { icons: out, problems }
}
