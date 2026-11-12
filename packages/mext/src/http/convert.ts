import type { Command } from "../command.ts"
import { invalidArgument } from "../invoke.ts"
import type { ErrorBody, VersionFileEntry } from "./version.ts"

/**
 * 변환 체인 실행 (specs/http.md §7). files = 요청 버전 → current 사이의 변환 파일 (오름차순, 경로 표의 HttpPathEntry.files).
 * 요청 버전 입력 검증 실패 = INVALID_ARGUMENT (그 버전 스키마). up · down · downError 예외 · 변환 결과의 검증 실패 = VersionConversionError (500)
 */

/** 변환 파일 버그. 응답 = 500 EXECUTION_ERROR + onCommandError 보고 */
export class VersionConversionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "VersionConversionError"
  }
}

/** 요청 입력 → current 입력. 변환 파일에 input 이 없으면 그대로 */
export async function upChain(id: string, files: readonly VersionFileEntry[], command: Command, raw: unknown): Promise<unknown> {
  let value = raw
  let converted: string | undefined
  for (const file of files) {
    const def = await file.load()
    if (!def.input) continue
    const parsed = await def.input.safeParseAsync(value)
    if (!parsed.success) {
      if (converted === undefined) throw invalidArgument(id, value, parsed.error.issues, file.inputSchema ?? {}, [])
      throw new VersionConversionError(`${id}: ${converted} up returned input that does not match the ${file.version} input: ${summary(parsed.error.issues)}`)
    }
    value = await guard(() => def.up!(parsed.data), `${id}: ${file.version} up threw`)
    converted = file.version
  }
  if (converted !== undefined) {
    const parsed = await command.input.safeParseAsync(value)
    if (!parsed.success) {
      throw new VersionConversionError(`${id}: ${converted} up returned input that does not match the current input: ${summary(parsed.error.issues)}`)
    }
  }
  return value
}

/** current 출력 → 요청 버전 출력 (다음 버전 down → 그 버전 output 검증, 내림차순) */
export async function downChain(id: string, files: readonly VersionFileEntry[], value: unknown): Promise<unknown> {
  let out = value
  for (const file of [...files].reverse()) {
    const def = await file.load()
    if (!def.down || !def.output) continue
    const lowered = await guard(() => def.down!(out), `${id}: ${file.version} down threw`)
    const parsed = await def.output.safeParseAsync(lowered)
    if (!parsed.success) {
      throw new VersionConversionError(`${id}: ${file.version} down returned output that does not match the ${file.version} output: ${summary(parsed.error.issues)}`)
    }
    out = parsed.data
  }
  return out
}

/** CommandError 본문 → 요청 버전 본문 (downError 가 있는 파일만, 내림차순) */
export async function downErrorChain(id: string, files: readonly VersionFileEntry[], body: ErrorBody): Promise<ErrorBody> {
  let out = body
  for (const file of [...files].reverse()) {
    const def = await file.load()
    if (!def.downError) continue
    const lowered = await guard(() => def.downError!(out), `${id}: ${file.version} downError threw`)
    if (typeof lowered !== "object" || lowered === null || typeof lowered.code !== "string" || typeof lowered.message !== "string") {
      throw new VersionConversionError(`${id}: ${file.version} downError must return { code, message, … }`)
    }
    out = lowered
  }
  return out
}

async function guard<T>(fn: () => T | Promise<T>, message: string): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    throw new VersionConversionError(`${message}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

function summary(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string {
  return issues.map((i) => (i.path.length > 0 ? `${i.path.map(String).join(".")}: ${i.message}` : i.message)).join("; ")
}
