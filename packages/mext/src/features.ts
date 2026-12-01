import * as z from "zod"
import type { Command } from "./command.ts"
import { MextBuildError, type BuildIssue } from "./errors.ts"
import type { PluginConfig } from "./plugin.ts"
import type { Registry } from "./registry.ts"
import { entrypointLabelWarnings } from "./entrypoint-labels.ts"
import { supportsUi, UI_EXTENSION, type CommandUi } from "./ui.ts"

/**
 * 기능 카탈로그 (specs/extensions.md §3). 기능 하나 = descriptor (defineFeature): 선언 스키마 · 출력 규칙 · 점검 · 모의 호스트.
 * 명령어 extensions · mext.config.ts plugin.extensions 의 검사 · 정규형 · 도구 _meta 출력 · 시험이 모두 여기서 파생된다
 */

export type FeatureStatus = "vendor" | "proposed" | "standard"
/** command = 명령어 파일 · plugin = mext.config.ts plugin.extensions · server = mcp.extensions (specs/extensions.md §2.4) */
export type FeatureScope = "command" | "plugin" | "server"

/** 표준 출력 namespace (specs/extensions.md §3.4) */
export const STANDARD_NAMESPACE = "mcp"

/**
 * defineCommand extensions (specs/extensions.md §2.1). namespace → key → 값. 내장 기능 = 값 타입.
 * 프로젝트 기능의 타입은 선언 병합으로 더한다 (declare module "@obov/mext" { interface CommandExtensions { … } })
 */
export interface CommandExtensions {
  [namespace: string]: Record<string, unknown> | undefined
}

/** validate 의 명령어 맥락 */
export interface FeatureCommandContext {
  /** 명령어 ID */
  id: string
  command: Command
  /** 형식 검사를 통과한 ui (정규형). 없음 = ui 없는 명령어 */
  ui?: Readonly<CommandUi>
}

/** tools/list 의 도구 하나 (checks · mockHost 입력). mext 서버가 아니어도 같은 모양 */
export interface FeatureTool {
  name: string
  inputSchema?: Record<string, unknown>
  annotations?: Record<string, unknown>
  _meta?: Record<string, unknown>
}

/** checks 맥락 (specs/extensions.md §3.1) */
export interface FeatureCheckContext {
  /** 점검에 쓴 클라이언트 capabilities */
  client?: Record<string, unknown>
  /** UI 자원 content item ({ uri, mimeType, text | blob, _meta }) */
  resource?: Record<string, unknown>
  /** 서버 capabilities (server/discover). scope server 기능의 점검 */
  server?: Record<string, unknown>
}

/** mockHost 맥락 */
export interface FeatureMockHostContext {
  /** 서버 capabilities (server/discover) */
  server?: Record<string, unknown>
}

/** 모의 호스트 동작 (specs/extensions.md §6 단계 3) */
export type MockHostAction =
  | { kind: "call"; label: string; arguments: Record<string, unknown> }
  | { kind: "hostContext"; label: string; context: Record<string, unknown> }
  /** structured settings 왕복 (read · update · read · 복원, specs/extensions.md §6) */
  | { kind: "settings"; label: string; readTool: string; updateTool: string }

/**
 * plugin 출력 (scope plugin, specs/extensions.md §5): manifest 병합 객체 · plugin 루트 파일.
 * 병합 위치 = target (openai = plugin.json extensions[<출력 namespace>] · claude = .claude-plugin/plugin.json 최상위)
 */
export interface PluginEmit {
  manifest?: Record<string, unknown>
  /** "./<경로>" → 내용 또는 { copy: 프로젝트 루트 기준 경로 } */
  files?: Record<string, string | Uint8Array | { copy: string }>
  /** 빌드 경고 */
  warnings?: string[]
}

export interface PluginEmitContext {
  /** 프로젝트 루트 */
  cwd: string
  /** mext.config.ts plugin (검사 통과 값) */
  plugin: PluginConfig
}

export interface FeatureEmitRule<V> {
  /** scope command. 도구 _meta 에 병합할 객체 */
  toolMeta?(value: V): Record<string, unknown>
  /** scope command. 그 명령어 UI 자원 content item 의 _meta 에 병합할 객체 (resources/read 응답만). ui.entry 가 있는 명령어만 */
  resourceMeta?(value: V): Record<string, unknown>
  /** toolMeta 를 받을 클라이언트가 선언해야 하는 extensions ID. 없음 = 모든 클라이언트 */
  requires?: readonly string[]
  /** scope plugin. plugin 묶음 출력 */
  plugin?(value: V, context: PluginEmitContext): PluginEmit
  /** plugin 규칙이 쓰이는 target. 기본 = 출력 namespace 의 target (com.openai → openai · com.anthropic → claude) */
  target?: string
  /** scope server. 서버 capabilities.extensions 에 병합할 { <capability 키>: 객체 } (2025 initialize = experimental 에도) */
  capability?(value: V): Record<string, Record<string, unknown>>
}

export interface FeatureAlias {
  /** 명령어 정의의 점 경로 (ui.<키>) */
  path: string
  deprecated?: boolean
}

export interface FeatureDefinition<V = unknown> {
  /** "<namespace>/<key>" = 선언 위치 extensions[namespace][key] */
  id: string
  scope: FeatureScope
  status: FeatureStatus
  /** 근거 문서 (https) */
  source?: string
  /** 선언 값 → 정규형 (JSON 값) */
  declare: z.ZodType<V>
  /** scope command. 명령어 맥락 검사. 문제 문자열 */
  validate?(value: V, context: FeatureCommandContext): string[]
  /** scope command. 다른 위치의 같은 선언 */
  aliases?: readonly FeatureAlias[]
  /** 출력 namespace → 규칙 */
  emit: Readonly<Record<string, FeatureEmitRule<V>>>
  /** tools/list 도구 1개 점검. 해당 없는 도구 = []. resource = 도구 _meta.ui.resourceUri 의 read content item (있을 때) */
  checks?(tool: FeatureTool, context?: FeatureCheckContext): string[]
  /** 모의 호스트 동작. 해당 없는 도구 = [] */
  mockHost?(tool: FeatureTool, context?: FeatureMockHostContext): MockHostAction[]
}

const FEATURE: unique symbol = Symbol.for("@obov/mext/feature") as never

export interface Feature<V = unknown> extends Readonly<FeatureDefinition<V>> {
  readonly [FEATURE]: true
  readonly namespace: string
  readonly key: string
}

/** 역도메인 namespace (점 1개 이상) */
const NAMESPACE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/
const KEY = /^[A-Za-z][A-Za-z0-9_-]*$/

export function defineFeature<V>(definition: FeatureDefinition<V>): Feature<V> {
  const d = definition as Partial<FeatureDefinition<V>>
  const fail = (message: string): never => {
    throw new TypeError(`defineFeature: ${message}`)
  }
  if (typeof d.id !== "string") fail("id must be a string (\"<namespace>/<key>\")")
  const slash = d.id!.indexOf("/")
  const namespace = d.id!.slice(0, slash)
  const key = d.id!.slice(slash + 1)
  if (slash < 0 || !NAMESPACE.test(namespace) || !KEY.test(key)) fail(`id "${d.id}" must be "<reverse-domain namespace>/<key>" (e.g. "com.openai/entrypoints")`)
  if (d.scope !== "command" && d.scope !== "plugin" && d.scope !== "server") fail(`${d.id}: scope must be "command", "plugin" or "server"`)
  if (d.status !== "vendor" && d.status !== "proposed" && d.status !== "standard") fail(`${d.id}: status must be "vendor", "proposed" or "standard"`)
  if (d.source !== undefined && (typeof d.source !== "string" || !d.source.startsWith("https://"))) fail(`${d.id}: source must be an https URL`)
  if (typeof (d.declare as { safeParse?: unknown } | undefined)?.safeParse !== "function") fail(`${d.id}: declare must be a Zod schema`)
  for (const name of ["validate", "checks", "mockHost"] as const) {
    if (d[name] !== undefined && typeof d[name] !== "function") fail(`${d.id}: ${name} must be a function`)
  }
  if (d.scope !== "command" && (d.validate !== undefined || d.aliases !== undefined)) fail(`${d.id}: validate · aliases are for scope "command"`)
  for (const alias of d.aliases ?? []) {
    if (typeof alias?.path !== "string" || !/^ui\.[A-Za-z][A-Za-z0-9]*$/.test(alias.path)) fail(`${d.id}: alias path must be "ui.<key>"`)
  }
  if (typeof d.emit !== "object" || d.emit === null || Array.isArray(d.emit)) fail(`${d.id}: emit must be an object ({ "<namespace>": rule })`)
  for (const [ns, rule] of Object.entries(d.emit!)) {
    if (ns !== STANDARD_NAMESPACE && !NAMESPACE.test(ns)) fail(`${d.id}: emit namespace "${ns}" must be "mcp" or a reverse-domain name`)
    if (typeof rule !== "object" || rule === null) fail(`${d.id}: emit["${ns}"] must be an object`)
    if (rule.toolMeta !== undefined && (typeof rule.toolMeta !== "function" || d.scope !== "command")) fail(`${d.id}: emit["${ns}"].toolMeta must be a function (scope "command")`)
    if (rule.resourceMeta !== undefined && (typeof rule.resourceMeta !== "function" || d.scope !== "command")) fail(`${d.id}: emit["${ns}"].resourceMeta must be a function (scope "command")`)
    if (rule.plugin !== undefined && (typeof rule.plugin !== "function" || d.scope !== "plugin")) fail(`${d.id}: emit["${ns}"].plugin must be a function (scope "plugin")`)
    if (rule.capability !== undefined && (typeof rule.capability !== "function" || d.scope !== "server")) fail(`${d.id}: emit["${ns}"].capability must be a function (scope "server")`)
    if (rule.requires !== undefined && (!Array.isArray(rule.requires) || !rule.requires.every((r) => typeof r === "string" && r !== ""))) {
      fail(`${d.id}: emit["${ns}"].requires must be an array of extension IDs`)
    }
  }
  return Object.freeze({ ...definition, namespace, key, [FEATURE]: true as const }) as Feature<V>
}

export function isFeature(value: unknown): value is Feature {
  return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[FEATURE] === true
}

/** extensions 정규형: namespace → key → 값 (둘 다 정렬) */
export type ExtensionValues = Record<string, Record<string, unknown>>

/**
 * 선언 검사 · 정규형 (specs/extensions.md §2): 모르는 namespace · key · scope 불일치 · declare 스키마.
 * where = 메시지 접두 (extensions · plugin.extensions). 빈 객체 = 없음
 */
export function declarationProblems(
  raw: unknown,
  scope: FeatureScope,
  catalog: ReadonlyMap<string, Feature>,
  where = "extensions",
): { problems: string[]; values: ExtensionValues } {
  const values: ExtensionValues = {}
  if (raw === undefined) return { problems: [], values }
  if (!isPlainObject(raw)) return { problems: [`${where} must be an object ({ "<namespace>": { <key>: value } })`], values }
  const problems: string[] = []
  const namespaces = new Set([...catalog.values()].map((f) => f.namespace))
  for (const ns of Object.keys(raw).sort()) {
    const block = raw[ns]
    if (!namespaces.has(ns)) {
      problems.push(`${where}: unknown namespace "${ns}" (add a feature with defineFeature in mext.config.ts features)`)
      continue
    }
    if (!isPlainObject(block)) {
      problems.push(`${where}["${ns}"] must be an object`)
      continue
    }
    for (const key of Object.keys(block).sort()) {
      const feature = catalog.get(`${ns}/${key}`)
      const at = `${where}["${ns}"].${key}`
      if (!feature) {
        problems.push(`${where}["${ns}"]: unknown key "${key}"`)
        continue
      }
      if (feature.scope !== scope) {
        problems.push(`${at} is a ${feature.scope} feature (${SCOPE_PLACES[feature.scope]})`)
        continue
      }
      const parsed = parseDeclaration(feature, block[key], at)
      if (parsed.problems.length > 0) problems.push(...parsed.problems)
      else (values[ns] ??= {})[key] = parsed.value
    }
  }
  return { problems, values }
}

/** scope 별 선언 위치 (scope 불일치 메시지) */
const SCOPE_PLACES: Readonly<Record<FeatureScope, string>> = {
  command: "defineCommand extensions",
  plugin: "mext.config.ts plugin.extensions",
  server: "mext.config.ts mcp.extensions",
}

/**
 * scope server 선언 (mcp.extensions, specs/extensions.md §2.4) → 정규형 · capability 병합.
 * 문제 = 설정 오류 메시지 (loadConfig 가 먼저 검사한다. mext start 의 묶인 config 도 같은 계산)
 */
export function serverFeatures(
  raw: unknown,
  catalog: ReadonlyMap<string, Feature>,
): { problems: string[]; values: ExtensionValues; capabilities: Record<string, Record<string, unknown>> } {
  const { problems, values } = declarationProblems(raw, "server", catalog, "mcp.extensions")
  const capabilities: Record<string, Record<string, unknown>> = {}
  const owner = new Map<string, string>()
  for (const [ns, block] of Object.entries(values)) {
    for (const [key, value] of Object.entries(block)) {
      const feature = catalog.get(`${ns}/${key}`)!
      for (const out of Object.keys(feature.emit).sort()) {
        for (const [cap, body] of Object.entries(feature.emit[out]!.capability?.(value) ?? {})) {
          const prev = owner.get(cap)
          if (prev !== undefined && prev !== feature.id) problems.push(`${feature.id}: capability "${cap}" is also written by ${prev}`)
          owner.set(cap, feature.id)
          capabilities[cap] = structuredClone(body)
        }
      }
    }
  }
  return { problems, values, capabilities }
}

function parseDeclaration(feature: Feature, value: unknown, at: string): { problems: string[]; value?: unknown } {
  const parsed = feature.declare.safeParse(value)
  if (!parsed.success) return { problems: parsed.error.issues.map((i) => `${[at, ...i.path.map(String)].join(".")}: ${i.message}`) }
  let json: unknown
  try {
    json = structuredClone(parsed.data)
  } catch {
    return { problems: [`${at}: the declared value must be JSON data`] }
  }
  return { problems: [], value: json }
}

/** _meta 출력 한 건 (manifest commands[].featureMeta) */
export interface FeatureMetaEntry {
  feature: string
  namespace: string
  meta: Record<string, unknown>
  requires?: string[]
  /** 출력 위치. 없음 = 도구 _meta, uiResource = UI 자원 content item _meta (specs/extensions.md §4) */
  on?: "uiResource"
}

/** 도구 _meta 출력만. 없으면 undefined */
export function toolFeatureMeta(entries: readonly FeatureMetaEntry[] | undefined): FeatureMetaEntry[] | undefined {
  const out = (entries ?? []).filter((e) => e.on === undefined)
  return out.length > 0 ? out : undefined
}

/** UI 자원 content item _meta 출력만. 없으면 undefined */
export function resourceFeatureMeta(entries: readonly FeatureMetaEntry[] | undefined): FeatureMetaEntry[] | undefined {
  const out = (entries ?? []).filter((e) => e.on === "uiResource")
  return out.length > 0 ? out : undefined
}

/** 명령어의 기능 선언 결과 (RegisteredCommand) */
export interface CommandFeatures {
  /** 정규형 (namespace · key 정렬). 별칭 선언 포함 */
  extensions?: ExtensionValues
  /** 도구 _meta 출력 (기능 id · 출력 namespace 순) */
  featureMeta?: FeatureMetaEntry[]
  /** 쓰인 deprecated 별칭 [경로, 기능 id] */
  deprecatedAliases?: [string, string][]
}

/** mext 예약 _meta 키 · 기능이 쓸 수 없는 _meta.ui 하위 키 (specs/extensions.md §4) */
const RESERVED_META_PREFIX = "dev.mext/"
const RESERVED_UI_KEYS = ["resourceUri", "visibility"]

/**
 * 명령어 하나의 기능 선언 (specs/extensions.md §2.1 · §4): 선언 검사 · 별칭 · validate · toolMeta 계산 · 병합 충돌.
 * 문제 = INVALID_EXTENSION 메시지
 */
export function commandFeatures(context: FeatureCommandContext, catalog: ReadonlyMap<string, Feature>): { problems: string[]; features: CommandFeatures } {
  const { problems, values } = declarationProblems(context.command.extensions, "command", catalog)
  const deprecatedAliases: [string, string][] = []
  const rawUi = context.command.ui
  for (const feature of catalog.values()) {
    if (feature.scope !== "command") continue
    for (const alias of feature.aliases ?? []) {
      const value = typeof rawUi === "object" && rawUi !== null ? (rawUi as Record<string, unknown>)[alias.path.slice(3)] : undefined
      if (value === undefined) continue
      const at = `extensions["${feature.namespace}"].${feature.key}`
      if (isPlainObject(context.command.extensions) && hasDeclared(context.command.extensions, feature)) {
        problems.push(`${alias.path} and ${at} declare the same thing; keep ${at}`)
        continue
      }
      const parsed = parseDeclaration(feature, value, alias.path)
      if (parsed.problems.length > 0) {
        problems.push(...parsed.problems)
        continue
      }
      ;(values[feature.namespace] ??= {})[feature.key] = parsed.value
      if (alias.deprecated) deprecatedAliases.push([alias.path, feature.id])
    }
  }
  if (problems.length > 0) return { problems, features: {} }
  const extensions = sortValues(values)
  const featureMeta: FeatureMetaEntry[] = []
  for (const [ns, block] of Object.entries(extensions)) {
    for (const [key, value] of Object.entries(block)) {
      const feature = catalog.get(`${ns}/${key}`)!
      const at = `extensions["${ns}"].${key}`
      for (const message of feature.validate?.(value, context) ?? []) problems.push(`${at}: ${message}`)
      for (const out of Object.keys(feature.emit).sort()) {
        const rule = feature.emit[out]!
        if (rule.toolMeta !== undefined) {
          const meta = rule.toolMeta(value)
          featureMeta.push({ feature: feature.id, namespace: out, meta: structuredClone(meta), ...(rule.requires ? { requires: [...rule.requires] } : {}) })
        }
        if (rule.resourceMeta !== undefined) {
          if (context.ui?.entry === undefined) problems.push(`${at}: needs ui.entry (there is no UI resource)`)
          else featureMeta.push({ feature: feature.id, namespace: out, meta: structuredClone(rule.resourceMeta(value)), on: "uiResource" })
        }
      }
    }
  }
  problems.push(...metaConflicts(featureMeta.filter((e) => e.on === undefined)), ...metaConflicts(featureMeta.filter((e) => e.on === "uiResource"), "resource"))
  if (problems.length > 0) return { problems, features: {} }
  return {
    problems,
    features: {
      ...(Object.keys(extensions).length > 0 ? { extensions } : {}),
      ...(featureMeta.length > 0 ? { featureMeta } : {}),
      ...(deprecatedAliases.length > 0 ? { deprecatedAliases } : {}),
    },
  }
}

function hasDeclared(extensions: Record<string, unknown>, feature: Feature): boolean {
  const block = extensions[feature.namespace]
  return isPlainObject(block) && block[feature.key] !== undefined
}

/** 같은 최상위 키 안의 같은 하위 키를 두 출처가 씀 · 예약 키 */
function metaConflicts(entries: readonly FeatureMetaEntry[], on: "tool" | "resource" = "tool"): string[] {
  const problems: string[] = []
  const owner = new Map<string, string>()
  for (const entry of entries) {
    for (const [top, value] of Object.entries(entry.meta)) {
      if (top.startsWith(RESERVED_META_PREFIX)) {
        problems.push(`${entry.feature}: _meta["${top}"] is reserved for mext`)
        continue
      }
      // UI 자원 _meta.ui (csp · permissions · prefersBorder · domain) = ui 필드 소유
      if (on === "resource" && top === "ui") {
        problems.push(`${entry.feature}: UI resource _meta.ui is written by the ui field`)
        continue
      }
      const subs = isPlainObject(value) ? Object.keys(value) : [""]
      for (const sub of subs) {
        if (top === "ui" && RESERVED_UI_KEYS.includes(sub)) {
          problems.push(`${entry.feature}: _meta.ui.${sub} is written by the ui field`)
          continue
        }
        const path = sub === "" ? `_meta["${top}"]` : `_meta["${top}"].${sub}`
        const prev = owner.get(path)
        if (prev !== undefined && prev !== entry.feature) problems.push(`${entry.feature}: ${path} is also written by ${prev}`)
        owner.set(path, entry.feature)
      }
    }
  }
  return problems
}

function sortValues(values: ExtensionValues): ExtensionValues {
  return Object.fromEntries(
    Object.keys(values)
      .sort()
      .map((ns) => [ns, Object.fromEntries(Object.keys(values[ns]!).sort().map((k) => [k, values[ns]![k]]))]),
  )
}

/** _meta 에 기능 출력 병합 (최상위 키별 한 단계). base 는 바꾸지 않는다. entries = 같은 위치 (toolFeatureMeta · resourceFeatureMeta) */
export function mergeFeatureMeta(base: Record<string, unknown>, entries: readonly FeatureMetaEntry[] | undefined): Record<string, unknown> {
  if (!entries || entries.length === 0) return base
  const out: Record<string, unknown> = { ...base }
  for (const entry of entries) {
    for (const [top, value] of Object.entries(entry.meta)) {
      const prev = out[top]
      out[top] = isPlainObject(prev) && isPlainObject(value) ? { ...prev, ...structuredClone(value) } : structuredClone(value)
    }
  }
  return out
}

/**
 * 클라이언트가 확장 id 를 선언했는가 (specs/extensions.md §4). capabilities 없음 (2025 HTTP = 판정 불가) = 선언으로 간주.
 * io.modelcontextprotocol/ui = MCP Apps 판정 (specs/apps.md §7)
 */
export function clientDeclares(capabilities: unknown, id: string): boolean {
  if (capabilities === undefined) return true
  if (id === UI_EXTENSION) return supportsUi(capabilities)
  const extensions = (capabilities as { extensions?: unknown } | null)?.extensions
  return isPlainObject(extensions) && isPlainObject(extensions[id])
}

/**
 * requires 를 채우지 못한 기능 출력을 도구 _meta 에서 뺀다 (그 기능이 쓴 하위 키만, 비면 최상위 키도).
 * 다른 _meta 는 그대로
 */
export function withoutUnmetFeatureMeta(
  meta: Record<string, unknown>,
  entries: readonly FeatureMetaEntry[] | undefined,
  capabilities: unknown,
): Record<string, unknown> {
  const unmet = (entries ?? []).filter((e) => e.requires !== undefined && !e.requires.every((id) => clientDeclares(capabilities, id)))
  if (unmet.length === 0) return meta
  const out: Record<string, unknown> = { ...meta }
  for (const entry of unmet) {
    for (const [top, value] of Object.entries(entry.meta)) {
      const current = out[top]
      if (!isPlainObject(value) || !isPlainObject(current)) {
        delete out[top]
        continue
      }
      const rest = Object.fromEntries(Object.entries(current).filter(([k]) => !(k in value)))
      if (Object.keys(rest).length === 0) delete out[top]
      else out[top] = rest
    }
  }
  return out
}

/** 노출 방식별: 명령어가 자기 도구를 가지는가 (tools command · ui 명령어, specs/apps.md §5) */
function hasOwnTool(ui: Readonly<CommandUi> | undefined, tools: string | undefined): boolean {
  return tools === "command" || ui !== undefined
}

/** 프로젝트 단위 검사 (INVALID_EXTENSION): toolMeta 기능을 쓰는 명령어가 자기 도구가 없음 (dispatcher 로만 불린다) */
export function featureProjectIssues(registry: Registry, options: { tools?: string | undefined }): BuildIssue[] {
  const issues: BuildIssue[] = []
  for (const c of registry.commands.values()) {
    const toolMeta = toolFeatureMeta(c.featureMeta)
    if (!toolMeta || hasOwnTool(c.ui, options.tools)) continue
    const features = [...new Set(toolMeta.map((e) => e.feature))]
    issues.push({
      code: "INVALID_EXTENSION",
      message: `${features.join(", ")} needs its own tool: add ui to the command or set tools: "command" (specs/extensions.md §4)`,
      id: c.id,
      ...(c.file !== undefined ? { file: c.file } : {}),
    })
  }
  return issues
}

/** 소스 실행 (mext dev · mext serve) 의 검사: 문제 = MextBuildError (로드 오류), deprecated 별칭 = warn 한 줄씩 */
export function assertFeatureProject(registry: Registry, options: { tools?: string | undefined }, warn: (line: string) => void): void {
  const issues = featureProjectIssues(registry, options)
  if (issues.length > 0) throw new MextBuildError(issues)
  for (const line of featureAliasWarnings(registry)) warn(line)
  // entrypoint 표시 (specs/extensions.md §3.3): mext dev = 경고 (--target openai = 오류)
  for (const line of entrypointLabelWarnings(registry)) warn(line)
}

/** deprecated 별칭 경고 (EXTENSION_ALIAS, specs/extensions.md §2.1). ID 순 */
export function featureAliasWarnings(registry: Registry): string[] {
  const out: string[] = []
  for (const c of registry.commands.values()) {
    for (const [path, id] of c.deprecatedAliases ?? []) {
      const slash = id.indexOf("/")
      out.push(`${c.id}: ${path} is deprecated; use extensions["${id.slice(0, slash)}"].${id.slice(slash + 1)}`)
    }
  }
  return out
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
