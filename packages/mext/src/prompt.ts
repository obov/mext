import { basename } from "node:path"
import type { PromptMessage as McpPromptMessage } from "@modelcontextprotocol/server"
import * as z from "zod"
import type { MextApp } from "./command.ts"
import { MextBuildError, type BuildIssue } from "./errors.ts"
import { importModuleDefaults, walkModuleFiles } from "./module-files.ts"
import type { Principal } from "./principal.ts"
import type { JsonSchema } from "./registry.ts"

/**
 * MCP 프롬프트 (§12.3). prompts/**\/*.ts 파일 하나 = definePrompt 하나. 이름 = 점 구분 경로 (prompts/github/review.ts → github.review).
 * MCP 전용 (CLI 노출 없음). 실행 어댑터 = mcp/prompts.ts
 */

/** render 의 ctx. ask · progress 없음 */
export interface PromptContext {
  principal: Principal
  signal: AbortSignal
  app: MextApp
}

/** complete 의 ctx. arguments = 이미 정한 다른 인자 */
export interface PromptCompleteContext extends PromptContext {
  arguments: Record<string, string>
}

/** completion/complete 후보 (§12.3 completion) */
export type PromptCompleter = (value: string, ctx: PromptCompleteContext) => readonly string[] | Promise<readonly string[]>

/** MCP PromptMessage (prompts/get 결과 messages 항목: role · content = text · image · audio · resource_link · resource) */
export type PromptMessage = McpPromptMessage

/** render 반환. string = user 메시지 1개, 배열 = 그대로 */
export type PromptResult = string | readonly PromptMessage[]

/** prompts/list 의 arguments 항목 */
export interface PromptArgument {
  name: string
  description?: string
  required: boolean
}

export type PromptArgs = z.ZodObject

type ArgKey<A extends PromptArgs> = keyof z.input<A> & string

export interface PromptDefinition<A extends PromptArgs = PromptArgs> {
  title?: string
  /** 필수. prompts/list 설명 */
  description: string
  /** 선택. 문자열 필드만 (그 외 = 빌드 오류). .describe() = 인자 설명 */
  args?: A
  /** 인자별 completion/complete */
  complete?: { [K in ArgKey<A>]?: PromptCompleter }
  /** prompts/get · completion 에 필요한 scopes. 전부 보유해야 실행 */
  scopes?: readonly string[]
  render(args: z.output<A>, ctx: PromptContext): PromptResult | Promise<PromptResult>
}

export const PROMPT: unique symbol = Symbol.for("@obov/mext/prompt") as never

export interface Prompt<A extends PromptArgs = PromptArgs> {
  readonly [PROMPT]: true
  readonly title: string | undefined
  readonly description: string
  readonly args: A | undefined
  readonly scopes: readonly string[]
  readonly complete: Readonly<Record<string, PromptCompleter>>
  render(args: z.output<A>, ctx: PromptContext): PromptResult | Promise<PromptResult>
}

export function definePrompt<A extends PromptArgs = PromptArgs>(definition: PromptDefinition<A>): Prompt<A> {
  const d = definition as Partial<PromptDefinition<A>>
  const fail = (message: string): never => {
    throw new TypeError(`definePrompt: ${message}`)
  }
  if (typeof d.description !== "string" || d.description.trim() === "") fail("description must be a non-empty string")
  if (typeof d.render !== "function") fail("render must be a function")
  if (d.title !== undefined && typeof d.title !== "string") fail("title must be a string")
  if (d.args !== undefined && !isObjectSchema(d.args)) fail("args must be a top-level z.object schema")
  if (d.scopes !== undefined && (!Array.isArray(d.scopes) || d.scopes.some((s) => typeof s !== "string"))) {
    fail("scopes must be an array of strings")
  }
  const keys = d.args ? Object.keys(d.args.shape) : []
  const complete: Record<string, PromptCompleter> = {}
  if (d.complete !== undefined) {
    if (typeof d.complete !== "object" || d.complete === null || Array.isArray(d.complete)) fail("complete must be an object")
    for (const [key, fn] of Object.entries(d.complete as Record<string, unknown>)) {
      if (!keys.includes(key)) fail(`complete.${key}: args has no "${key}" field`)
      if (typeof fn !== "function") fail(`complete.${key} must be a function`)
      complete[key] = fn as PromptCompleter
    }
  }
  const render = d.render!
  return Object.freeze({
    [PROMPT]: true as const,
    title: d.title,
    description: d.description!,
    args: d.args,
    scopes: Object.freeze([...(d.scopes ?? [])]),
    complete: Object.freeze(complete),
    render(args: z.output<A>, ctx: PromptContext) {
      return render.call(definition, args, ctx)
    },
  })
}

export function isPrompt(value: unknown): value is Prompt {
  return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[PROMPT] === true
}

function isObjectSchema(value: unknown): value is PromptArgs {
  const def = (value as { _zod?: { def?: { type?: unknown } } } | undefined)?._zod?.def
  return def?.type === "object" && typeof (value as { safeParseAsync?: unknown }).safeParseAsync === "function"
}

/* ---------------------------------------------------------------- 프롬프트 집합 (Registry.prompts) */

/** 등록된 프롬프트의 메타데이터 + 모듈 로더. eager (스캔) = load 가 정의 그대로, lazy (mext start) = 모듈 import (1회 캐시) */
export interface RegisteredPrompt {
  /** 점 구분 경로 */
  name: string
  title: string | undefined
  description: string
  scopes: readonly string[]
  /** args 의 JSON Schema 2020-12 (io input). args 없음 = undefined */
  argsSchema: JsonSchema | undefined
  /** prompts/list arguments (argsSchema 에서) */
  arguments: readonly PromptArgument[]
  /** complete 를 정의한 인자 (정렬) */
  complete: readonly string[]
  /** promptsDir 기준 상대 경로 (posix) */
  file: string | undefined
  load(): Promise<Prompt>
}

/** 이름 → 프롬프트. 이름 순 */
export type PromptSet = ReadonlyMap<string, RegisteredPrompt>

/** manifest 의 프롬프트 (mext build). module 은 BuildManifestPrompt */
export interface ManifestPrompt {
  name: string
  title?: string
  description: string
  scopes: string[]
  /** args 의 JSON Schema 2020-12. args 없으면 생략 */
  argsSchema?: JsonSchema
  complete: string[]
  /** promptsDir 기준 상대 경로 (posix) */
  file?: string
}

export interface PromptInput {
  name: string
  prompt: Prompt
  /** promptsDir 기준 상대 경로 (posix). 스캔 결과에만 있음 */
  file?: string
}

export interface LazyPromptInput extends ManifestPrompt {
  /** get · complete 때 1회 호출 (결과 캐시, 실패는 다음 호출에서 재시도) */
  load: () => Promise<Prompt>
}

/** 프롬프트 목록 → PromptSet. 중복 이름 · 문자열 아닌 args = MextBuildError */
export function createPromptSet(inputs: readonly PromptInput[]): PromptSet {
  const { prompts, issues } = collectPromptSet(inputs)
  if (issues.length > 0) throw new MextBuildError(issues)
  return prompts
}

/**
 * createPromptSet 의 수집형 (mext build). 던지지 않는다. prompts = 규칙을 통과한 프롬프트만.
 * label = issue 의 file 접두 (promptsDir 이름, "prompts/github/review.ts")
 */
export function collectPromptSet(inputs: readonly PromptInput[], label?: string): { prompts: PromptSet; issues: BuildIssue[] } {
  const issues: BuildIssue[] = []
  const byName = new Map<string, RegisteredPrompt>()
  for (const { name, prompt, file } of inputs) {
    const where = { id: name, ...issueFile(file, label) }
    if (!isPrompt(prompt)) {
      issues.push({ code: "INVALID_PROMPT", message: "not a definePrompt result", ...where })
      continue
    }
    let argsSchema: JsonSchema | undefined
    try {
      argsSchema = prompt.args ? (z.toJSONSchema(prompt.args, { target: "draft-2020-12", io: "input", unrepresentable: "throw" }) as JsonSchema) : undefined
    } catch (error) {
      issues.push({ code: "SCHEMA_UNREPRESENTABLE", message: error instanceof Error ? error.message : String(error), ...where })
      continue
    }
    const nonString = nonStringArgs(argsSchema)
    if (nonString.length > 0) {
      issues.push({ code: "INVALID_PROMPT", message: `args must be string fields (not strings: ${nonString.join(", ")})`, ...where })
      continue
    }
    const prev = byName.get(name)
    if (prev) {
      const other = prev.file === undefined ? prev.name : (issueFile(prev.file, label).file ?? prev.file)
      issues.push({ code: "DUPLICATE_ID", message: `duplicate prompt name ${name}, also ${other}`, ...where })
      continue
    }
    byName.set(name, {
      ...metadata(describe(name, prompt, argsSchema, file)),
      load: () => Promise.resolve(prompt),
    })
  }
  return { prompts: sortByName(byName), issues }
}

/** manifest (mext build 산출) → PromptSet. 모듈은 get · complete 때 import */
export function createLazyPromptSet(inputs: readonly LazyPromptInput[]): PromptSet {
  const byName = new Map<string, RegisteredPrompt>()
  for (const input of inputs) {
    const load = input.load
    let pending: Promise<Prompt> | undefined
    byName.set(input.name, {
      ...metadata(input),
      load: () =>
        (pending ??= load().catch((error: unknown) => {
          pending = undefined
          throw error
        })),
    })
  }
  return sortByName(byName)
}

/** 프롬프트 메타데이터 (manifest) */
export function describePrompt(entry: RegisteredPrompt): ManifestPrompt {
  const out: ManifestPrompt = {
    name: entry.name,
    description: entry.description,
    scopes: [...entry.scopes],
    complete: [...entry.complete],
  }
  if (entry.title !== undefined) out.title = entry.title
  if (entry.argsSchema !== undefined) out.argsSchema = entry.argsSchema
  if (entry.file !== undefined) out.file = entry.file
  return out
}

/** args JSON Schema → prompts/list arguments (properties 순서 · description · required) */
export function promptArguments(schema: JsonSchema | undefined): PromptArgument[] {
  const properties = (schema?.properties ?? {}) as Record<string, { description?: unknown }>
  const required = new Set(Array.isArray(schema?.required) ? (schema.required as string[]) : [])
  return Object.entries(properties).map(([name, property]) => ({
    name,
    ...(typeof property.description === "string" ? { description: property.description } : {}),
    required: required.has(name),
  }))
}

/** 문자열이 아닌 args 필드 (JSON Schema type 이 "string" 아님) */
function nonStringArgs(schema: JsonSchema | undefined): string[] {
  const properties = (schema?.properties ?? {}) as Record<string, { type?: unknown }>
  return Object.entries(properties)
    .filter(([, property]) => property.type !== "string")
    .map(([name]) => name)
}

function describe(name: string, prompt: Prompt, argsSchema: JsonSchema | undefined, file: string | undefined): ManifestPrompt {
  return {
    name,
    ...(prompt.title !== undefined ? { title: prompt.title } : {}),
    description: prompt.description,
    scopes: [...prompt.scopes],
    ...(argsSchema !== undefined ? { argsSchema } : {}),
    complete: Object.keys(prompt.complete).sort(),
    ...(file !== undefined ? { file } : {}),
  }
}

function metadata(m: ManifestPrompt): Omit<RegisteredPrompt, "load"> {
  return {
    name: m.name,
    title: m.title,
    description: m.description,
    scopes: Object.freeze([...m.scopes]),
    argsSchema: m.argsSchema,
    arguments: Object.freeze(promptArguments(m.argsSchema)),
    complete: Object.freeze([...m.complete]),
    file: m.file,
  }
}

function sortByName(byName: ReadonlyMap<string, RegisteredPrompt>): PromptSet {
  return new Map([...byName].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

function issueFile(file: string | undefined, label: string | undefined): { file?: string } {
  if (file === undefined) return {}
  return { file: label === undefined ? file : `${label}/${file}` }
}

/* ---------------------------------------------------------------- 스캔 (prompts/) */

/**
 * prompts/ 스캔 (수집형, mext build). 폴더 없음 = 프롬프트 없음 (issue 아님).
 * 파일 규칙 = §3 의 private · 제외 · kebab-case. 이름 = 점 구분 경로, index.ts = 폴더 이름 (루트 index.ts = 이름 없음 오류).
 * 같은 이름 (x.ts + x/index.ts) = collectPromptSet 의 DUPLICATE_ID
 */
export async function collectPrompts(dir: string): Promise<{ inputs: PromptInput[]; issues: BuildIssue[] }> {
  const label = basename(dir)
  const walked = walkModuleFiles(dir, label)
  const issues = [...walked.issues]
  const files = walked.files.filter((f) => {
    if (f.segments.length === 1 && f.segments[0] === "index") {
      issues.push({ code: "INVALID_PROMPT", message: "index.ts at the prompts root has no name; name the file", file: `${label}/${f.file}` })
      return false
    }
    return true
  })
  const imported = await importModuleDefaults(dir, files, label, isPrompt, "INVALID_PROMPT", "definePrompt")
  return {
    inputs: imported.modules.map(({ file, segments, value }) => ({ name: promptName(segments), prompt: value, file })),
    issues: [...issues, ...imported.issues],
  }
}

/** 경로 세그먼트 → 이름. 끝 index = 폴더 이름 */
function promptName(segments: readonly string[]): string {
  const parts = segments.at(-1) === "index" ? segments.slice(0, -1) : segments
  return parts.join(".")
}

/** Registry 에 프롬프트 집합 연결 (없으면 그대로) */
export function withPrompts<R extends object>(registry: R, prompts: PromptSet | undefined): R & { prompts?: PromptSet } {
  return prompts ? { ...registry, prompts } : registry
}

/** 개발 모드 런타임 스캔: prompts/ → PromptSet. 폴더 없음 · 프롬프트 없음 = undefined (기능 없음). 규칙 위반 = MextBuildError */
export async function loadPromptSet(dir: string): Promise<PromptSet | undefined> {
  const scanned = await collectPrompts(dir)
  const { prompts, issues } = collectPromptSet(scanned.inputs, basename(dir))
  const all = [...scanned.issues, ...issues]
  if (all.length > 0) throw new MextBuildError(all)
  return prompts.size > 0 ? prompts : undefined
}
