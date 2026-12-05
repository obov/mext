import * as z from "zod"
import { isCommand, type Command } from "./command.ts"
import { MextBuildError, type BuildIssue } from "./errors.ts"
import { isSegment, parentNamespace, RESERVED_ROOT_SEGMENTS } from "./ids.ts"
import type { PromptSet } from "./prompt.ts"
import type { ResourceSet } from "./resource.ts"
import { featureCatalog } from "./catalog.ts"
import { commandFeatures, type CommandFeatures, type ExtensionValues, type Feature, type FeatureMetaEntry } from "./features.ts"
import { normalizeUi, uiProblems, type CommandUi, type UiViews } from "./ui.ts"
import { inlineIcons, type Icon } from "./icons.ts"
import { dirname, join } from "node:path"

export type JsonSchema = Record<string, unknown>

export interface RegistryCommandInput {
  /** 정식 ID. 점 구분 kebab-case 세그먼트 */
  id: string
  command: Command
  /** commands/ 기준 상대 경로 (posix). 스캔 결과에만 있음 */
  file?: string
  /** 적용된 폴더 정책 파일 (commands/ 기준, 루트부터. spec §4 폴더 정책). command 는 이미 합친 값. 없음 = 정책 없음 */
  policies?: readonly string[]
}

export interface RegistryNamespaceInput {
  /** "" = 루트 */
  id: string
  description?: string
}

export interface RegistryInput {
  commands: readonly RegistryCommandInput[]
  namespaces?: readonly RegistryNamespaceInput[]
  /** 프로젝트 기능 (mext.config.ts features, specs/extensions.md §2.3). 내장 기능과 함께 카탈로그 */
  features?: readonly Feature[]
  /** commands/ 절대 경로. 명령어 icons 의 상대 경로 기준 (file 의 폴더). 없음 = 상대 경로 icons = INVALID_ICON */
  root?: string
}

export interface RegisteredCommand {
  id: string
  /**
   * 메타데이터 (description · 안전성 · scopes · examples · positional · aliases) 의 원본.
   * eager (createRegistry) = 실행 가능한 명령어 그대로. lazy (createLazyRegistry) = manifest 로 만든 메타데이터만
   * (input · execute 는 load() 결과에서)
   */
  command: Command
  /** lazy Registry: 명령어 모듈 import (1회 캐시) → 실행 가능한 명령어. 없음 = command 가 실행 가능. loadCommand 로 호출 */
  load?: () => Promise<Command>
  /** 별칭의 전체 ID (정렬) */
  aliases: readonly string[]
  file: string | undefined
  /** input 의 JSON Schema 2020-12 (io: input) */
  inputSchema: JsonSchema
  /** output 의 JSON Schema 2020-12 (io: output) */
  outputSchema: JsonSchema | undefined
  /** 이벤트 (§11.2) 이름 → 페이로드 JSON Schema 2020-12 (io: output). 없음 = 선언 없음 */
  eventSchemas?: Readonly<Record<string, JsonSchema>>
  /** MCP Apps 화면 (specs/apps.md §3). 형식 검사를 통과한 정규형. 없음 = ui 없는 명령어 */
  ui?: Readonly<CommandUi>
  /** 확장 기능 선언 정규형 (specs/extensions.md §2.1). 없음 = 선언 없음 */
  extensions?: ExtensionValues
  /** 기능의 도구 _meta 출력 (specs/extensions.md §4). 없음 = 출력 없음 */
  featureMeta?: readonly FeatureMetaEntry[]
  /** 쓰인 deprecated 별칭 [경로, 기능 id] (EXTENSION_ALIAS 경고). 소스 Registry 만 */
  deprecatedAliases?: readonly [string, string][]
  /** 도구 icons (상대 경로 = 인라인 data: URI, spec §4 아이콘). 없음 = 선언 없음 */
  icons?: readonly Icon[]
  /** 적용된 폴더 정책 파일 (commands/ 기준, 루트부터. spec §4 폴더 정책). command 는 이미 합친 값. 없음 = 정책 없음 */
  policies?: readonly string[]
}

export interface NamespaceInfo {
  /** "" = 루트 */
  id: string
  /** _index.md 내용 */
  description: string | undefined
  /** 직속 명령어 정식 ID (정렬). index.ts 명령어 (네임스페이스와 같은 ID) 는 상위 네임스페이스에 속한다 */
  commands: readonly string[]
  /** 직속 하위 네임스페이스 ID (정렬) */
  namespaces: readonly string[]
}

export interface Registry {
  /** 정식 ID → 명령어. ID 순 */
  readonly commands: ReadonlyMap<string, RegisteredCommand>
  /** 별칭 전체 ID → 정식 ID */
  readonly aliases: ReadonlyMap<string, string>
  /** 네임스페이스 ID → 정보. 루트 ("") 포함, ID 순 */
  readonly namespaces: ReadonlyMap<string, NamespaceInfo>
  /** MCP 자원 (resources/, §12.3). 없음 = 기능 없음 (capability 미선언). 명령어 Map 과 별개 */
  readonly resources?: ResourceSet
  /** MCP 프롬프트 (prompts/, §12.3). 없음 = 기능 없음 (capability 미선언). 이름 순 */
  readonly prompts?: PromptSet
  /** MCP Apps 화면 HTML (specs/apps.md §9). 없음 = entry 있는 ui 명령어 없음 */
  readonly views?: UiViews
}

/** 명령어 목록에서 Registry 생성. ID · 별칭 · 스키마 규칙 위반은 MextBuildError */
export function createRegistry(input: RegistryInput): Registry {
  const { registry, issues } = collectRegistry(input)
  if (issues.length > 0) throw new MextBuildError(issues)
  return registry
}

/**
 * createRegistry 의 수집형 (mext build 의 일괄 검증용). 던지지 않는다.
 * registry = 규칙을 통과한 명령어만, issues = 위반 전부
 */
export function collectRegistry(input: RegistryInput): { registry: Registry; issues: BuildIssue[] } {
  const issues: BuildIssue[] = []
  const accepted: RegistryCommandInput[] = []
  const seen = new Map<string, RegistryCommandInput>()
  const catalog = featureCatalog(input.features)
  const featuresOf = new Map<string, CommandFeatures>()
  const iconsOf = new Map<string, readonly Icon[]>()
  const aliasKeys = [...catalog.values()].flatMap((f) => (f.aliases ?? []).map((a) => a.path.slice("ui.".length)))

  for (const entry of input.commands) {
    const where = { id: entry.id, file: entry.file }
    if (!isCommand(entry.command)) {
      issues.push({ code: "INVALID_COMMAND", message: "not a defineCommand result", ...where })
      continue
    }
    const segments = entry.id.split(".")
    const bad = segments.find((s) => !isSegment(s))
    if (bad !== undefined) {
      issues.push({ code: "INVALID_SEGMENT", message: `segment "${bad}" is not kebab-case`, ...where })
      continue
    }
    if (RESERVED_ROOT_SEGMENTS.includes(segments[0]!)) {
      issues.push({ code: "RESERVED_ID", message: `root segment "${segments[0]}" is reserved`, ...where })
      continue
    }
    const prev = seen.get(entry.id)
    if (prev) {
      issues.push({ code: "DUPLICATE_ID", message: `duplicate ID (also ${prev.file ?? prev.id})`, ...where })
      continue
    }
    if (entry.command.ui !== undefined) {
      const problems = uiProblems(entry.command.ui, aliasKeys)
      if (problems.length > 0) {
        for (const message of problems) issues.push({ code: "INVALID_UI", message, ...where })
        continue
      }
    }
    // 확장 기능 (specs/extensions.md §2.1 · §4): 선언 검사 · 별칭 · validate · 도구 _meta 출력
    const ui = entry.command.ui !== undefined ? normalizeUi(entry.command.ui) : undefined
    const { problems, features } = commandFeatures({ id: entry.id, command: entry.command, ...(ui ? { ui } : {}) }, catalog)
    if (problems.length > 0) {
      for (const message of problems) issues.push({ code: "INVALID_EXTENSION", message, ...where })
      continue
    }
    // 아이콘 (spec §4): 상대 경로 = 명령어 파일 폴더 기준으로 읽어 인라인
    if (entry.command.icons !== undefined) {
      const base = input.root !== undefined && entry.file !== undefined ? dirname(join(input.root, entry.file)) : undefined
      const inlined = inlineIcons(entry.command.icons, base, "icons")
      if (inlined.problems.length > 0) {
        for (const message of inlined.problems) issues.push({ code: "INVALID_ICON", message, ...where })
        continue
      }
      iconsOf.set(entry.id, Object.freeze(inlined.icons))
    }
    featuresOf.set(entry.id, features)
    seen.set(entry.id, entry)
    accepted.push(entry)
  }

  // 네임스페이스 = 명령어 ID 의 모든 상위 경로
  const namespaceIds = new Set<string>([""])
  for (const { id } of accepted) {
    for (let ns = parentNamespace(id); ns !== ""; ns = parentNamespace(ns)) namespaceIds.add(ns)
  }

  const aliases = new Map<string, string>()
  const aliasesOf = new Map<string, string[]>()
  for (const entry of accepted) {
    const where = { id: entry.id, file: entry.file }
    const parent = parentNamespace(entry.id)
    const own: string[] = []
    for (const alias of entry.command.aliases) {
      if (!isSegment(alias)) {
        issues.push({ code: "INVALID_ALIAS", message: `alias "${alias}" is not a kebab-case segment`, ...where })
        continue
      }
      if (parent === "") {
        issues.push({ code: "INVALID_ALIAS", message: `alias "${alias}": aliases are not allowed at the root`, ...where })
        continue
      }
      const full = `${parent}.${alias}`
      const owner = seen.has(full) ? full : aliases.get(full)
      if (owner !== undefined || namespaceIds.has(full)) {
        issues.push({
          code: "DUPLICATE_ID",
          message: `alias ${full} duplicates ${owner !== undefined ? owner : "a namespace"}`,
          ...where,
        })
        continue
      }
      aliases.set(full, entry.id)
      own.push(full)
    }
    aliasesOf.set(entry.id, own.sort())
  }

  const commands = new Map<string, RegisteredCommand>()
  for (const entry of [...accepted].sort((a, b) => compareIds(a.id, b.id))) {
    const where = { id: entry.id, file: entry.file }
    let inputSchema: JsonSchema
    let outputSchema: JsonSchema | undefined
    let eventSchemas: Record<string, JsonSchema> | undefined
    try {
      inputSchema = toJsonSchema(entry.command.input, "input")
      outputSchema = entry.command.output ? toJsonSchema(entry.command.output, "output") : undefined
      const events = entry.command.events
      if (events !== undefined) {
        eventSchemas = {}
        for (const [name, schema] of Object.entries(events)) eventSchemas[name] = toJsonSchema(schema, "output")
      }
    } catch (error) {
      issues.push({ code: "SCHEMA_UNREPRESENTABLE", message: errorMessage(error), ...where })
      continue
    }
    commands.set(entry.id, {
      id: entry.id,
      command: entry.command,
      aliases: aliasesOf.get(entry.id) ?? [],
      file: entry.file,
      inputSchema,
      outputSchema,
      ...(eventSchemas !== undefined ? { eventSchemas: Object.freeze(eventSchemas) } : {}),
      ...(entry.command.ui !== undefined ? { ui: normalizeUi(entry.command.ui) } : {}),
      ...featuresOf.get(entry.id),
      ...(iconsOf.has(entry.id) ? { icons: iconsOf.get(entry.id)! } : {}),
      ...(entry.policies !== undefined && entry.policies.length > 0 ? { policies: Object.freeze([...entry.policies]) } : {}),
    })
  }

  const namespaces = namespaceTable(namespaceIds, [...commands.keys()], input.namespaces)
  return { registry: { commands, aliases, namespaces }, issues }
}

/** lazy Registry 의 명령어: manifest 메타데이터 + 모듈 로더 (규칙 검증은 mext build 가 이미 함) */
export interface LazyCommandInput {
  id: string
  /** 메타데이터만 있는 명령어 (input · execute 는 load 결과). RegisteredCommand.command */
  command: Command
  /** 별칭의 전체 ID */
  aliases: readonly string[]
  file?: string
  inputSchema: JsonSchema
  outputSchema?: JsonSchema
  /** 이벤트 페이로드 JSON Schema (manifest commands[].events) */
  eventSchemas?: Readonly<Record<string, JsonSchema>>
  /** MCP Apps 화면 (manifest commands[].ui 에서) */
  ui?: Readonly<CommandUi>
  /** 확장 기능 선언 · 도구 _meta 출력 (manifest commands[].extensions · featureMeta, 빌드 때 계산) */
  extensions?: ExtensionValues
  featureMeta?: readonly FeatureMetaEntry[]
  /** 도구 icons (manifest commands[].icons, 인라인 값) */
  icons?: readonly Icon[]
  /** 실행 시 1회 호출 (결과 캐시, 실패는 다음 호출에서 재시도) */
  load: () => Promise<Command>
}

/**
 * manifest (mext build 산출) 로 Registry 생성. 명령어 모듈을 import 하지 않는다 (mext start · handler.js).
 * help · tools/list · UNKNOWN_COMMAND · 권한 검사 = 메타데이터만, 입력 검증 · execute = loadCommand 후
 */
export function createLazyRegistry(input: {
  commands: readonly LazyCommandInput[]
  namespaces?: readonly RegistryNamespaceInput[]
}): Registry {
  const commands = new Map<string, RegisteredCommand>()
  const aliases = new Map<string, string>()
  for (const entry of [...input.commands].sort((a, b) => compareIds(a.id, b.id))) {
    const load = entry.load
    let pending: Promise<Command> | undefined
    commands.set(entry.id, {
      id: entry.id,
      command: entry.command,
      aliases: [...entry.aliases].sort(),
      file: entry.file,
      inputSchema: entry.inputSchema,
      outputSchema: entry.outputSchema,
      ...(entry.eventSchemas !== undefined ? { eventSchemas: entry.eventSchemas } : {}),
      ...(entry.ui !== undefined ? { ui: entry.ui } : {}),
      ...(entry.extensions !== undefined ? { extensions: entry.extensions } : {}),
      ...(entry.featureMeta !== undefined ? { featureMeta: entry.featureMeta } : {}),
      ...(entry.icons !== undefined ? { icons: entry.icons } : {}),
      load: () =>
        (pending ??= load().catch((error: unknown) => {
          pending = undefined
          throw error
        })),
    })
    for (const alias of entry.aliases) aliases.set(alias, entry.id)
  }
  const namespaceIds = new Set<string>([""])
  for (const id of commands.keys()) {
    for (let ns = parentNamespace(id); ns !== ""; ns = parentNamespace(ns)) namespaceIds.add(ns)
  }
  return { commands, aliases, namespaces: namespaceTable(namespaceIds, [...commands.keys()], input.namespaces) }
}

/**
 * keep 을 통과한 명령어만 남긴 Registry (expose 의 표면별 보기). 별칭 · 네임스페이스를 다시 계산한다:
 * 남은 명령어가 없는 네임스페이스는 없어지고, 남은 네임스페이스의 설명은 유지. 명령어 항목 · 자원 · 프롬프트는 원본과 같은 객체
 */
export function filterRegistry(registry: Registry, keep: (entry: RegisteredCommand) => boolean): Registry {
  const commands = new Map<string, RegisteredCommand>()
  for (const [id, entry] of registry.commands) if (keep(entry)) commands.set(id, entry)
  const aliases = new Map<string, string>()
  for (const [alias, id] of registry.aliases) if (commands.has(id)) aliases.set(alias, id)
  const namespaceIds = new Set<string>([""])
  for (const id of commands.keys()) {
    for (let ns = parentNamespace(id); ns !== ""; ns = parentNamespace(ns)) namespaceIds.add(ns)
  }
  const descriptions = [...registry.namespaces.values()].flatMap((n) => (n.description === undefined ? [] : [{ id: n.id, description: n.description }]))
  return { ...registry, commands, aliases, namespaces: namespaceTable(namespaceIds, [...commands.keys()], descriptions) }
}

/** 실행 가능한 명령어. eager = entry.command, lazy = entry.load() (모듈 import) */
export function loadCommand(entry: RegisteredCommand): Promise<Command> {
  return entry.load ? entry.load() : Promise.resolve(entry.command)
}

function namespaceTable(
  namespaceIds: ReadonlySet<string>,
  commandIds: readonly string[],
  inputs: readonly RegistryNamespaceInput[] | undefined,
): Map<string, NamespaceInfo> {
  const descriptions = new Map<string, string | undefined>()
  for (const ns of inputs ?? []) descriptions.set(ns.id, ns.description)
  const namespaces = new Map<string, NamespaceInfo>()
  for (const id of [...namespaceIds].sort(compareIds)) {
    namespaces.set(id, {
      id,
      description: descriptions.get(id),
      commands: commandIds.filter((c) => parentNamespace(c) === id),
      namespaces: [...namespaceIds].filter((n) => n !== "" && parentNamespace(n) === id).sort(compareIds),
    })
  }
  return namespaces
}

/** 정식 ID 또는 별칭으로 명령어 찾기 */
export function resolveCommand(registry: Registry, id: string): RegisteredCommand | undefined {
  return registry.commands.get(id) ?? registry.commands.get(registry.aliases.get(id) ?? "")
}

function toJsonSchema(schema: z.ZodType, io: "input" | "output"): JsonSchema {
  return z.toJSONSchema(schema, { target: "draft-2020-12", io, unrepresentable: "throw" }) as JsonSchema
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
