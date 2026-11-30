import { deflateRawSync } from "node:zlib"

/**
 * 결정적 ZIP 쓰기 (specs/extensions.md §5 "ZIP 형식"): 파일 항목만 (주어진 순서), deflate 가 작아질 때만 deflate · 아니면 저장,
 * 시각 1980-01-01 00:00 고정, UTF-8 이름 (플래그 11). 같은 입력 = 같은 바이트. ZIP64 없음 (4 GiB · 65,535 항목 미만)
 */
export function zipArchive(files: ReadonlyMap<string, Uint8Array>): Uint8Array {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [path, content] of files) {
    const name = Buffer.from(path, "utf8")
    const data = Buffer.from(content.buffer, content.byteOffset, content.byteLength)
    const deflated = deflateRawSync(data, { level: 9 })
    const stored = deflated.length >= data.length
    const body = stored ? data : deflated
    const crc = crc32(data)
    // 버전 20 · 플래그 UTF-8 · 방식 (0 저장 · 8 deflate) · 시각 0 · 날짜 1980-01-01
    const common = (b: Buffer, at: number): void => {
      b.writeUInt16LE(20, at)
      b.writeUInt16LE(0x0800, at + 2)
      b.writeUInt16LE(stored ? 0 : 8, at + 4)
      b.writeUInt16LE(0, at + 6)
      b.writeUInt16LE(0x0021, at + 8)
      b.writeUInt32LE(crc, at + 10)
      b.writeUInt32LE(body.length, at + 14)
      b.writeUInt32LE(data.length, at + 18)
      b.writeUInt16LE(name.length, at + 22)
      b.writeUInt16LE(0, at + 24)
    }
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    common(local, 4)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    // made by = unix (3) · 2.0, 외부 속성 = 일반 파일 0644
    central.writeUInt16LE(0x0314, 4)
    common(central, 6)
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, body)
    centrals.push(central, name)
    offset += local.length + name.length + body.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.size, 8)
  end.writeUInt16LE(files.size, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return new Uint8Array(Buffer.concat([...locals, directory, end]))
}

/** 업로드 ZIP 압축 크기 상한 (archive_too_large "100 MB") */
export const ARCHIVE_MAX_BYTES = 100 * 1000 * 1000
const MAX_ENTRIES = 5000
const MAX_ENTRY_BYTES = 100 * 1024 * 1024
const MAX_TOTAL_BYTES = 512 * 1024 * 1024
const MAX_SEGMENTS = 20

/**
 * 업로드 규칙 사본 (submission-errors "ZIP structure and limit errors", specs/extensions.md §5 F3). 압축 크기는 ZIP 을 만든 뒤 따로 본다.
 * 경로 = plugin 루트 기준 posix (생성기가 이미 빈 단 · .. · 역슬래시를 막는다)
 */
export function archiveProblems(files: ReadonlyMap<string, Uint8Array>): string[] {
  const problems: string[] = []
  if (files.size > MAX_ENTRIES) problems.push(`${files.size} files (at most ${MAX_ENTRIES}: archive_too_many_entries)`)
  let total = 0
  const seen = new Map<string, string>()
  for (const [path, content] of files) {
    total += content.byteLength
    if (content.byteLength > MAX_ENTRY_BYTES) problems.push(`${path} is ${content.byteLength} bytes (at most 100 MiB: archive_member_too_large)`)
    if (path.trim() !== path) problems.push(`${JSON.stringify(path)} begins or ends with whitespace (archive_member_path_has_outer_whitespace)`)
    if (path.split("/").length > MAX_SEGMENTS) problems.push(`${path} has more than ${MAX_SEGMENTS} path segments (archive_member_path_too_deep)`)
    const key = path.normalize("NFC").toLowerCase()
    const other = seen.get(key)
    if (other !== undefined) problems.push(`${path} and ${other} are the same path after case and Unicode normalization (archive_member_path_normalization_collision)`)
    else seen.set(key, path)
  }
  if (total > MAX_TOTAL_BYTES) problems.push(`${total} bytes extracted (at most 512 MiB: archive_uncompressed_too_large)`)
  return problems
}

let table: Uint32Array | undefined

/** CRC-32 (IEEE 802.3, ZIP) */
export function crc32(data: Uint8Array): number {
  if (table === undefined) {
    table = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      table[n] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (const byte of data) crc = table[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
