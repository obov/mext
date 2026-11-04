import { basename } from "node:path"
import type { MextApp } from "./command.ts"
import { MextBuildError, type BuildIssue } from "./errors.ts"
import { importModuleDefaults, walkModuleFiles } from "./module-files.ts"
import type { Principal } from "./principal.ts"

/**
 * MCP 자원 (§12.3). resources/**\/*.ts 파일 하나 = defineResource 하나. 식별자 = uri (고정 URI 또는 RFC 6570 level 1 템플릿).
 * MCP 전용 (CLI 노출 없음). 실행 어댑터 = mcp/resources.ts
 */

/** read · list 의 ctx. ask · progress 없음 */
export interface ResourceContext {
  principal: Principal
  signal: AbortSignal
  app: MextApp
}

/** complete 의 ctx. arguments = 이미 정한 다른 템플릿 변수 */
export interface ResourceCompleteContext extends ResourceContext {
  arguments: Record<string, string>
}

/** completion/complete 후보 (§12.3 completion) */
export type ResourceCompleter = (value: string, ctx: ResourceCompleteContext) => readonly string[] | Promise<readonly string[]>

/** list 결과 항목 (resources/list 의 Resource). title · description · mimeType 생략 = 자원 정의의 값 */
export interface ResourceListItem {
  uri: string
  name: string
  title?: string
  description?: string
  mimeType?: string
  size?: number
}

type TemplateVariable<S extends string> = S extends `${string}{${infer V}}${infer Rest}` ? V | TemplateVariable<Rest> : never

/** 템플릿 변수 → 값 (고정 URI = {}) */
export type ResourceVariables<U extends string> = string extends U ? Record<string, string> : { [K in TemplateVariable<U>]: string }

export interface ResourceDefinition<U extends string> {
  /** 고정 URI 또는 RFC 6570 level 1 템플릿 ({var}) */
  uri: U
  title?: string
  /** 필수. resources/list · templates/list 설명 */
  description: string
  /** read 반환이 string · Uint8Array 일 때의 mimeType. 그 외 (JSON) 기본 application/json */
  mimeType?: string
  /** 읽기에 필요한 scopes. 전부 보유해야 목록 · 읽기 */
  scopes?: readonly string[]
  /** resourceSubscriptions 대상 (§12.5) */
  subscribe?: boolean
  /** 템플릿 전용. 구체 URI 목록 → resources/list */
  list?: (ctx: ResourceContext) => readonly ResourceListItem[] | Promise<readonly ResourceListItem[]>
  /** 템플릿 전용. 변수별 completion/complete */
  complete?: { [K in TemplateVariable<U>]?: ResourceCompleter }
  /** string = text · Uint8Array = blob · 그 외 = JSON text */
  read(variables: ResourceVariables<U>, ctx: ResourceContext): unknown
}

export const RESOURCE: unique symbol = Symbol.for("@obov/mext/resource") as never

export interface Resource<U extends string = string> {
  readonly [RESOURCE]: true
  readonly uri: U
  readonly title: string | undefined
  readonly description: string
  readonly mimeType: string | undefined
  readonly scopes: readonly string[]
  readonly subscribe: boolean
  readonly list: ((ctx: ResourceContext) => readonly ResourceListItem[] | Promise<readonly ResourceListItem[]>) | undefined
  readonly complete: Readonly<Record<string, ResourceCompleter>>
  read(variables: ResourceVariables<U>, ctx: ResourceContext): unknown
}

export function defineResource<const U extends string>(definition: ResourceDefinition<U>): Resource<U> {
  const d = definition as Partial<ResourceDefinition<U>>
  const fail = (message: string): never => {
    throw new TypeError(`defineResource: ${message}`)
  }
  if (typeof d.uri !== "string") fail("uri must be a string")
  let template: UriTemplatePattern | undefined
  try {
    template = parseUriTemplate(d.uri!)
  } catch (error) {
    fail((error as Error).message)
  }
  if (typeof d.description !== "string" || d.description.trim() === "") fail("description must be a non-empty string")
  if (typeof d.read !== "function") fail("read must be a function")
  if (d.title !== undefined && typeof d.title !== "string") fail("title must be a string")
  if (d.mimeType !== undefined && (typeof d.mimeType !== "string" || d.mimeType === "")) fail("mimeType must be a non-empty string")
  if (d.scopes !== undefined && (!Array.isArray(d.scopes) || d.scopes.some((s) => typeof s !== "string"))) {
    fail("scopes must be an array of strings")
  }
  if (d.subscribe !== undefined && typeof d.subscribe !== "boolean") fail("subscribe must be a boolean")
  if (d.list !== undefined) {
    if (typeof d.list !== "function") fail("list must be a function")
    if (!template) fail(`list applies to URI templates only (${d.uri} has no {variable})`)
  }
  const complete: Record<string, ResourceCompleter> = {}
  if (d.complete !== undefined) {
    if (typeof d.complete !== "object" || d.complete === null || Array.isArray(d.complete)) fail("complete must be an object")
    for (const [key, fn] of Object.entries(d.complete as Record<string, unknown>)) {
      if (!template?.variables.includes(key)) fail(`complete.${key}: ${d.uri} has no {${key}} variable`)
      if (typeof fn !== "function") fail(`complete.${key} must be a function`)
      complete[key] = fn as ResourceCompleter
    }
  }
  const read = d.read!
  const list = d.list
  return Object.freeze({
    [RESOURCE]: true as const,
    uri: d.uri!,
    title: d.title,
    description: d.description!,
    mimeType: d.mimeType,
    scopes: Object.freeze([...(d.scopes ?? [])]),
    subscribe: d.subscribe === true,
    list: list ? (ctx: ResourceContext) => list.call(definition, ctx) : undefined,
    complete: Object.freeze(complete),
    read(variables: ResourceVariables<U>, ctx: ResourceContext) {
      return read.call(definition, variables, ctx)
    },
  })
}

export function isResource(value: unknown): value is Resource {
  return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[RESOURCE] === true
}

/* ---------------------------------------------------------------- URI 템플릿 (RFC 6570 level 1) */

export interface UriTemplatePattern {
  /** 등장 순 */
  readonly variables: readonly string[]
  /** 변수 밖 문자 수 (매칭 우선순위) */
  readonly literalLength: number
  /** 변수 이름을 지운 형태 ("users://{}/profile"). 같으면 같은 템플릿 (중복) */
  readonly key: string
  /** 매칭 = 변수 값 (percent-decode), 아니면 undefined. 변수 = 비어 있지 않은 "/" 없는 문자열 */
  match(uri: string): Record<string, string> | undefined
}

const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/
const VARNAME = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/

/**
 * uri 해석. 변수 없음 = undefined (고정 URI). 형식 오류 = TypeError
 * (scheme 없음 · 공백 · 짝 없는 중괄호 · level 2+ 연산자 · 잘못된 변수 이름 · 같은 변수 반복 · 변수 연속)
 */
export function parseUriTemplate(uri: string): UriTemplatePattern | undefined {
  if (!SCHEME.test(uri)) throw new TypeError(`uri must be an absolute URI with a scheme (got ${JSON.stringify(uri)})`)
  if (/\s/.test(uri)) throw new TypeError(`uri must not contain whitespace (got ${JSON.stringify(uri)})`)
  const literals: string[] = []
  const variables: string[] = []
  let rest = uri
  for (;;) {
    const open = rest.indexOf("{")
    const close = rest.indexOf("}")
    if (open < 0) {
      if (close >= 0) throw new TypeError(`unmatched "}" in ${uri}`)
      literals.push(rest)
      break
    }
    if (close >= 0 && close < open) throw new TypeError(`unmatched "}" in ${uri}`)
    const end = rest.indexOf("}", open)
    if (end < 0) throw new TypeError(`unmatched "{" in ${uri}`)
    const name = rest.slice(open + 1, end)
    if (name !== "" && "+#./;?&=,!@|".includes(name[0]!)) {
      throw new TypeError(`${uri}: only RFC 6570 level 1 templates ({var}) are supported (got {${name}})`)
    }
    if (!VARNAME.test(name)) throw new TypeError(`${uri}: invalid variable name {${name}}`)
    if (variables.includes(name)) throw new TypeError(`${uri}: variable {${name}} appears more than once`)
    const literal = rest.slice(0, open)
    if (variables.length > 0 && literal === "") throw new TypeError(`${uri}: adjacent variables need a literal between them`)
    literals.push(literal)
    variables.push(name)
    rest = rest.slice(end + 1)
  }
  if (variables.length === 0) return undefined
  const pattern = new RegExp(`^${literals.map(escapeRegExp).join("([^/]+)")}$`)
  return Object.freeze({
    variables: Object.freeze(variables),
    literalLength: literals.reduce((n, l) => n + l.length, 0),
    key: literals.join("{}"),
    match(candidate: string) {
      const m = pattern.exec(candidate)
      if (!m) return undefined
      const values: Record<string, string> = {}
      for (let i = 0; i < variables.length; i++) {
        try {
          values[variables[i]!] = decodeURIComponent(m[i + 1]!)
        } catch {
          return undefined
        }
      }
      return values
    },
  })
}

function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")
}

/* ---------------------------------------------------------------- 자원 집합 (Registry.resources) */

/**
 * 등록된 자원의 메타데이터 + 모듈 로더. eager (스캔) = load 가 정의 그대로, lazy (mext start) = 모듈 import (1회 캐시)
 */
export interface RegisteredResource {
  /** 고정 URI 또는 템플릿 원문 */
  uri: string
  /** 템플릿이면 해석 결과 */
  template: UriTemplatePattern | undefined
  title: string | undefined
  description: string
  mimeType: string | undefined
  scopes: readonly string[]
  subscribe: boolean
  /** list 정의 여부 */
  list: boolean
  /** complete 를 정의한 변수 (정렬) */
  complete: readonly string[]
  /** resourcesDir 기준 상대 경로 (posix) */
  file: string | undefined
  load(): Promise<Resource>
}

export interface ResourceSet {
  /** 고정 URI → 자원. uri 순 */
  readonly fixed: ReadonlyMap<string, RegisteredResource>
  /** 템플릿 자원. 매칭 순 (리터럴 문자 수 많은 순, 같으면 파일 경로 순) */
  readonly templates: readonly RegisteredResource[]
}

/** manifest 의 자원 (mext build). module 은 BuildManifestResource */
export interface ManifestResource {
  uri: string
  title?: string
  description: string
  mimeType?: string
  scopes: string[]
  subscribe: boolean
  list: boolean
  complete: string[]
  /** resourcesDir 기준 상대 경로 (posix) */
  file?: string
}

export interface ResourceInput {
  resource: Resource
  /** resourcesDir 기준 상대 경로 (posix). 스캔 결과에만 있음 */
  file?: string
}

export interface LazyResourceInput extends ManifestResource {
  /** 읽을 때 1회 호출 (결과 캐시, 실패는 다음 호출에서 재시도) */
  load: () => Promise<Resource>
}

/** 자원 목록 → ResourceSet. 중복 uri · 템플릿 = MextBuildError */
export function createResourceSet(inputs: readonly ResourceInput[]): ResourceSet {
  const { resources, issues } = collectResourceSet(inputs)
  if (issues.length > 0) throw new MextBuildError(issues)
  return resources
}

/**
 * createResourceSet 의 수집형 (mext build). 던지지 않는다. resources = 규칙을 통과한 자원만.
 * label = issue 의 file 접두 (resourcesDir 이름, "resources/users/profile.ts")
 */
export function collectResourceSet(
  inputs: readonly ResourceInput[],
  label?: string,
): { resources: ResourceSet; issues: BuildIssue[] } {
  const entries: RegisteredResource[] = []
  const issues: BuildIssue[] = []
  for (const { resource, file } of inputs) {
    if (!isResource(resource)) {
      issues.push({ code: "INVALID_RESOURCE", message: "not a defineResource result", ...issueFile(file, label) })
      continue
    }
    entries.push({
      ...metadata(describe(resource, file)),
      load: () => Promise.resolve(resource),
    })
  }
  return assemble(entries, issues, label)
}

/** manifest (mext build 산출) → ResourceSet. 모듈은 읽을 때 import */
export function createLazyResourceSet(inputs: readonly LazyResourceInput[]): ResourceSet {
  const entries = inputs.map((input): RegisteredResource => {
    const load = input.load
    let pending: Promise<Resource> | undefined
    return {
      ...metadata(input),
      load: () =>
        (pending ??= load().catch((error: unknown) => {
          pending = undefined
          throw error
        })),
    }
  })
  const { resources, issues } = assemble(entries, [])
  if (issues.length > 0) throw new MextBuildError(issues)
  return resources
}

/** 자원 메타데이터 (manifest) */
export function describeResource(entry: RegisteredResource): ManifestResource {
  const out: ManifestResource = {
    uri: entry.uri,
    description: entry.description,
    scopes: [...entry.scopes],
    subscribe: entry.subscribe,
    list: entry.list,
    complete: [...entry.complete],
  }
  if (entry.title !== undefined) out.title = entry.title
  if (entry.mimeType !== undefined) out.mimeType = entry.mimeType
  if (entry.file !== undefined) out.file = entry.file
  return out
}

/** 모든 자원 (고정 → 템플릿 매칭 순) */
export function resourceEntries(set: ResourceSet): RegisteredResource[] {
  return [...set.fixed.values(), ...set.templates]
}

/** read 매칭: 고정 URI 우선, 다음 템플릿 (매칭 순). 없으면 undefined */
export function matchResource(
  set: ResourceSet,
  uri: string,
): { entry: RegisteredResource; variables: Record<string, string> } | undefined {
  const fixed = set.fixed.get(uri)
  if (fixed) return { entry: fixed, variables: {} }
  for (const entry of set.templates) {
    const variables = entry.template!.match(uri)
    if (variables) return { entry, variables }
  }
  return undefined
}

function describe(resource: Resource, file: string | undefined): ManifestResource {
  return {
    uri: resource.uri,
    ...(resource.title !== undefined ? { title: resource.title } : {}),
    description: resource.description,
    ...(resource.mimeType !== undefined ? { mimeType: resource.mimeType } : {}),
    scopes: [...resource.scopes],
    subscribe: resource.subscribe,
    list: resource.list !== undefined,
    complete: Object.keys(resource.complete).sort(),
    ...(file !== undefined ? { file } : {}),
  }
}

function metadata(m: ManifestResource): Omit<RegisteredResource, "load"> {
  return {
    uri: m.uri,
    template: parseUriTemplate(m.uri),
    title: m.title,
    description: m.description,
    mimeType: m.mimeType,
    scopes: Object.freeze([...m.scopes]),
    subscribe: m.subscribe,
    list: m.list,
    complete: Object.freeze([...m.complete]),
    file: m.file,
  }
}

function assemble(
  entries: readonly RegisteredResource[],
  issues: BuildIssue[],
  label?: string,
): { resources: ResourceSet; issues: BuildIssue[] } {
  const fixed = new Map<string, RegisteredResource>()
  const byKey = new Map<string, RegisteredResource>()
  const templates: RegisteredResource[] = []
  for (const entry of entries) {
    const where = { id: entry.uri, ...issueFile(entry.file, label) }
    const prev = entry.template ? byKey.get(entry.template.key) : fixed.get(entry.uri)
    if (prev) {
      const what = entry.template ? `URI template (same as ${prev.uri})` : "URI"
      const other = prev.file === undefined ? prev.uri : (issueFile(prev.file, label).file ?? prev.file)
      issues.push({ code: "DUPLICATE_ID", message: `duplicate resource ${what}, also ${other}`, ...where })
      continue
    }
    if (entry.template) {
      byKey.set(entry.template.key, entry)
      templates.push(entry)
    } else fixed.set(entry.uri, entry)
  }
  templates.sort(
    (a, b) => b.template!.literalLength - a.template!.literalLength || compare(a.file ?? a.uri, b.file ?? b.uri),
  )
  const sortedFixed = new Map([...fixed].sort(([a], [b]) => compare(a, b)))
  return { resources: { fixed: sortedFixed, templates }, issues }
}

function issueFile(file: string | undefined, label: string | undefined): { file?: string } {
  if (file === undefined) return {}
  return { file: label === undefined ? file : `${label}/${file}` }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/* ---------------------------------------------------------------- 스캔 (resources/) */

/**
 * resources/ 스캔 (수집형, mext build). 폴더 없음 = 자원 없음 (issue 아님).
 * 파일 규칙 = §3 의 private · 제외 · kebab-case. 각 파일의 default export = defineResource
 */
export async function collectResources(dir: string): Promise<{ inputs: ResourceInput[]; issues: BuildIssue[] }> {
  const label = basename(dir)
  const walked = walkModuleFiles(dir, label)
  const { modules, issues } = await importModuleDefaults(dir, walked.files, label, isResource, "INVALID_RESOURCE", "defineResource")
  return { inputs: modules.map(({ file, value }) => ({ resource: value, file })), issues: [...walked.issues, ...issues] }
}

/** Registry 에 자원 집합 연결 (없으면 그대로) */
export function withResources<R extends object>(registry: R, resources: ResourceSet | undefined): R & { resources?: ResourceSet } {
  return resources ? { ...registry, resources } : registry
}

/** 개발 모드 런타임 스캔: resources/ → ResourceSet. 폴더 없음 · 자원 없음 = undefined (기능 없음). 규칙 위반 = MextBuildError */
export async function loadResourceSet(dir: string): Promise<ResourceSet | undefined> {
  const scanned = await collectResources(dir)
  const { resources, issues } = collectResourceSet(scanned.inputs, basename(dir))
  const all = [...scanned.issues, ...issues]
  if (all.length > 0) throw new MextBuildError(all)
  return resources.fixed.size + resources.templates.length > 0 ? resources : undefined
}
