import * as z from "zod"
import { isCommand, type Command } from "./command.ts"
import { MextBuildError, type BuildIssue } from "./errors.ts"
import { isSegment, parentNamespace, RESERVED_ROOT_SEGMENTS } from "./ids.ts"

export type JsonSchema = Record<string, unknown>

export interface RegistryCommandInput {
  /** 정식 ID. 점 구분 kebab-case 세그먼트 */
  id: string
  command: Command
  /** commands/ 기준 상대 경로 (posix). 스캔 결과에만 있음 */
  file?: string
}

export interface RegistryNamespaceInput {
  /** "" = 루트 */
  id: string
  description?: string
}

export interface RegistryInput {
  commands: readonly RegistryCommandInput[]
  namespaces?: readonly RegistryNamespaceInput[]
}

export interface RegisteredCommand {
  id: string
  command: Command
  /** 별칭의 전체 ID (정렬) */
  aliases: readonly string[]
  file: string | undefined
  /** input 의 JSON Schema 2020-12 (io: input) */
  inputSchema: JsonSchema
  /** output 의 JSON Schema 2020-12 (io: output) */
  outputSchema: JsonSchema | undefined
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
    try {
      inputSchema = toJsonSchema(entry.command.input, "input")
      outputSchema = entry.command.output ? toJsonSchema(entry.command.output, "output") : undefined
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
    })
  }

  const descriptions = new Map<string, string | undefined>()
  for (const ns of input.namespaces ?? []) descriptions.set(ns.id, ns.description)

  const namespaces = new Map<string, NamespaceInfo>()
  for (const id of [...namespaceIds].sort(compareIds)) {
    namespaces.set(id, {
      id,
      description: descriptions.get(id),
      commands: [...commands.keys()].filter((c) => parentNamespace(c) === id),
      namespaces: [...namespaceIds].filter((n) => n !== "" && parentNamespace(n) === id).sort(compareIds),
    })
  }

  return { registry: { commands, aliases, namespaces }, issues }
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
