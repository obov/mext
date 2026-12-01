// plugin 로고 파일 규칙 (specs/extensions.md §3.3 "로고 파일"): OpenAI 디렉터리 이미지 규칙 (deploy/submission-errors "Image errors").
// interface.logo · logoDark · composerIcon · composerIconDark 가 가리키는 파일을 묶기 전에 본다. 디코딩은 머리 (크기) 까지
import { extname } from "node:path"

export const BRAND_IMAGE_MAX_BYTES = 5 * 1024 * 1024
const MIN_SIDE = 48
const MAX_SIDE = 4096

export type RasterFormat = "png" | "jpeg" | "webp"
const RASTER_EXTENSIONS: Readonly<Record<string, RasterFormat>> = { ".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg", ".webp": "webp" }

/** 로고 파일 문제 (없음 = []). path = plugin 루트 기준 "./" 경로 (메시지용 · 확장자) */
export function brandImageProblems(path: string, bytes: Uint8Array): string[] {
  const ext = extname(path).toLowerCase()
  if (ext !== ".svg" && RASTER_EXTENSIONS[ext] === undefined) return [`${path}: must be .png, .jpg, .jpeg, .webp or .svg`]
  if (bytes.byteLength > BRAND_IMAGE_MAX_BYTES) return [`${path}: must not exceed 5 MiB (${bytes.byteLength} bytes)`]
  if (ext === ".svg") return svgProblems(path, bytes)
  const raster = rasterSize(bytes)
  if (raster === undefined) return [`${path}: not a PNG, JPEG or WebP image that can be decoded`]
  if (raster.format !== RASTER_EXTENSIONS[ext]) return [`${path}: content is ${raster.format.toUpperCase()}, which does not match the ${ext} extension`]
  return sideProblems(path, raster.width, raster.height, "px")
}

function sideProblems(path: string, width: number, height: number, unit: string): string[] {
  if (width !== height) return [`${path}: must be square (${width}x${height}${unit})`]
  if (width < MIN_SIDE) return [`${path}: must be at least ${MIN_SIDE}x${MIN_SIDE} (${width}x${height}${unit})`]
  if (width > MAX_SIDE) return [`${path}: must not exceed ${MAX_SIDE}x${MAX_SIDE} (${width}x${height}${unit})`]
  return []
}

function svgProblems(path: string, bytes: Uint8Array): string[] {
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return [`${path}: SVG must be UTF-8`]
  }
  // 루트 요소: XML 선언 · 주석 · DOCTYPE · 처리 명령 다음 첫 요소
  const body = text.replace(/^\uFEFF/, "").replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>/gi, "").trimStart()
  const root = /^<([A-Za-z_][\w.:-]*)([^>]*)>/.exec(body)
  if (root === null || root[1] !== "svg") return [`${path}: SVG root element must be <svg>`]
  const attr = (name: string): string | undefined => new RegExp(`(?:^|\\s)${name}\\s*=\\s*["']([^"']*)["']`).exec(root[2]!)?.[1]?.trim()
  const viewBox = attr("viewBox")
  if (viewBox !== undefined) {
    const parts = viewBox.split(/[\s,]+/).filter(Boolean)
    if (parts.length !== 4 || !parts.every(isNumber)) return [`${path}: SVG viewBox must be four numbers`]
    const [width, height] = [Number(parts[2]), Number(parts[3])]
    if (!(width > 0 && height > 0)) return [`${path}: SVG viewBox width and height must be positive`]
    return sideProblems(path, width, height, "")
  }
  const [w, h] = [attr("width"), attr("height")]
  if (w === undefined || h === undefined) return [`${path}: SVG must define a numeric viewBox or numeric width and height`]
  if (!isNumber(w) || !isNumber(h)) return [`${path}: SVG width and height must be numbers without units or %`]
  if (!(Number(w) > 0 && Number(h) > 0)) return [`${path}: SVG width and height must be positive`]
  return sideProblems(path, Number(w), Number(h), "")
}

const isNumber = (s: string): boolean => /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s) && Number.isFinite(Number(s))

/** raster 머리의 형식 · 크기. 모름 = undefined */
export function rasterSize(b: Uint8Array): { format: RasterFormat; width: number; height: number } | undefined {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const ascii = (at: number, s: string): boolean => b.length >= at + s.length && Array.from(s, (c, i) => b[at + i] === c.charCodeAt(0)).every(Boolean)
  // PNG: 서명 8 바이트 + IHDR (너비 · 높이 big-endian)
  if (b.length >= 24 && ascii(1, "PNG") && b[0] === 0x89 && ascii(12, "IHDR")) return { format: "png", width: view.getUint32(16), height: view.getUint32(20) }
  // JPEG: SOI 다음 마커를 따라 SOFn (C4 · C8 · CC 제외) 의 높이 · 너비
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let at = 2
    while (at + 9 < b.length) {
      if (b[at] !== 0xff) return undefined
      const marker = b[at + 1]!
      if (marker === 0xff) {
        at += 1
        continue
      }
      const length = view.getUint16(at + 2)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { format: "jpeg", width: view.getUint16(at + 7), height: view.getUint16(at + 5) }
      }
      at += 2 + length
    }
    return undefined
  }
  // WebP: RIFF · WEBP + VP8 (lossy) · VP8L (lossless) · VP8X (확장)
  if (b.length >= 30 && ascii(0, "RIFF") && ascii(8, "WEBP")) {
    if (ascii(12, "VP8 ")) return { format: "webp", width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff }
    if (ascii(12, "VP8L")) {
      const [b1, b2, b3, b4] = [b[21]!, b[22]!, b[23]!, b[24]!]
      return { format: "webp", width: 1 + (b1 | ((b2 & 0x3f) << 8)), height: 1 + ((b2 >> 6) | (b3 << 2) | ((b4 & 0x0f) << 10)) }
    }
    if (ascii(12, "VP8X")) return { format: "webp", width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) }
  }
  return undefined
}
