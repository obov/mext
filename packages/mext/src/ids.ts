/** 경로 세그먼트 · 별칭 규칙: kebab-case 만 */
export const SEGMENT_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/** 루트에 둘 수 없는 세그먼트 (help 탐색 · CLI help 와 충돌) */
export const RESERVED_ROOT_SEGMENTS: readonly string[] = ["help"]

export function isSegment(value: string): boolean {
  return SEGMENT_PATTERN.test(value)
}

export function parentNamespace(id: string): string {
  const i = id.lastIndexOf(".")
  return i === -1 ? "" : id.slice(0, i)
}
