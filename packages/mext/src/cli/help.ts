import { findCommand } from "../invoke.ts"
import { describeCommand, type ManifestCommand } from "../manifest.ts"
import type { NamespaceInfo, RegisteredCommand, Registry } from "../registry.ts"
import { cliSpec, type CliField, type FieldKind, type ScalarKind } from "./args.ts"

/**
 * help 생성 (D2). 일반 텍스트, ANSI 색 없음, 같은 Registry 에 같은 출력.
 * 대상 = "" (루트) · 네임스페이스 ID · 명령어 ID (별칭 포함). prog = 명령어 앞 접두 ("mext run" · "myapp").
 */

export interface HelpOptions {
  /** 명령어 경로 앞에 붙는 실행 접두. 예: "mext run" */
  prog: string
}

export interface HelpNamespaceEntry {
  id: string
  /** _index.md 첫 줄 */
  summary: string | undefined
}

export interface HelpCommandEntry {
  id: string
  description: string
  readOnly: boolean
}

/** --help --json · MCP help 응답 공용 데이터 */
export type HelpData =
  | {
      kind: "namespace"
      id: string
      /** _index.md 전체 */
      description: string | undefined
      namespaces: HelpNamespaceEntry[]
      commands: HelpCommandEntry[]
      /** 네임스페이스 자체 명령어 (users/index.ts) */
      command?: ManifestCommand
    }
  | ({ kind: "command" } & ManifestCommand)

export type HelpTarget =
  | { kind: "namespace"; namespace: NamespaceInfo; command: RegisteredCommand | undefined }
  | { kind: "command"; command: RegisteredCommand }

/** 대상 해석. 네임스페이스가 우선 (users = 네임스페이스 + index.ts 명령어면 둘 다). 없으면 UNKNOWN_COMMAND */
export function resolveHelpTarget(registry: Registry, target: string): HelpTarget {
  const ns = registry.namespaces.get(target)
  if (ns) return { kind: "namespace", namespace: ns, command: target === "" ? undefined : registry.commands.get(target) }
  return { kind: "command", command: findCommand(registry, target) }
}

export function helpData(registry: Registry, target: string): HelpData {
  const t = resolveHelpTarget(registry, target)
  if (t.kind === "command") return { kind: "command", ...describeCommand(t.command) }
  const data: HelpData = {
    kind: "namespace",
    id: t.namespace.id,
    description: t.namespace.description,
    namespaces: t.namespace.namespaces.map((id) => ({ id, summary: summaryOf(registry.namespaces.get(id)) })),
    commands: t.namespace.commands.map((id) => {
      const c = registry.commands.get(id)!.command
      return { id, description: c.description, readOnly: c.readOnly }
    }),
  }
  if (t.command) data.command = describeCommand(t.command)
  return data
}

/** 대상의 help 텍스트 (끝 줄바꿈 포함) */
export function renderHelp(registry: Registry, target: string, options: HelpOptions): string {
  const t = resolveHelpTarget(registry, target)
  if (t.kind === "command") return renderCommandHelp(t.command, options)
  const text = renderNamespaceHelp(registry, t.namespace, options)
  return t.command ? `${text}\n${renderCommandHelp(t.command, options)}` : text
}

export function renderNamespaceHelp(registry: Registry, ns: NamespaceInfo, options: HelpOptions): string {
  const out: string[] = []
  const path = cliPath(ns.id)
  const prefix = path === "" ? options.prog : `${options.prog} ${path}`
  if (ns.id !== "") out.push(`Namespace: ${path}`, "")
  if (ns.description) out.push(ns.description, "")
  out.push("Usage:")
  out.push(`  ${prefix} <command> [args] [flags]`)
  if (ns.id === "" && ns.namespaces.length > 0) out.push(`  ${prefix} <namespace> --help`)
  out.push(`  ${prefix} <command> --help`, "")
  if (ns.namespaces.length > 0) {
    out.push("Namespaces:")
    out.push(
      ...table(ns.namespaces.map((id) => [lastSegment(id), summaryOf(registry.namespaces.get(id)) ?? ""])).map(
        (l) => `  ${l}`,
      ),
      "",
    )
  }
  if (ns.commands.length > 0) {
    out.push("Commands:")
    out.push(
      ...table(
        ns.commands.map((id) => {
          const c = registry.commands.get(id)!.command
          return [lastSegment(id), c.description]
        }),
      ).map((l) => `  ${l}`),
      "",
    )
  }
  out.push("Global flags:", ...globalFlagLines(false), "")
  return finish(out)
}

export function renderCommandHelp(entry: RegisteredCommand, options: HelpOptions): string {
  const c = entry.command
  const spec = cliSpec(entry)
  const path = cliPath(entry.id)
  const out: string[] = [c.description, ""]

  const positional = spec.positional.map((k) => spec.fields.find((f) => f.key === k)!).filter(Boolean)
  const usageArgs = positional.map((f) => {
    const name = f.kind.type === "array" ? `${f.flag}...` : f.flag
    return f.required ? `<${name}>` : `[${name}]`
  })
  out.push("Usage:", `  ${[options.prog, path, ...usageArgs, "[flags]"].join(" ")}`, "")

  if (positional.length > 0) {
    out.push("Arguments:")
    out.push(
      ...table(positional.map((f) => [`<${f.flag}>`, annotate(f, [`or --${f.flag}`])])).map((l) => `  ${l}`),
      "",
    )
  }

  const flagRows: string[][] = []
  for (const f of spec.fields) {
    if (spec.positional.includes(f.key)) continue
    flagRows.push(...fieldRows(f, ""))
  }
  if (flagRows.length > 0) out.push("Flags:", ...table(flagRows).map((l) => `  ${l}`), "")

  out.push("Global flags:", ...globalFlagLines(true), "")

  const safety = [c.readOnly ? "read-only" : "writes"]
  if (c.destructive) safety.push("destructive")
  if (c.requiresConfirmation) safety.push("requires confirmation (--yes to approve)")
  if (c.scopes.length > 0) safety.push(`scopes: ${c.scopes.join(", ")}`)
  out.push(`Safety: ${safety.join(", ")}`)
  if (entry.aliases.length > 0) out.push(`Aliases: ${entry.aliases.map(cliPath).join(", ")}`)
  out.push("")

  if (c.examples.length > 0) {
    out.push("Examples:", ...c.examples.map((e) => `  ${formatInvocation(entry, e, options)}`), "")
  }
  return finish(out)
}

/** 입력 객체 → CLI 호출 문자열 (positional · 점 플래그 · 반복 · JSON 문자열) */
export function formatInvocation(entry: RegisteredCommand, input: unknown, options: HelpOptions): string {
  const spec = cliSpec(entry)
  const parts = [options.prog, cliPath(entry.id)]
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return [...parts, "--input-json", shellQuote(JSON.stringify(input))].join(" ")
  }
  const obj = input as Record<string, unknown>
  const flags: string[] = []
  const known = new Set(spec.fields.map((f) => f.key))
  if (Object.keys(obj).some((k) => !known.has(k))) {
    return [...parts, "--input-json", shellQuote(JSON.stringify(input))].join(" ")
  }
  let positionalOpen = true
  for (const key of spec.positional) {
    const f = spec.fields.find((x) => x.key === key)!
    const v = obj[key]
    if (!positionalOpen || v === undefined) {
      positionalOpen = false
      continue
    }
    if (f.kind.type === "array" && Array.isArray(v) && key === spec.positional.at(-1)) {
      parts.push(...v.map((x) => shellQuote(String(x))))
    } else if (isScalarKind(f.kind) && isScalarValue(v)) {
      parts.push(shellQuote(String(v)))
    } else {
      positionalOpen = false
      continue
    }
    known.delete(key)
  }
  for (const f of spec.fields) {
    if (!known.has(f.key) || obj[f.key] === undefined) continue
    flags.push(...flagTokens(f, `--${f.flag}`, obj[f.key]))
  }
  return [...parts, ...flags].join(" ")
}

function flagTokens(f: CliField, flag: string, v: unknown): string[] {
  const kind = f.kind
  if (kind.type === "boolean" && typeof v === "boolean") return [v ? flag : `--no-${flag.slice(2)}`]
  if (kind.type === "array" && Array.isArray(v) && v.every(isScalarValue)) {
    return v.flatMap((x) => (kind.item.type === "boolean" ? [`${flag}=${x}`] : [flag, shellQuote(String(x))]))
  }
  if (kind.type === "object" && typeof v === "object" && v !== null && !Array.isArray(v)) {
    const entries = Object.entries(v as Record<string, unknown>)
    const subs = kind.fields
    if (entries.every(([k]) => subs.some((s) => s.key === k))) {
      return entries
        .filter(([, x]) => x !== undefined)
        .flatMap(([k, x]) => {
          const s = subs.find((y) => y.key === k)!
          return flagTokens(s, `${flag}.${s.flag}`, x)
        })
    }
  }
  if (isScalarKind(kind) && isScalarValue(v)) return [flag, shellQuote(String(v))]
  return [flag, shellQuote(JSON.stringify(v))]
}

function fieldRows(f: CliField, parent: string): string[][] {
  const name = parent === "" ? f.flag : `${parent}.${f.flag}`
  const kind = f.kind
  if (kind.type === "object") {
    const rows = [[`--${name} <json>`, annotate(f, [])]]
    for (const s of kind.fields) rows.push(...fieldRows(s, name))
    return rows
  }
  if (kind.type === "boolean") return [[`--[no-]${name}`, annotate(f, [])]]
  if (kind.type === "array") {
    const left = kind.item.type === "boolean" ? `--${name}[=true|false]` : `--${name} <${metavar(kind.item)}>`
    return [[left, annotate(f, ["repeatable"])]]
  }
  return [[`--${name} <${metavar(kind)}>`, annotate(f, [])]]
}

function metavar(kind: FieldKind): string {
  switch (kind.type) {
    case "string":
      return "string"
    case "number":
      return "number"
    case "boolean":
      return "true|false"
    case "enum":
      return kind.values.map(String).join("|")
    case "array":
      return metavar(kind.item)
    case "object":
    case "json":
      return "json"
  }
}

function annotate(f: CliField, extra: string[]): string {
  const notes: string[] = []
  if (f.required) notes.push("required")
  if (f.hasDefault) notes.push(`default: ${JSON.stringify(f.default)}`)
  notes.push(...extra)
  const tail = notes.length > 0 ? `(${notes.join(", ")})` : ""
  return [f.description ?? "", tail].filter((s) => s !== "").join(" ")
}

function globalFlagLines(command: boolean): string[] {
  const rows: string[][] = []
  if (command) rows.push(["--input-json <json>", 'Whole input as a JSON object ("-" = read stdin)'], ["-", "Read the whole input as JSON from stdin"])
  rows.push(
    ["--json", "Print the result as JSON (errors as JSON on stderr)"],
    ["--yes", "Approve confirmation requests"],
    ["-h, --help", "Show help"],
  )
  return table(rows).map((l) => `  ${l}`)
}

function isScalarKind(kind: FieldKind): kind is ScalarKind {
  return kind.type === "string" || kind.type === "number" || kind.type === "boolean" || kind.type === "enum"
}

function isScalarValue(v: unknown): v is string | number | boolean {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean"
}

/** 명령어 · 네임스페이스 ID → CLI 경로 ("users.get" → "users get") */
export function cliPath(id: string): string {
  return id.split(".").join(" ")
}

function lastSegment(id: string): string {
  return id.slice(id.lastIndexOf(".") + 1)
}

/** _index.md 첫 줄 (markdown 제목 기호 제거) */
function summaryOf(ns: NamespaceInfo | undefined): string | undefined {
  const line = ns?.description?.split("\n").find((l) => l.trim() !== "")
  return line?.replace(/^#+\s*/, "").trim()
}

/** 두 칸 간격 정렬 표. 끝 공백 제거 */
export function table(rows: readonly (readonly string[])[]): string[] {
  const widths: number[] = []
  for (const row of rows) row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, cell.length)))
  return rows.map((row) =>
    row
      .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!)))
      .join("  ")
      .trimEnd(),
  )
}

/** 셸에 그대로 붙여 넣을 수 있는 인용 */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function finish(lines: string[]): string {
  while (lines.length > 0 && lines.at(-1) === "") lines.pop()
  return `${lines.join("\n")}\n`
}
