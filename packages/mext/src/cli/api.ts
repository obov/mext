import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import { loadConfig, resolveCommandsDir, resolveRoutesDir, type MextConfig } from "../config.ts"
import type { BuildIssue } from "../errors.ts"
import { resolveApi, type ResolvedApi, type ResolvedApiVersion } from "../http/config.ts"
import {
  compareMcp,
  compareOpenApi,
  contractJson,
  mcpContract,
  openApiOperations,
  versionPath,
  type Finding,
  type McpContract,
  type OpenApiDoc,
  type OpenApiOperation,
} from "../http/contract.ts"
import { VERSION_NAME, versionNumber } from "../http/definition.ts"
import { openApiContext, openApiDocuments, type OpenApiDocuments } from "../http/openapi.ts"
import { httpPaths } from "../http/paths.ts"
import { diffSchemas } from "../http/schema-diff.ts"
import { collectVersionFiles, type VersionFileEntry } from "../http/version.ts"
import { zodCode } from "../http/zod-code.ts"
import { INSPECT_DIR } from "../inspect/profiles.ts"
import { resolveCommand, type Registry } from "../registry.ts"
import { loadRoutes } from "../route.ts"
import { loadRegistry } from "../scan.ts"
import { table } from "./help.ts"
import type { CliIo } from "./io.ts"
import { EXIT, exitCodeOf, formatError } from "./output.ts"
import { devFeedback } from "../feedback.ts"

export const API_PROG = "mext api"

/** {versionsDir}/_snapshot (specs/http.md §8.1) */
export const SNAPSHOT_DIR = "_snapshot"
const MCP_SNAPSHOT = "mcp.json"

/**
 * mext api diff · check · bump · snapshot (specs/http.md §8). 계약 = 소스 (commands/ · versions/ · mext.config.ts) 로 만든 OpenAPI 문서 · MCP 계약,
 * 기준 = {versionsDir}/_snapshot 의 커밋된 스냅샷
 */
export async function apiCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const [sub, ...rest] = argv
  if (sub === undefined || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(apiHelp())
    return sub === undefined ? EXIT.usage : EXIT.ok
  }
  const run = { diff: diffCommand, check: checkCommand, bump: bumpCommand, snapshot: snapshotCommand }[sub]
  if (run === undefined) return usage(io, `unknown subcommand "${sub}"`)
  if (rest.includes("--help") || rest.includes("-h")) {
    io.stdout.write(apiHelp())
    return EXIT.ok
  }
  try {
    return await run(rest, io)
  } catch (error) {
    io.stderr.write(formatError(error, API_PROG))
    return exitCodeOf(error)
  }
}

/* 프로젝트 · 스냅샷 */

interface Project {
  cwd: string
  config: MextConfig
  registry: Registry
  api: ResolvedApi | undefined
  /** {versionsDir}/_snapshot (절대 경로) */
  snapshots: string
  routes: readonly { path: string; file?: string }[]
  versionFiles: VersionFileEntry[]
  /** 변환 파일 · 경로 표 문제 (빌드 오류와 같은 검사). 있으면 documents 없음 */
  issues: BuildIssue[]
  documents?: OpenApiDocuments
}

/** bumped = bump 다시 실행: 앞선 bump 가 만든 current 폴더 (설정 변경 전) 는 문제로 보지 않는다 */
async function loadProject(cwd: string, bumped = false): Promise<Project> {
  const config = await loadConfig(cwd)
  const registry = await loadRegistry(resolveCommandsDir(cwd, config), devFeedback(config, cwd))
  const api = resolveApi(config.api)
  const snapshots = resolve(cwd, api?.versionsDir ?? "versions", SNAPSHOT_DIR)
  if (!api) return { cwd, config, registry, api, snapshots, routes: [], versionFiles: [], issues: [] }
  const routes = await loadRoutes(resolveRoutesDir(cwd, config))
  const versionsDir = resolve(cwd, api.versionsDir)
  const scan = await collectVersionFiles(versionsDir, registry, api)
  const currentFolder = `${basename(versionsDir)}/${api.current}`
  const { table: paths, issues } = httpPaths(registry, api, routes, scan.entries)
  const all = [...scan.issues.filter((i) => !(bumped && i.file === currentFolder)), ...issues]
  const project: Project = { cwd, config, registry, api, snapshots, routes, versionFiles: scan.entries, issues: all }
  if (all.length === 0 && paths) project.documents = openApiDocuments(registry, api, paths, openApiContext(cwd, config, api))
  return project
}

function shown(project: Project, file: string): string {
  return relative(project.cwd, file) || file
}

function readJson(file: string): Record<string, unknown> | undefined {
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
  } catch (error) {
    throw new Error(`${file}: not valid JSON (${error instanceof Error ? error.message : String(error)})`)
  }
}

function snapshotFile(project: Project, name: string): string {
  return join(project.snapshots, name === "mcp" ? MCP_SNAPSHOT : `${name}.json`)
}

/** 변환 파일 · 경로 문제가 있으면 문서를 만들 수 없다 */
function requireDocuments(project: Project): OpenApiDocuments {
  if (project.documents) return project.documents
  throw new Error(`the HTTP API has build errors:\n${project.issues.map((i) => `  ${issueText(i)}`).join("\n")}`)
}

function issueText(issue: BuildIssue): string {
  return `${issue.file !== undefined ? `${issue.file}: ` : ""}${issue.message}`
}

function today(): string {
  return new Date().toISOString().slice(0, 10)
}

/* 출력 */

function formatFindings(findings: readonly Finding[]): string {
  const lines: string[] = []
  const scopes = [...new Set(findings.map((f) => f.scope))]
  for (const scope of scopes) {
    lines.push(`${scope}:`)
    const rows = findings.filter((f) => f.scope === scope).map((f) => [f.level, f.command ?? "", f.path ?? "", f.message])
    lines.push(...table(rows).map((l) => `  ${l}`))
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`
}

function counts(findings: readonly Finding[]): { error: number; warn: number; info: number } {
  return {
    error: findings.filter((f) => f.level === "error").length,
    warn: findings.filter((f) => f.level === "warn").length,
    info: findings.filter((f) => f.level === "info").length,
  }
}

function countLine(findings: readonly Finding[]): string {
  const c = counts(findings)
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`
  return `${plural(c.error, "error")} · ${plural(c.warn, "warning")} · ${c.info} info\n`
}

function writeReport(io: CliIo, findings: readonly Finding[], json: boolean, extra: Record<string, unknown> = {}): void {
  if (json) {
    io.stdout.write(`${JSON.stringify({ ...extra, counts: counts(findings), findings }, null, 2)}\n`)
    return
  }
  io.stdout.write(formatFindings(findings))
  io.stdout.write(findings.length === 0 ? "No changes against the snapshots\n" : countLine(findings))
}

/* 인자 */

interface Parsed {
  flags: Set<string>
  values: Map<string, string>
  positional: string[]
}

function parse(argv: readonly string[], booleans: readonly string[], valued: readonly string[]): Parsed | string {
  const out: Parsed = { flags: new Set(), values: new Map(), positional: [] }
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!
    if (booleans.includes(tok)) {
      out.flags.add(tok)
      continue
    }
    const flag = valued.find((f) => tok === f || tok.startsWith(`${f}=`))
    if (flag) {
      const value = tok === flag ? argv[++i] : tok.slice(flag.length + 1)
      if (value === undefined || value === "") return `${flag} requires a value`
      out.values.set(flag, value)
      continue
    }
    if (tok.startsWith("-")) return `unknown flag ${tok}`
    out.positional.push(tok)
  }
  return out
}

function usage(io: CliIo, message: string): number {
  io.stderr.write(`error: ${message}\nRun "${API_PROG} --help" for usage.\n`)
  return EXIT.usage
}

/* diff */

async function diffCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const args = parse(argv, ["--json"], ["--from", "--to"])
  if (typeof args === "string") return usage(io, args)
  if (args.positional.length > 0) return usage(io, `unexpected argument "${args.positional[0]}"`)
  const json = args.flags.has("--json")
  const from = args.values.get("--from")
  const to = args.values.get("--to")
  const project = await loadProject(io.cwd)
  const findings: Finding[] = []
  if (from === undefined && to === undefined) {
    const mcpFile = snapshotFile(project, "mcp")
    if (project.api) {
      const file = snapshotFile(project, project.api.current)
      const snapshot = readJson(file)
      if (!snapshot) return missing(io, project, file)
      findings.push(...compareOpenApi(snapshot, currentDoc(project, project.api.current), project.api.current))
    }
    const mcp = readJson(mcpFile)
    if (mcp) findings.push(...compareMcp(mcp as unknown as McpContract, mcpContract(project.registry)))
    else if (!project.api) return missing(io, project, mcpFile)
  } else {
    if (!project.api && [from, to].some((ref) => ref !== undefined && VERSION_NAME.test(ref))) {
      io.stderr.write("error: mext.config.ts has no api, so there are no API versions to compare. Pass files instead.\n")
      return EXIT.error
    }
    const before = documentRef(project, from, "snapshot")
    const after = documentRef(project, to, "source")
    if (typeof before === "string") return missingRef(io, before)
    if (typeof after === "string") return missingRef(io, after)
    findings.push(...compareOpenApi(before.doc, after.doc, `${before.label} → ${after.label}`))
  }
  writeReport(io, findings, json)
  return EXIT.ok
}

function missing(io: CliIo, project: Project, file: string): number {
  io.stderr.write(`error: no snapshot at ${shown(project, file)}. Run "${API_PROG} snapshot" and commit the result.\n`)
  return EXIT.error
}

function missingRef(io: CliIo, message: string): number {
  io.stderr.write(`error: ${message}\n`)
  return EXIT.error
}

function currentDoc(project: Project, version: string): OpenApiDoc {
  const doc = requireDocuments(project).get(version)
  if (!doc) throw new Error(`${version} is not an active API version`)
  return JSON.parse(doc.json) as OpenApiDoc
}

/** --from · --to: v<N> = 스냅샷 (from) 또는 소스로 만든 문서 (to), 그 외 = 파일 경로. 생략 = current. 문제 = 메시지 */
function documentRef(project: Project, ref: string | undefined, side: "snapshot" | "source"): { doc: OpenApiDoc; label: string } | string {
  const version = ref ?? project.api?.current
  if (version !== undefined && VERSION_NAME.test(version)) {
    if (side === "source") {
      if (!project.api!.versions.some((v) => v.name === version && v.status !== "retired")) return `${version} is not an active API version`
      return { doc: currentDoc(project, version), label: `${version} (source)` }
    }
    const file = snapshotFile(project, version)
    const doc = readJson(file)
    return doc ? { doc, label: shown(project, file) } : `no snapshot at ${shown(project, file)}`
  }
  const file = resolve(project.cwd, ref!)
  const doc = readJson(file)
  return doc ? { doc, label: shown(project, file) } : `no such file: ${ref}`
}

/* check */

async function checkCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const args = parse(argv, ["--json", "--strict"], [])
  if (typeof args === "string") return usage(io, args)
  if (args.positional.length > 0) return usage(io, `unexpected argument "${args.positional[0]}"`)
  const json = args.flags.has("--json")
  const strict = args.flags.has("--strict")
  const project = await loadProject(io.cwd)
  const findings = await checkFindings(project)
  const c = counts(findings)
  const ok = c.error === 0 && (!strict || c.warn === 0)
  writeReport(io, findings, json, { ok })
  if (!json) {
    const api = project.api
    if (api && findings.some((f) => f.scope === api.current && f.level === "error")) {
      const next = `v${versionNumber(api.current)! + 1}`
      io.stdout.write(
        `${api.current} has breaking changes: keep the old shape with "${API_PROG} bump ${next}", or follow the meaning-change steps (specs/http.md §7).\n`,
      )
    }
    if (findings.some((f) => f.scope === "mcp" && f.level === "error")) {
      io.stdout.write(
        `MCP · CLI break: add the new shape under a new command ID and keep the old one with deprecated: { replacement }. "${API_PROG} snapshot --force" accepts the break.\n`,
      )
    }
    if (strict && c.error === 0 && c.warn > 0) io.stdout.write("--strict: warnings fail the check\n")
  }
  return ok ? EXIT.ok : EXIT.error
}

/** §8.3 check 1 ~ 5. api 없음 = MCP · 시나리오만 */
async function checkFindings(project: Project): Promise<Finding[]> {
  const findings: Finding[] = []
  const config = (level: Finding["level"], message: string): void => {
    findings.push({ level, scope: "config", message })
  }
  const api = project.api
  if (api) {
    for (const issue of project.issues) config("error", issueText(issue))
    const now = today()
    for (const version of api.versions) {
      if (version.status === "retired") continue
      if (version.status === "deprecated" && version.sunset !== undefined && version.sunset < now) {
        config("warn", `${version.name}: sunset ${version.sunset} has passed. Retire it (status: "retired")`)
      }
      const file = snapshotFile(project, version.name)
      const snapshot = readJson(file)
      if (!snapshot) {
        config(
          "error",
          version.status === "current"
            ? `${version.name}: no snapshot (${shown(project, file)}). Run "${API_PROG} snapshot"`
            : `${version.name}: no frozen snapshot (${shown(project, file)}). "${API_PROG} bump" writes it; restore it from git history`,
        )
        continue
      }
      const doc = project.documents?.get(version.name)
      if (doc) findings.push(...compareOpenApi(snapshot, JSON.parse(doc.json) as OpenApiDoc, version.name))
    }
  }
  const mcpFile = snapshotFile(project, "mcp")
  const mcp = readJson(mcpFile)
  if (mcp) findings.push(...compareMcp(mcp as unknown as McpContract, mcpContract(project.registry)))
  else config("error", `mcp: no snapshot (${shown(project, mcpFile)}). Run "${API_PROG} snapshot"`)
  // output 스키마 없는 명령어 = 출력 깨짐을 판정할 수 없다 (명령어마다 1회)
  for (const entry of project.registry.commands.values()) {
    if (entry.outputSchema === undefined) {
      findings.push({ level: "warn", scope: api?.current ?? "mcp", command: entry.id, message: "no output schema (output changes cannot be judged)" })
    }
  }
  findings.push(...(await scenarioFindings(project.cwd, project.registry)))
  return findings
}

/**
 * inspect/scenarios/*.json (specs/inspector.md §4) 의 call 단계 대조 (§8.3 check 4): 명령어 · 별칭이 있음, input 이 입력 스키마에 맞음.
 * {{변수}} 자리 (와 그 아래) 의 문제는 건너뛴다. 서버 · 실행 없이 Zod 검증만
 */
export async function scenarioFindings(cwd: string, registry: Registry): Promise<Finding[]> {
  // scenario.ts 의 SCENARIOS_DIR (inspector 코드를 import 하지 않는다)
  const dir = join(resolve(cwd), INSPECT_DIR, "scenarios")
  if (!existsSync(dir)) return []
  const findings: Finding[] = []
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
  for (const name of files) {
    const path = `${INSPECT_DIR}/scenarios/${name}`
    let value: unknown
    try {
      value = JSON.parse(readFileSync(join(dir, name), "utf8"))
    } catch {
      findings.push({ level: "error", scope: "scenario", path, message: "not valid JSON" })
      continue
    }
    const steps = isRecord(value) && Array.isArray(value.steps) ? (value.steps as unknown[]) : []
    for (const [i, step] of steps.entries()) {
      if (!isRecord(step) || typeof step.call !== "string") continue
      const at = `${path} step ${i + 1}`
      const entry = resolveCommand(registry, step.call)
      if (!entry) {
        findings.push({ level: "error", scope: "scenario", command: step.call, path: at, message: "not a command" })
        continue
      }
      const input = isRecord(step.input) ? step.input : {}
      try {
        const result = await entry.command.input.safeParseAsync(input)
        if (result.success) continue
        for (const issue of result.error.issues) {
          if (placeholderAt(input, issue.path)) continue
          const field = issue.path.map(String).join(".")
          findings.push({ level: "error", scope: "scenario", command: entry.id, path: at, message: `input${field === "" ? "" : `.${field}`}: ${issue.message}` })
        }
      } catch (error) {
        findings.push({ level: "warn", scope: "scenario", command: entry.id, path: at, message: `input check failed: ${error instanceof Error ? error.message : String(error)}` })
      }
    }
  }
  return findings
}

const PLACEHOLDER = /\{\{[^}]+\}\}/

/** 경로 위 (또는 그 자리) 가 {{변수}} 문자열 */
function placeholderAt(value: unknown, path: readonly PropertyKey[]): boolean {
  let current = value
  for (const key of path) {
    if (typeof current === "string") return PLACEHOLDER.test(current)
    if (current === null || typeof current !== "object") return false
    current = (current as Record<PropertyKey, unknown>)[key]
  }
  return typeof current === "string" && PLACEHOLDER.test(current)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/* snapshot */

async function snapshotCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const args = parse(argv, ["--force"], [])
  if (typeof args === "string") return usage(io, args)
  if (args.positional.length > 0) return usage(io, `unexpected argument "${args.positional[0]}"`)
  const force = args.flags.has("--force")
  const project = await loadProject(io.cwd)
  const api = project.api
  const writes: { file: string; json: string }[] = []
  const breaks: Finding[] = []
  if (api) {
    const documents = requireDocuments(project)
    const doc = documents.get(api.current)!
    const file = snapshotFile(project, api.current)
    const old = readJson(file)
    if (old) breaks.push(...compareOpenApi(old, JSON.parse(doc.json) as OpenApiDoc, api.current).filter((f) => f.level === "error"))
    writes.push({ file, json: doc.json })
    // 굳힌 스냅샷이 없는 deprecated 버전 (스냅샷 도입 전 버전) = 지금 문서로. 있으면 건드리지 않는다
    for (const version of api.versions) {
      if (version.status !== "deprecated") continue
      const frozen = snapshotFile(project, version.name)
      if (!existsSync(frozen)) writes.push({ file: frozen, json: documents.get(version.name)!.json })
    }
  }
  const mcpFile = snapshotFile(project, "mcp")
  const contract = mcpContract(project.registry)
  const old = readJson(mcpFile)
  if (old) breaks.push(...compareMcp(old as unknown as McpContract, contract).filter((f) => f.level === "error"))
  writes.push({ file: mcpFile, json: contractJson(contract) })
  if (breaks.length > 0 && !force) {
    io.stderr.write(formatFindings(breaks))
    io.stderr.write(`error: ${breaks.length} breaking change${breaks.length === 1 ? "" : "s"} against the snapshots. Not written; "${API_PROG} snapshot --force" accepts them.\n`)
    return EXIT.error
  }
  for (const { file, json } of writes) {
    const same = existsSync(file) && readFileSync(file, "utf8") === json
    if (!same) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, json)
    }
    io.stdout.write(`${same ? "Unchanged" : "Wrote"} ${shown(project, file)}\n`)
  }
  return EXIT.ok
}

/* bump */

async function bumpCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const args = parse(argv, ["--dry-run"], [])
  if (typeof args === "string") return usage(io, args)
  if (args.positional.length !== 1) return usage(io, "bump takes the next version (e.g. mext api bump v3)")
  const next = args.positional[0]!
  const dryRun = args.flags.has("--dry-run")
  const project = await loadProject(io.cwd, true)
  const api = project.api
  if (!api) {
    io.stderr.write(`error: mext.config.ts has no api, so there is no API version to bump. Add api (specs/http.md §2).\n`)
    return EXIT.error
  }
  const expected = `v${versionNumber(api.current)! + 1}`
  if (next !== expected) return usage(io, `the next version after ${api.current} is ${expected} (got "${next}")`)
  const current = api.current
  const frozenFile = snapshotFile(project, current)
  const frozen = readJson(frozenFile)
  if (!frozen) return missing(io, project, frozenFile)
  const now = JSON.parse(requireDocuments(project).get(current)!.json) as OpenApiDoc
  const findings = compareOpenApi(frozen, now, current).filter((f) => f.level === "error")
  const broken = [...new Set(findings.map((f) => f.command!))].sort()

  // 1. 깨진 명령어
  if (broken.length === 0) io.stdout.write(`No breaking changes in ${current} against ${shown(project, frozenFile)}\n`)
  else {
    io.stdout.write(`Breaking changes in ${current} against ${shown(project, frozenFile)}:\n`)
    io.stdout.write(formatFindings(findings).split("\n").slice(1).join("\n"))
  }

  // 2. 변환 파일 뼈대 · 3. 스냅샷
  if (!dryRun) {
    const before = openApiOperations(frozen)
    const after = openApiOperations(now)
    const dir = resolve(project.cwd, api.versionsDir, current)
    for (const id of broken) {
      const old = before.get(id)!
      const cur = after.get(id)
      if (!cur) {
        io.stdout.write(`Skipped ${id}: not in ${next}. To keep it in ${current} only, keep the command with http: { until: "${current}" }\n`)
        continue
      }
      const skeleton = versionSkeleton({
        id,
        current,
        next,
        snapshot: shown(project, frozenFile),
        before: frozen,
        after: now,
        old,
        cur,
        findings: findings.filter((f) => f.command === id),
      })
      if (skeleton === undefined) {
        io.stdout.write(`Skipped ${id}: only safety changes (readOnly · scopes · approval), which a version file cannot convert\n`)
        continue
      }
      const file = join(dir, ...id.split(".")) + ".ts"
      if (existsSync(file)) {
        io.stdout.write(`Kept ${shown(project, file)} (exists)\n`)
        continue
      }
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, skeleton)
      io.stdout.write(`Wrote ${shown(project, file)}\n`)
    }
    const nextApi = bumpedApi(api, next)
    const { table: paths, issues } = httpPaths(project.registry, nextApi, project.routes, project.versionFiles)
    if (issues.length > 0 || !paths) throw new Error(`cannot build ${next}:\n${issues.map((i) => `  ${issueText(i)}`).join("\n")}`)
    const doc = openApiDocuments(project.registry, nextApi, paths, openApiContext(project.cwd, project.config, nextApi)).get(next)!
    const nextFile = snapshotFile(project, next)
    mkdirSync(dirname(nextFile), { recursive: true })
    writeFileSync(nextFile, doc.json)
    io.stdout.write(`Kept ${shown(project, frozenFile)} (frozen ${current} contract)\nWrote ${shown(project, nextFile)}\n`)
  }

  // 4. 설정 변경 (파일은 고치지 않는다)
  const lines = [
    "",
    `Next: change api.versions in mext.config.ts (${API_PROG} bump does not edit it):`,
    "  versions: {",
    ...bumpedApi(api, next).versions.map((v) => `    ${v.name}: ${versionLiteral(v)},`),
    "  },",
  ]
  if (!dryRun && broken.length > 0) lines.push(`Then write up · down in ${api.versionsDir}/${current}/ and run "${API_PROG} check".`)
  io.stdout.write(`${lines.join("\n")}\n`)
  return EXIT.ok
}

function bumpedApi(api: ResolvedApi, next: string): ResolvedApi {
  const versions: ResolvedApiVersion[] = api.versions.map((v) =>
    v.name === api.current ? { name: v.name, number: v.number, status: "deprecated", deprecatedAt: today() } : v,
  )
  versions.push({ name: next, number: versionNumber(next)!, status: "current" })
  return { ...api, current: next, versions }
}

function versionLiteral(v: ResolvedApiVersion): string {
  const parts = [`status: "${v.status}"`]
  if (v.deprecatedAt !== undefined) parts.push(`deprecatedAt: "${v.deprecatedAt}"`)
  if (v.sunset !== undefined) parts.push(`sunset: "${v.sunset}"`)
  return `{ ${parts.join(", ")} }`
}

interface SkeletonInput {
  id: string
  current: string
  next: string
  /** 굳힌 스냅샷 파일 (표시용) */
  snapshot: string
  before: OpenApiDoc
  after: OpenApiDoc
  old: OpenApiOperation
  cur: OpenApiOperation
  findings: readonly Finding[]
}

/**
 * 변환 파일 뼈대 (§8.3 bump 2, D4). 깨진 부분만: input · up (입력 · 위치) · output · down (출력) · http (method · path · errors).
 * 스키마 = 굳힌 스냅샷을 Zod 코드로 (zod-code.ts). 안전성만 깨짐 = 없음 (변환 파일로 고칠 수 없다)
 */
function versionSkeleton(s: SkeletonInput): string | undefined {
  const { id, current, next, old, cur } = s
  const moved = Object.entries(old.locations).some(([name, where]) => cur.locations[name] !== undefined && cur.locations[name] !== where)
  const inputBroken = moved || diffSchemas(old.input, cur.input, "input").some((c) => c.level === "error")
  const outputBroken = diffSchemas(old.output, cur.output, "output").some((c) => c.level === "error")
  const http: string[] = []
  if (old.method !== cur.method) http.push(`method: "${old.method}"`)
  const oldPath = versionPath(s.before, old.path)
  if (oldPath !== versionPath(s.after, cur.path)) http.push(`path: ${JSON.stringify(oldPath)}`)
  const errors = Object.entries(old.errors).filter(([code, status]) => cur.errors[code] !== undefined && cur.errors[code] !== status)
  if (errors.length > 0) http.push(`errors: { ${errors.map(([code, status]) => `${code}: ${status}`).join(", ")} }`)
  if (!inputBroken && !outputBroken && http.length === 0) return undefined

  const lines = [
    `import { z } from "zod"`,
    `import { defineVersion } from "@obov/mext"`,
    "",
    `// ${id}: the ${current} shape <-> ${next}. Written by mext api bump ${next} from ${s.snapshot}.`,
    `// Breaking changes in ${next}:`,
    ...s.findings.map((f) => `//   ${f.path !== undefined ? `${f.path}: ` : ""}${f.message}`),
    "// Write up · down (or delete the parts that need no conversion), then run mext api check.",
    "",
    "export default defineVersion({",
  ]
  if (inputBroken) {
    lines.push(
      `  input: ${zodCode(old.input, "input", "  ")},`,
      "  up: (_input) => {",
      `    throw new Error(${JSON.stringify(`TODO: ${id} ${current} input -> ${next} input`)})`,
      "  },",
    )
  }
  if (outputBroken) {
    lines.push(
      `  output: ${zodCode(old.output, "output", "  ")},`,
      "  down: (_output) => {",
      `    throw new Error(${JSON.stringify(`TODO: ${id} ${next} output -> ${current} output`)})`,
      "  },",
    )
  }
  if (http.length > 0) lines.push(`  http: { ${http.join(", ")} },`)
  lines.push("})", "")
  return lines.join("\n")
}

export function apiHelp(): string {
  const lines = [
    "Check the HTTP API and MCP · CLI contracts against committed snapshots ({versionsDir}/_snapshot, specs/http.md §8).",
    "",
    "Usage:",
    `  ${API_PROG} diff [--from <ver|file>] [--to <ver|file>] [--json]`,
    `  ${API_PROG} check [--json] [--strict]`,
    `  ${API_PROG} bump <next version> [--dry-run]`,
    `  ${API_PROG} snapshot [--force]`,
    "",
    "Subcommands:",
    ...table([
      ["diff", "Breaking · warning · safe changes, snapshot vs source (default: current and mcp). Always exit 0"],
      ["check", "CI: current, deprecated versions, MCP · CLI rules, inspect/scenarios, config. Exit 1 on errors"],
      ["bump", "Version files for the broken commands, frozen snapshot, the api.versions change to make"],
      ["snapshot", "Accept the current contract (refused on breaking changes without --force)"],
    ]).map((l) => `  ${l}`),
    "",
    "Flags:",
    ...table([
      ["--from <ver|file>", "diff: before (v<N> = its snapshot, default: current snapshot)"],
      ["--to <ver|file>", "diff: after (v<N> = generated from the source, default: current)"],
      ["--json", "Machine-readable findings"],
      ["--strict", "check: warnings fail too"],
      ["--dry-run", "bump: list the broken commands and the config change only"],
      ["--force", "snapshot: accept breaking changes"],
      ["-h, --help", "Show help"],
    ]).map((l) => `  ${l}`),
  ]
  return `${lines.join("\n")}\n`
}
