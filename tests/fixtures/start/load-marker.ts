import { appendFileSync } from "node:fs"

/**
 * 명령어 모듈 최상위에서 호출: import 된 모듈 기록 (lazy 로드 확인용 테스트 장치).
 * in-process = globalThis.__mextStartLoaded, 자식 프로세스 = MEXT_START_MARKER 파일에 한 줄
 */
export function markLoaded(id: string): void {
  const g = globalThis as { __mextStartLoaded?: string[] }
  ;(g.__mextStartLoaded ??= []).push(id)
  const file = process.env.MEXT_START_MARKER
  if (file) appendFileSync(file, `${id}\n`)
}
