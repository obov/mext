import type { ProgressUpdate } from "../command.ts"
import { isMextError, MextBuildError, MextError } from "../errors.ts"
import { toKebab } from "./args.ts"
import { cliPath, table } from "./help.ts"

/** exit code (spec §5) */
export const EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  auth: 77,
  interrupted: 130,
} as const

/** 실행 중 SIGINT (ctx.signal abort) 를 나타내는 CLI 내부 오류 */
export class CliInterrupted extends Error {
  constructor() {
    super("Interrupted.")
    this.name = "CliInterrupted"
  }
}

/**
 * 오류 → exit code.
 * INVALID_ARGUMENT · UNKNOWN_COMMAND · INPUT_UNAVAILABLE = 2 · UNAUTHENTICATED · PERMISSION_DENIED = 77 · SIGINT = 130 · 그 외 = 1
 */
export function exitCodeOf(error: unknown): number {
  if (error instanceof CliInterrupted) return EXIT.interrupted
  if (error instanceof MextError) {
    switch (error.code) {
      case "INVALID_ARGUMENT":
      case "UNKNOWN_COMMAND":
      case "INPUT_UNAVAILABLE":
        return EXIT.usage
      case "UNAUTHENTICATED":
      case "PERMISSION_DENIED":
        return EXIT.auth
    }
  }
  return EXIT.error
}

/**
 * --json 오류 본문. MextError = toJSON(), 빌드 오류 = BUILD_ERROR + issues,
 * SIGINT = INTERRUPTED, 핸들러 예외 = EXECUTION_ERROR
 */
export function errorJson(error: unknown): Record<string, unknown> {
  if (error instanceof MextError) return error.toJSON()
  if (error instanceof MextBuildError) return { code: "BUILD_ERROR", message: error.message, issues: error.issues }
  if (error instanceof CliInterrupted) return { code: "INTERRUPTED", message: error.message }
  return { code: "EXECUTION_ERROR", message: error instanceof Error ? error.message : String(error) }
}

/** 사람용 오류 텍스트 (끝 줄바꿈 포함) */
export function formatError(error: unknown, prog: string): string {
  const lines: string[] = []
  if (isMextError(error, "INVALID_ARGUMENT")) {
    const d = error.details
    lines.push(d.command === "" ? "error: invalid arguments" : `error: invalid arguments for ${cliPath(d.command)}`)
    const rows = d.issues.map((i) => {
      if (i.path === "") return [i.message]
      return [flagOf(i.path), d.missing_fields.includes(i.path) ? "required" : i.message]
    })
    lines.push(...table(rows.filter((r) => r.length === 2)).map((l) => `  ${l}`))
    lines.push(...rows.filter((r) => r.length === 1).map((r) => `  ${r[0]}`))
    if (d.command !== "") lines.push(`Run "${prog} ${cliPath(d.command)} --help" for usage.`)
  } else if (isMextError(error, "UNKNOWN_COMMAND")) {
    const d = error.details
    if (d.command === "") lines.push("error: no command given")
    else if (error.message.startsWith("Unknown command")) lines.push(`error: unknown command "${cliPath(d.command)}"`)
    else lines.push(`error: ${error.message}`)
    if (d.suggested.length > 0) lines.push(`Did you mean: ${d.suggested.map((s) => `${prog} ${cliPath(s)}`).join(", ")}?`)
    lines.push(`Run "${usageCommand(prog, d.usage)}" for available commands.`)
  } else if (isMextError(error, "PERMISSION_DENIED")) {
    const d = error.details
    lines.push(`error: ${error.message}`)
    lines.push(`  required scopes: ${d.required_scopes.join(", ") || "(none)"}`)
    lines.push(`  held scopes: ${d.held_scopes.join(", ") || "(none)"}`)
  } else if (isMextError(error, "UNAUTHENTICATED")) {
    lines.push(`error: ${error.message}`)
    if (error.details.login !== undefined) lines.push(`Run "${error.details.login}" to log in.`)
  } else if (isMextError(error, "INPUT_UNAVAILABLE")) {
    lines.push(`error: ${error.message}`)
  } else if (error instanceof Error) {
    lines.push(`error: ${error.message}`)
  } else {
    lines.push(`error: ${String(error)}`)
  }
  return `${lines.join("\n")}\n`
}

/** "help" → "mext run help" · "help users" → "mext run users --help" */
function usageCommand(prog: string, usage: string): string {
  const target = usage.replace(/^help\s*/, "")
  return target === "" ? `${prog} help` : `${prog} ${cliPath(target)} --help`
}

/** 입력 경로 → 플래그 표기 ("filter.minAge" → "--filter.min-age") */
function flagOf(path: string): string {
  return `--${path
    .split(".")
    .map((s) => (/^\d+$/.test(s) ? s : toKebab(s)))
    .join(".")}`
}

/**
 * 사람용 결과 텍스트 (끝 줄바꿈 포함, undefined = 빈 문자열).
 * 문자열 = 그대로 · 원시 값 = String · 객체 배열 = 표 · 원시 배열 = 줄마다 · 객체 = 키 값 정렬. 중첩 값은 JSON 한 줄
 */
export function formatResult(value: unknown): string {
  if (value === undefined) return ""
  if (value === null) return "null\n"
  if (typeof value === "string") return value.endsWith("\n") ? value : `${value}\n`
  if (Array.isArray(value)) {
    if (value.length === 0) return "(empty)\n"
    if (value.every(isRecord)) {
      const columns: string[] = []
      for (const row of value) for (const k of Object.keys(row)) if (!columns.includes(k)) columns.push(k)
      return lines(table([columns, ...value.map((row) => columns.map((c) => cell(row[c])))]))
    }
    return lines(value.map(cell))
  }
  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined)
    if (entries.length === 0) return "(empty)\n"
    return lines(table(entries.map(([k, v]) => [k, cell(v)])))
  }
  return `${cell(value)}\n`
}

/** --json 결과 */
export function formatJson(value: unknown): string {
  return `${JSON.stringify(value === undefined ? null : value, null, 2)}\n`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date)
}

function cell(value: unknown): string {
  if (value === undefined || value === null) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value)
  if (value instanceof Date) return value.toISOString()
  return JSON.stringify(value) ?? ""
}

function lines(list: string[]): string {
  return `${list.join("\n")}\n`
}

/** ctx.progress → stderr 한 줄 */
export function formatProgress(update: ProgressUpdate): string {
  const head = update.total !== undefined ? `[${update.progress}/${update.total}]` : `[${update.progress}]`
  return `${update.message ? `${head} ${update.message}` : head}\n`
}
