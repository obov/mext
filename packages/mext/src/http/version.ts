import { existsSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import * as z from "zod"
import { MextBuildError, type BuildIssue } from "../errors.ts"
import { importModuleDefaults, walkModuleFiles } from "../module-files.ts"
import type { JsonSchema, Registry } from "../registry.ts"
import type { ResolvedApi } from "./config.ts"
import { commandHttpProblem, normalizeHttp, versionNumber, VERSION_NAME, type CommandHttp } from "./definition.ts"

/**
 * 변환 파일 (specs/http.md §7). {versionsDir}/<ver>/<명령어 경로>.ts = 그 버전 모양 ↔ 바로 다음 활성 버전 모양.
 * input · up (요청) 과 output · down (응답) 은 짝. http = 그 버전 경로가 다음 버전과 다를 때 (키마다 덮어쓴다)
 */

/** 변환 파일의 http: since · until 없음 (버전 범위는 명령어의 http) */
export type VersionHttp = Omit<CommandHttp, "since" | "until">

/** 오류 응답 본문의 error ({ code, message, ...details }) */
export type ErrorBody = { code: string; message: string } & Record<string, unknown>

export interface VersionDefinitionInput<I extends z.ZodObject = z.ZodObject, O extends z.ZodType = z.ZodType> {
  /** 이 버전의 입력 (검증 · OpenAPI · 타입). up 과 짝 */
  input?: I
  /** 이 버전의 출력. down 과 짝 */
  output?: O
  /** 이 버전 입력 → 다음 버전 입력 */
  up?: (input: z.output<I>) => unknown
  /** 다음 버전 출력 → 이 버전 출력 */
  down?: (output: any) => z.input<O> | Promise<z.input<O>>
  /** 이 버전의 경로가 다음 버전과 다를 때 (method · path · errors 키마다 덮어쓴다) */
  http?: VersionHttp
  /** 다음 버전 오류 본문 → 이 버전 (CommandError 만) */
  downError?: (error: ErrorBody) => ErrorBody
}

export const VERSION_FILE: unique symbol = Symbol.for("@obov/mext/version") as never

/** I · O = 변환 파일의 input · output 스키마 타입 (생략 = 제약 그대로, VersionTypes 가 다음 버전 타입으로 판정) */
export interface VersionDefinition<I extends z.ZodObject = z.ZodObject, O extends z.ZodType = z.ZodType> {
  readonly [VERSION_FILE]: true
  readonly input?: I
  readonly output?: O
  readonly up?: (input: unknown) => unknown
  readonly down?: (output: unknown) => unknown
  readonly http?: Readonly<VersionHttp>
  readonly downError?: (error: ErrorBody) => ErrorBody
}

const KEYS = ["input", "output", "up", "down", "http", "downError"]

/** 변환 파일 정의. 형식 오류 = TypeError (모듈 로드 시) */
export function defineVersion<I extends z.ZodObject, O extends z.ZodType>(definition: VersionDefinitionInput<I, O>): VersionDefinition<I, O> {
  const d = definition as Record<string, unknown>
  if (typeof d !== "object" || d === null) throw new TypeError("defineVersion: definition must be an object")
  const unknown = Object.keys(d).filter((k) => !KEYS.includes(k))
  if (unknown.length > 0) throw new TypeError(`defineVersion: unknown key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`)
  if (d.input !== undefined && !isObjectSchema(d.input)) throw new TypeError("defineVersion: input must be a top-level z.object schema")
  if (d.output !== undefined && !isSchema(d.output)) throw new TypeError("defineVersion: output must be a Zod schema")
  for (const key of ["up", "down", "downError"]) {
    if (d[key] !== undefined && typeof d[key] !== "function") throw new TypeError(`defineVersion: ${key} must be a function`)
  }
  if ((d.input === undefined) !== (d.up === undefined)) throw new TypeError("defineVersion: input and up go together (the request shape differs)")
  if ((d.output === undefined) !== (d.down === undefined)) throw new TypeError("defineVersion: output and down go together (the response shape differs)")
  if (d.http !== undefined) {
    if (typeof d.http !== "object" || d.http === null || Array.isArray(d.http)) throw new TypeError("defineVersion: http must be an object ({ method, path, errors })")
    const extra = Object.keys(d.http).filter((k) => k === "since" || k === "until")
    if (extra.length > 0) throw new TypeError(`defineVersion: http.${extra[0]} belongs to the command (defineCommand http)`)
    const problem = commandHttpProblem(d.http)
    if (problem !== undefined) throw new TypeError(`defineVersion: ${problem}`)
  }
  if (KEYS.every((k) => d[k] === undefined)) throw new TypeError("defineVersion: nothing differs from the next version (delete the file)")
  return Object.freeze({
    [VERSION_FILE]: true as const,
    ...(d.input !== undefined ? { input: d.input as z.ZodObject } : {}),
    ...(d.output !== undefined ? { output: d.output as z.ZodType } : {}),
    ...(d.up !== undefined ? { up: d.up as (input: unknown) => unknown } : {}),
    ...(d.down !== undefined ? { down: d.down as (output: unknown) => unknown } : {}),
    ...(d.http !== undefined ? { http: normalizeHttp(d.http as CommandHttp) as Readonly<VersionHttp> } : {}),
    ...(d.downError !== undefined ? { downError: d.downError as (error: ErrorBody) => ErrorBody } : {}),
  }) as VersionDefinition<I, O>
}

export function isVersionDefinition(value: unknown): value is VersionDefinition {
  return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[VERSION_FILE] === true
}

/** 변환 파일 1개의 메타데이터 (모듈 import 전에도 있는 값) + 지연 import */
export interface VersionFileEntry {
  version: string
  /** 정식 명령어 ID */
  command: string
  /** versionsDir 기준 상대 경로 (posix, "v1/users/get.ts") */
  file?: string
  http?: Readonly<VersionHttp>
  inputSchema?: JsonSchema
  outputSchema?: JsonSchema
  load(): Promise<VersionDefinition>
}

/** 변환 파일 스캔 결과 (mext build · dev · serve · openapi 공통) */
export interface VersionFileScan {
  entries: VersionFileEntry[]
  /** 소스 기준 정의 (빌드 번들 입력) */
  sources: { entry: VersionFileEntry; path: string }[]
  issues: BuildIssue[]
  /** retired 버전 폴더 (지워도 된다) */
  warnings: string[]
}

/**
 * {versionsDir}/<ver>/** 스캔 · import · 검사. 폴더 없음 = 변환 파일 없음. `_` 접두 = 버전 폴더 아님 (_snapshot).
 * 오류: 설정에 없는 버전 · current 폴더 · 없는 명령어 · http: false 명령어 · since 이전 · until 이후 · 스키마 변환 불가. retired 폴더 = 경고 (import 안 함)
 */
export async function collectVersionFiles(dir: string, registry: Registry, api: ResolvedApi): Promise<VersionFileScan> {
  const root = resolve(dir)
  const label = dir.split(/[\\/]/).pop() ?? "versions"
  const scan: VersionFileScan = { entries: [], sources: [], issues: [], warnings: [] }
  const folders = existsSync(root)
    ? readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith("_") && !e.name.startsWith("."))
        .map((e) => e.name)
        .sort()
    : []
  for (const name of folders) {
    const where = `${label}/${name}`
    const version = api.versions.find((v) => v.name === name)
    if (!VERSION_NAME.test(name) || !version) {
      scan.issues.push({ code: "INVALID_VERSION_FILE", message: `${where}/ is not a version in api.versions`, file: where })
      continue
    }
    if (version.status === "current") {
      scan.issues.push({ code: "INVALID_VERSION_FILE", message: `${where}/: ${name} is the current version (commands/ is its shape)`, file: where })
      continue
    }
    if (version.status === "retired") {
      scan.warnings.push(`${where}/: ${name} is retired; its version files are not used and can be deleted`)
      continue
    }
    const walked = walkModuleFiles(resolve(root, name), where)
    scan.issues.push(...walked.issues)
    const { modules, issues } = await importModuleDefaults(resolve(root, name), walked.files, where, isVersionDefinition, "INVALID_VERSION_FILE", "defineVersion")
    scan.issues.push(...issues)
    for (const mod of modules) {
      const segments = mod.segments.at(-1) === "index" ? mod.segments.slice(0, -1) : mod.segments
      const command = segments.join(".")
      const file = `${name}/${mod.file}`
      const fail = (message: string, code: BuildIssue["code"] = "INVALID_VERSION_FILE"): void => {
        scan.issues.push({ code, message, file: `${label}/${file}`, id: command })
      }
      const entry = registry.commands.get(command)
      if (!entry) {
        fail(`${command} is not a command (version files mirror commands/ paths)`)
        continue
      }
      const http = entry.command.http
      if (http === false) {
        fail(`${command} has http: false (no HTTP API path in any version)`)
        continue
      }
      const n = versionNumber(name)!
      if ((http?.since !== undefined && n < versionNumber(http.since)!) || (http?.until !== undefined && n > versionNumber(http.until)!)) {
        fail(`${command} is not in ${name} (http.since ${http?.since ?? "-"} · until ${http?.until ?? "-"})`)
        continue
      }
      const def = mod.value
      let inputSchema: JsonSchema | undefined
      let outputSchema: JsonSchema | undefined
      try {
        inputSchema = def.input ? toJsonSchema(def.input, "input") : undefined
        outputSchema = def.output ? toJsonSchema(def.output, "output") : undefined
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error), "SCHEMA_UNREPRESENTABLE")
        continue
      }
      const loaded: VersionFileEntry = {
        version: name,
        command,
        file,
        ...(def.http ? { http: def.http } : {}),
        ...(inputSchema ? { inputSchema } : {}),
        ...(outputSchema ? { outputSchema } : {}),
        load: () => Promise.resolve(def),
      }
      scan.entries.push(loaded)
      scan.sources.push({ entry: loaded, path: resolve(root, name, mod.file) })
    }
  }
  return scan
}

/** collectVersionFiles 의 소스 실행 (mext dev · serve) 형: 문제 = MextBuildError. api 없음 = 없음 */
export async function loadVersionFiles(dir: string, registry: Registry, api: ResolvedApi | undefined): Promise<VersionFileEntry[]> {
  if (!api) return []
  const scan = await collectVersionFiles(dir, registry, api)
  if (scan.issues.length > 0) throw new MextBuildError(scan.issues)
  return scan.entries
}

function toJsonSchema(schema: z.ZodType, io: "input" | "output"): JsonSchema {
  return z.toJSONSchema(schema, { target: "draft-2020-12", io, unrepresentable: "throw" }) as JsonSchema
}

function isObjectSchema(value: unknown): value is z.ZodObject {
  const def = (value as { _zod?: { def?: { type?: unknown } } } | undefined)?._zod?.def
  return def?.type === "object" && typeof (value as { safeParseAsync?: unknown }).safeParseAsync === "function"
}

function isSchema(value: unknown): value is z.ZodType {
  return typeof (value as { safeParseAsync?: unknown } | undefined)?.safeParseAsync === "function"
}
