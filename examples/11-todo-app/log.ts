/**
 * 실측 기록 (NDJSON). audit.ndjson = 명령어 호출 (mext 감사 이벤트), requests.ndjson = 호스트가 보낸 요청 (request-log.ts).
 * 위치 = TODO_LOG_DIR (기본 ./logs, git 제외). 토큰 원문 · 할 일 문장은 기록하지 않는다
 */
import { appendFile, mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"

export const LOG_DIR_ENV = "TODO_LOG_DIR"

export function logFile(name: "audit.ndjson" | "requests.ndjson"): string {
  return join(resolve(process.env[LOG_DIR_ENV] || "logs"), name)
}

/** 한 줄씩 순서대로 덧붙인다 (동시 호출도 줄이 섞이지 않게 체인). 폴더 = 첫 기록에서 만든다 */
export function ndjson(file: string): (record: unknown) => Promise<void> {
  let chain: Promise<void> | undefined
  return (record) => {
    const line = `${JSON.stringify(record)}\n`
    const previous = chain?.catch(() => {}) ?? mkdir(join(file, ".."), { recursive: true }).then(() => {})
    chain = previous.then(() => appendFile(file, line))
    return chain
  }
}

/** 사용자 문장 = 길이만 */
export function redactText(text: string): string {
  return `[${text.length} chars]`
}
