import { MextError } from "./errors.ts"
import { parentNamespace } from "./ids.ts"
import type { RegisteredCommand, Registry } from "./registry.ts"
import { closest } from "./suggest.ts"

/**
 * ID · 별칭 → 명령어. 없으면 UNKNOWN_COMMAND (suggested · usage).
 * Zod · 실행 코드에 의존하지 않는다 (help 렌더러 · 고객 CLI 번들이 import)
 */
export function findCommand(registry: Registry, id: string): RegisteredCommand {
  const entry = registry.commands.get(id) ?? registry.commands.get(registry.aliases.get(id) ?? "")
  if (entry) return entry
  throw unknownCommand(
    id,
    [
      ...[...registry.commands.keys()].map((c): [string, string] => [c, c]),
      ...[...registry.aliases].map(([alias, c]): [string, string] => [alias, c]),
    ],
    (ns) => registry.namespaces.has(ns),
  )
}

/** UNKNOWN_COMMAND. candidates = [비교 이름, 정식 ID], usage = 존재하는 가장 가까운 상위 네임스페이스의 help */
export function unknownCommand(
  id: string,
  candidates: Iterable<readonly [string, string]>,
  hasNamespace: (id: string) => boolean,
): MextError<"UNKNOWN_COMMAND"> {
  const suggested = closest(id, candidates)
  let ns = id
  while (ns !== "" && !hasNamespace(ns)) ns = parentNamespace(ns)
  const usage = ns === "" ? "help" : `help ${ns}`
  const hint = suggested.length > 0 ? ` Did you mean: ${suggested.join(", ")}?` : ""
  return new MextError("UNKNOWN_COMMAND", `Unknown command "${id}".${hint}`, { command: id, suggested, usage })
}
