import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { CliWriter } from "./io.ts"

/**
 * CLI 의 결과 콘텐츠 (spec §4): MCP content 블록 중 image · audio = 파일 저장 + stderr 1줄, resource_link = stderr 1줄.
 * 로컬 (mext run · 로컬 bin) · 원격 (고객 CLI · mext run --url) 공용. 서버 코드 · Zod 를 import 하지 않는다 (고객 CLI 번들)
 */

export interface SaveContentOptions {
  /** 정식 명령어 ID (파일 이름 접두) */
  command: string
  /** 실행 파일 이름. 폴더 환경변수 = <BIN>_MEDIA_DIR (mext run = MEXT_MEDIA_DIR) */
  bin: string
  env: Record<string, string | undefined>
  /** 상대 경로 <BIN>_MEDIA_DIR 의 기준 */
  cwd: string
  stderr: CliWriter
}

/** content 블록 (값 text 제외) 처리. 저장 파일 경로 목록 (순서 = 블록 순서) */
export function saveContent(blocks: readonly unknown[], options: SaveContentOptions): string[] {
  const saved: string[] = []
  let dir: string | undefined
  for (const block of blocks) {
    if (!isRecord(block)) continue
    if (block.type === "resource_link" && typeof block.uri === "string") {
      const name = typeof block.name === "string" && block.name !== "" ? ` (${block.name})` : ""
      options.stderr.write(`resource ${block.uri}${name}\n`)
      continue
    }
    if ((block.type !== "image" && block.type !== "audio") || typeof block.data !== "string" || typeof block.mimeType !== "string") continue
    dir ??= mediaDir(options)
    const bytes = Buffer.from(block.data, "base64")
    const file = join(dir, `${safeName(options.command)}-${saved.length + 1}.${extensionOf(block.mimeType)}`)
    writeFileSync(file, bytes)
    saved.push(file)
    options.stderr.write(`saved ${block.mimeType} (${formatSize(bytes.byteLength)}) → ${file}\n`)
  }
  return saved
}

/** <BIN>_MEDIA_DIR (없으면 만든다) 또는 실행마다 새 임시 폴더 */
function mediaDir(options: SaveContentOptions): string {
  const configured = options.env[`${options.bin.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_MEDIA_DIR`]
  if (configured !== undefined && configured !== "") {
    const dir = resolve(options.cwd, configured)
    mkdirSync(dir, { recursive: true })
    return dir
  }
  return mkdtempSync(join(tmpdir(), `${safeName(options.bin)}-media-`))
}

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/ogg": "ogg",
  "audio/webm": "webm",
  "audio/flac": "flac",
  "audio/aac": "aac",
  "audio/mp4": "m4a",
}

/** mimeType → 확장자. 표에 없으면 subtype (영숫자만), 그것도 없으면 bin */
export function extensionOf(mimeType: string): string {
  const base = mimeType.split(";")[0]!.trim().toLowerCase()
  const known = EXTENSIONS[base]
  if (known !== undefined) return known
  const subtype = (base.split("/")[1] ?? "").replace(/[^a-z0-9]/g, "")
  return subtype === "" ? "bin" : subtype
}

function safeName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_")
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
