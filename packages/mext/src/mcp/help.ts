import { findCommand } from "../invoke.ts"
import { describeCommand, type ManifestCommand } from "../manifest.ts"
import type { RegisteredCommand, Registry } from "../registry.ts"
import { withDeprecation, type CommandDeprecation } from "../http/definition.ts"

/** help 의 예약 명령어 이름. 루트 세그먼트 help 는 Registry 에서 금지 */
export const HELP_COMMAND = "help"

export interface HelpNamespaceSummary {
  id: string
  /** _index.md 첫 줄 */
  description?: string
}

export interface HelpCommandSummary {
  id: string
  description: string
  readOnly: boolean
  destructive: boolean
  requiresConfirmation: boolean
  /** 승인이 조건식일 때만 (§4 승인) */
  needsApproval?: "conditional"
  /** deprecated 명령어만 (specs/http.md §6.2) */
  deprecated?: CommandDeprecation
  /** 이 명령어를 호출할 도구: split = query · mutate, 별도 도구 (§12.2) = 명령어 ID. execute 의 그 외 명령어 = 없음 */
  tool?: string
}

/** execute({ command: "help" }) */
export interface RootHelp {
  kind: "root"
  /** commands/_index.md */
  description?: string
  namespaces: HelpNamespaceSummary[]
  /** 루트 직속 명령어 */
  commands: HelpCommandSummary[]
}

/** execute({ command: "help", args: { target: "users" } }) */
export interface NamespaceHelp {
  kind: "namespace"
  id: string
  /** _index.md 전체 */
  description?: string
  namespaces: HelpNamespaceSummary[]
  commands: HelpCommandSummary[]
  /** 같은 ID 의 명령어 (users/index.ts) */
  command?: CommandHelp
}

/** execute({ command: "help", args: { target: "users.get" } }) */
export interface CommandHelp extends Omit<ManifestCommand, "file"> {
  kind: "command"
  /** 이 명령어 호출이 돌려줄 수 있는 구조화 오류 code */
  errors: string[]
  tool?: string
}

export type Help = RootHelp | NamespaceHelp | CommandHelp

export interface HelpOptions {
  /** 명령어 → 호출할 도구 이름. split 노출 · 별도 도구가 지정 */
  toolFor?: (entry: RegisteredCommand) => string | undefined
}

/**
 * help 3단계: target 없음 = 루트 (네임스페이스 · 루트 명령어), 네임스페이스 ID = 그 명령어 목록,
 * 명령어 ID · 별칭 = 설명 · 입력 스키마 · 예시 · 오류 · 권한. 없는 target = UNKNOWN_COMMAND.
 */
export function help(registry: Registry, target: string | undefined, options: HelpOptions = {}): Help {
  const id = target?.trim() ?? ""
  if (id === "") {
    const root = registry.namespaces.get("")!
    const out: RootHelp = {
      kind: "root",
      namespaces: root.namespaces.map((n) => namespaceSummary(registry, n)),
      commands: root.commands.map((c) => commandSummary(registry.commands.get(c)!, options)),
    }
    if (root.description !== undefined) out.description = root.description
    return out
  }
  const ns = registry.namespaces.get(id)
  if (ns) {
    const out: NamespaceHelp = {
      kind: "namespace",
      id,
      namespaces: ns.namespaces.map((n) => namespaceSummary(registry, n)),
      commands: ns.commands.map((c) => commandSummary(registry.commands.get(c)!, options)),
    }
    if (ns.description !== undefined) out.description = ns.description
    const self = registry.commands.get(id)
    if (self) out.command = commandHelp(self, options)
    return out
  }
  return commandHelp(findCommand(registry, id), options)
}

function namespaceSummary(registry: Registry, id: string): HelpNamespaceSummary {
  const description = registry.namespaces.get(id)?.description
  const first = description?.split("\n").find((l) => l.trim() !== "")
  return first === undefined ? { id } : { id, description: first.replace(/^#+\s*/, "").trim() }
}

function commandSummary(entry: RegisteredCommand, options: HelpOptions): HelpCommandSummary {
  const c = entry.command
  const out: HelpCommandSummary = {
    id: entry.id,
    description: c.description,
    readOnly: c.readOnly,
    destructive: c.destructive,
    requiresConfirmation: c.requiresConfirmation,
  }
  if (c.needsApproval !== undefined) out.needsApproval = "conditional"
  if (c.deprecated !== undefined) out.deprecated = { ...c.deprecated }
  const tool = options.toolFor?.(entry)
  if (tool !== undefined) out.tool = tool
  return out
}

function commandHelp(entry: RegisteredCommand, options: HelpOptions): CommandHelp {
  const { file: _file, ...meta } = describeCommand(entry)
  const c = entry.command
  const errors = ["INVALID_ARGUMENT"]
  if (!c.readOnly || c.scopes.length > 0) errors.push("UNAUTHENTICATED", "PERMISSION_DENIED")
  // 승인 (항상 · 조건식) = ask 방식의 확인 오류. APPROVAL_REQUIRED 는 표면 설정 · 행위자에 따라 승인 명령어 모두에서 가능 (§4 승인)
  if (c.requiresConfirmation || c.needsApproval !== undefined) errors.push("INPUT_UNAVAILABLE", "INPUT_DECLINED")
  const out: CommandHelp = { kind: "command", ...meta, errors }
  const tool = options.toolFor?.(entry)
  if (tool !== undefined) out.tool = tool
  return out
}

/** help 의 사람용 텍스트 (MCP text content). 구조는 structuredContent 가 원본 */
export function formatHelp(value: Help, call = "execute"): string {
  const lines: string[] = []
  const hint = (target: string) => `${call}({ command: "help", args: { target: "${target}" } })`
  const listCommands = (commands: HelpCommandSummary[]) => {
    if (commands.length === 0) return
    lines.push("Commands:")
    const width = Math.max(...commands.map((c) => c.id.length))
    for (const c of commands) {
      const flags = safetyFlags(c)
      // 별도 도구 (§12.2) = tool 이 명령어 ID
      const via = c.tool === undefined ? "" : c.tool === c.id ? " (separate tool)" : ` (via ${c.tool})`
      lines.push(`  ${c.id.padEnd(width)}  ${withDeprecation(c.description, c.deprecated)}${flags ? ` [${flags}]` : ""}${via}`)
    }
  }
  const listNamespaces = (namespaces: HelpNamespaceSummary[]) => {
    if (namespaces.length === 0) return
    lines.push("Namespaces:")
    const width = Math.max(...namespaces.map((n) => n.id.length))
    for (const n of namespaces) lines.push(`  ${n.id.padEnd(width)}  ${n.description ?? ""}`.trimEnd())
  }

  if (value.kind === "command") {
    lines.push(`${value.id}: ${withDeprecation(value.description, value.deprecated)}`)
    if (value.aliases.length > 0) lines.push(`Aliases: ${value.aliases.join(", ")}`)
    const flags = safetyFlags(value)
    lines.push(`Safety: ${flags || "none"}`)
    if (value.scopes.length > 0) lines.push(`Scopes: ${value.scopes.join(", ")}`)
    if (value.tool !== undefined) lines.push(`Tool: ${value.tool}${value.tool === value.id ? " (separate tool)" : ""}`)
    lines.push("Input schema:", JSON.stringify(value.inputSchema, null, 2))
    if (value.examples.length > 0) {
      lines.push("Examples:")
      for (const e of value.examples) lines.push(`  ${JSON.stringify(e)}`)
    }
    lines.push(`Errors: ${value.errors.join(", ")}`)
    return lines.join("\n")
  }

  if (value.kind === "namespace") lines.push(value.id)
  if (value.description !== undefined) lines.push(value.description, "")
  listNamespaces(value.namespaces)
  listCommands(value.commands)
  if (value.kind === "namespace" && value.command !== undefined) {
    lines.push("", formatHelp(value.command, call))
  }
  lines.push("", `Details: ${hint(value.kind === "root" ? "<namespace or command>" : `${value.id}.<command>`)}`)
  return lines.join("\n").replace(/^\n+/, "")
}

function safetyFlags(c: { readOnly: boolean; destructive: boolean; requiresConfirmation: boolean; needsApproval?: "conditional" }): string {
  const flags: string[] = []
  if (c.readOnly) flags.push("read-only")
  if (c.destructive) flags.push("destructive")
  if (c.requiresConfirmation) flags.push("requires confirmation")
  else if (c.needsApproval !== undefined) flags.push("may require confirmation")
  return flags.join(", ")
}
