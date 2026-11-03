import { parentNamespace } from "../ids.ts"
import { unknownCommand } from "../lookup.ts"
import type { Manifest, ManifestCommand, ManifestNamespace } from "../manifest.ts"
import type { CommandHelp, Help, HelpCommandSummary, HelpNamespaceSummary, NamespaceHelp, RootHelp } from "../mcp/help.ts"

/**
 * 고객 CLI 번들 형태의 내장 manifest = 빌드 manifest 에서 서버 전용 항목 (file · module · 빌드 경로) 을 뺀 것.
 * help 결과는 서버 help (mcp/help.ts help()) 와 같은 모양 (split 노출의 tool 필드 제외)
 */

export type ClientManifestCommand = Omit<ManifestCommand, "file">

export interface ClientManifest {
  /** commands/_index.md */
  description?: string
  /** 루트 제외, ID 순 */
  namespaces: ManifestNamespace[]
  /** ID 순 */
  commands: ClientManifestCommand[]
}

/** 빌드 manifest → 내장 manifest (mext build 가 호출) */
export function clientManifest(manifest: Pick<Manifest, "description" | "namespaces" | "commands">): ClientManifest {
  const out: ClientManifest = {
    namespaces: manifest.namespaces.map((n) => ({ ...n })),
    commands: manifest.commands.map((c) => {
      const { file: _file, module: _module, ...rest } = c as ManifestCommand & { module?: string }
      return rest
    }),
  }
  if (manifest.description !== undefined) out.description = manifest.description
  return out
}

/** 내장 manifest 의 help (target "" = 루트 · 네임스페이스 · 명령어 ID · 별칭). 없는 target = UNKNOWN_COMMAND */
export function manifestHelp(manifest: ClientManifest, target: string): Help {
  const id = target.trim()
  const namespaces = new Map(manifest.namespaces.map((n) => [n.id, n]))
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

function commandSummary(c: ClientManifestCommand): HelpCommandSummary {
  return {
    id: c.id,
    description: c.description,
    readOnly: c.readOnly,
    destructive: c.destructive,
    requiresConfirmation: c.requiresConfirmation,
  }
}

/** mcp/help.ts commandHelp 와 같은 errors 규칙 */
function commandHelp(c: ClientManifestCommand): CommandHelp {
  const errors = ["INVALID_ARGUMENT"]
  if (!c.readOnly || c.scopes.length > 0) errors.push("UNAUTHENTICATED", "PERMISSION_DENIED")
  if (c.requiresConfirmation) errors.push("INPUT_UNAVAILABLE", "INPUT_DECLINED")
  return { kind: "command", ...c, errors }
}
