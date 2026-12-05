import { deprecationNotice } from "../http/definition.ts"
import { parentNamespace } from "../ids.ts"
import { COMMAND_META_KEY } from "../mcp/constants.ts"
import { isRecord, type RemoteTool } from "../remote/client.ts"
import { unknownCommand } from "../lookup.ts"
import type { Manifest, ManifestCommand, ManifestNamespace } from "../manifest.ts"
import type { ToolExposure } from "../mcp/dispatch.ts"
import type { CommandHelp, Help, HelpCommandSummary, HelpNamespaceSummary, NamespaceHelp, RootHelp } from "../mcp/help.ts"

/**
 * 고객 CLI 번들 형태의 내장 manifest = 빌드 manifest 에서 서버 전용 항목 (file · module · 빌드 경로) 을 뺀 것.
 * help 결과는 서버 help (mcp/help.ts help()) 와 같은 모양 (split 노출의 tool 필드 제외)
 */

export type ClientManifestCommand = Omit<ManifestCommand, "file">

export interface ClientManifest {
  /** 서버 도구 노출 방식 (빌드 manifest tools). command = 명령어 ID 를 도구 이름으로 호출. 없음 = dispatcher (execute · split) */
  tools?: ToolExposure
  /** commands/_index.md */
  description?: string
  /** 루트 제외, ID 순 */
  namespaces: ManifestNamespace[]
  /** ID 순 */
  commands: ClientManifestCommand[]
}

/** 빌드 manifest → 내장 manifest (mext build 가 호출) */
export function clientManifest(
  manifest: Pick<Manifest, "description" | "namespaces" | "commands"> & { tools?: ToolExposure },
): ClientManifest {
  const out: ClientManifest = {
    ...(manifest.tools !== undefined ? { tools: manifest.tools } : {}),
    namespaces: manifest.namespaces.map((n) => ({ ...n })),
    commands: manifest.commands.map((c) => {
      // expose = 서버 판정용 (내장 manifest 는 이미 mcp 표면 기준으로 걸러진 목록). http = HTTP API 경로 · ui = MCP Apps 화면 (CLI 와 무관)
      // policies = 서버의 정책 모듈 경로 (합친 값은 이미 scopes · 승인 필드에 있다)
      const { file: _file, module: _module, expose: _expose, http: _http, ui: _ui, policies: _policies, ...rest } = c as ManifestCommand & {
        module?: string
        expose?: unknown
        http?: unknown
        ui?: unknown
        policies?: unknown
      }
      return rest
    }),
  }
  if (manifest.description !== undefined) out.description = manifest.description
  return out
}

/**
 * command 노출 서버의 tools/list → manifest (범용 형태 · stale 번들의 help · 플래그 파싱, §12.2).
 * 명령어 = 도구 (이름 = ID · description · inputSchema · outputSchema) + _meta[COMMAND_META_KEY] (별칭 · 안전성 · scopes ·
 * positional · examples · task, 없으면 annotations 의 readOnlyHint · destructiveHint). 네임스페이스 = ID 의 상위 경로 (설명 없음)
 */
export function manifestFromTools(tools: readonly RemoteTool[]): ClientManifest {
  const commands: ClientManifestCommand[] = []
  const namespaces = new Set<string>()
  for (const tool of tools) {
    const meta = isRecord(tool._meta) && isRecord(tool._meta[COMMAND_META_KEY]) ? tool._meta[COMMAND_META_KEY] : {}
    const hints = isRecord(tool.annotations) ? tool.annotations : {}
    const flag = (key: string, hint: unknown): boolean => (typeof meta[key] === "boolean" ? meta[key] : hint === true)
    const strings = (key: string): string[] =>
      Array.isArray(meta[key]) ? meta[key].filter((v): v is string => typeof v === "string") : []
    const command: ClientManifestCommand = {
      id: tool.name,
      description: tool.description ?? "",
      aliases: strings("aliases"),
      readOnly: flag("readOnly", hints.readOnlyHint),
      destructive: flag("destructive", hints.readOnlyHint === true ? false : hints.destructiveHint),
      requiresConfirmation: flag("requiresConfirmation", false),
      scopes: strings("scopes"),
      positional: strings("positional"),
      examples: Array.isArray(meta.examples) ? [...meta.examples] : [],
      inputSchema: tool.inputSchema ?? { type: "object" },
    }
    if (meta.needsApproval === "conditional") command.needsApproval = "conditional"
    if (isRecord(meta.deprecated)) {
      const d = meta.deprecated
      command.deprecated = {
        ...(typeof d.replacement === "string" ? { replacement: d.replacement } : {}),
        ...(typeof d.at === "string" ? { at: d.at } : {}),
        ...(typeof d.message === "string" ? { message: d.message } : {}),
      }
      // 도구 설명의 표시 (서버가 붙임) = help 가 다시 붙인다
      const notice = `${deprecationNotice(command.deprecated)} `
      if (command.description.startsWith(notice)) command.description = command.description.slice(notice.length)
    }
    if (isRecord(tool.outputSchema)) command.outputSchema = tool.outputSchema
    if (isRecord(meta.task) && typeof meta.task.ttlMs === "number") command.task = { ttlMs: meta.task.ttlMs }
    // 별도 도구 표시 (§12.2) = manifestHash 입력 (서버와 같은 값)
    if (meta.standalone === true) command.standalone = true
    commands.push(command)
    for (let ns = parentNamespace(tool.name); ns !== ""; ns = parentNamespace(ns)) namespaces.add(ns)
  }
  const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  return {
    tools: "command",
    namespaces: [...namespaces].map((id) => ({ id })).sort(byId),
    commands: commands.sort(byId),
  }
}

/** 내장 manifest 의 help (target "" = 루트 · 네임스페이스 · 명령어 ID · 별칭). 없는 target = UNKNOWN_COMMAND */
export function manifestHelp(manifest: ClientManifest, target: string): Help {
  const id = target.trim()
  const namespaces = new Map(manifest.namespaces.map((n) => [n.id, n]))
  // 별도 도구 (§12.2) 의 tool = 명령어 ID (서버 help 와 같다). command 노출 = 효과 없음
  const separate = manifest.tools !== "command"
  const commandSummary = (c: ClientManifestCommand) => withTool(summaryOf(c), c, separate)
  const commandHelp = (c: ClientManifestCommand) => withTool(helpOf(c), c, separate)
  const children = (ns: string) => ({
    namespaces: manifest.namespaces.filter((n) => parentNamespace(n.id) === ns).map(namespaceSummary),
    commands: manifest.commands.filter((c) => parentNamespace(c.id) === ns).map(commandSummary),
  })
  // 키 순서 = 서버 help (--help --json 출력이 같은 텍스트)
  if (id === "") {
    const out: RootHelp = { kind: "root", ...children("") }
    if (manifest.description !== undefined) out.description = manifest.description
    return out
  }
  const ns = namespaces.get(id)
  if (ns) {
    const out: NamespaceHelp = { kind: "namespace", id, ...children(id) }
    if (ns.description !== undefined) out.description = ns.description
    const self = manifest.commands.find((c) => c.id === id)
    if (self) out.command = commandHelp(self)
    return out
  }
  const command = manifest.commands.find((c) => c.id === id) ?? manifest.commands.find((c) => c.aliases.includes(id))
  if (command) return commandHelp(command)
  throw unknownCommand(
    id,
    manifest.commands.flatMap((c): [string, string][] => [[c.id, c.id], ...c.aliases.map((a): [string, string] => [a, c.id])]),
    (n) => namespaces.has(n),
  )
}

function namespaceSummary(ns: ManifestNamespace): HelpNamespaceSummary {
  const first = ns.description?.split("\n").find((l) => l.trim() !== "")
  return first === undefined ? { id: ns.id } : { id: ns.id, description: first.replace(/^#+\s*/, "").trim() }
}

function withTool<T extends { tool?: string }>(out: T, c: ClientManifestCommand, separate: boolean): T {
  if (separate && c.standalone === true) out.tool = c.id
  return out
}

function summaryOf(c: ClientManifestCommand): HelpCommandSummary {
  return {
    id: c.id,
    description: c.description,
    readOnly: c.readOnly,
    destructive: c.destructive,
    requiresConfirmation: c.requiresConfirmation,
    ...(c.needsApproval !== undefined ? { needsApproval: c.needsApproval } : {}),
    ...(c.deprecated !== undefined ? { deprecated: { ...c.deprecated } } : {}),
  }
}

/** mcp/help.ts commandHelp 와 같은 errors 규칙 */
function helpOf(c: ClientManifestCommand): CommandHelp {
  const errors = ["INVALID_ARGUMENT"]
  if (!c.readOnly || c.scopes.length > 0) errors.push("UNAUTHENTICATED", "PERMISSION_DENIED")
  if (c.requiresConfirmation || c.needsApproval !== undefined) errors.push("INPUT_UNAVAILABLE", "INPUT_DECLINED")
  return { kind: "command", ...c, errors }
}
