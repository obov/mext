import { readFileSync, statSync } from "node:fs"
import { extname, posix, resolve } from "node:path"
import { rasterSize } from "../brand-images.ts"
import { CLAUDE_MARKETPLACE_FILE, claudeMarketplaceNameProblem } from "../catalog.ts"
import type { BuildIssue } from "../errors.ts"
import { collectSkills, SKILLS_DIR, skillsOptionsFor } from "../skills.ts"
import { pluginPathProblem } from "./agent-plugins.ts"
import { addPluginDocFiles, emitPluginFeatures, featureNames, isRecord, passthroughEntries, json, pathValues, pick, TargetUsageError, type TargetBundle, type TargetInput, type TargetWarning } from "./common.ts"

/**
 * claude target (specs/extensions.md §5.2): plugin 설정 · 카탈로그 → Claude plugin 루트 (메모리).
 * .claude-plugin/plugin.json (공통 필드 + com.anthropic 기능 emit 최상위 병합) · .mcp.json (고정 URL http 서버) · skills/ ·
 * 기능 emit 파일 (marketplace.json · icon). Chat · Cowork · Code 가 모두 설치하는 구성만 만든다 (bin/ · stdio 서버 · userConfig 없음).
 * 쓰기 전 T2 검사 (INVALID_PLUGIN) · Skill 검사 (INVALID_SKILL)
 */

export const CLAUDE_MANIFEST_FILE = ".claude-plugin/plugin.json"
export const CLAUDE_MCP_FILE = ".mcp.json"

/** plugin.json 최상위 키 = Claude plugins-reference "Fields" 표 (순서 = 출력 순서). 그 밖 = INVALID_PLUGIN */
const MANIFEST_KEYS = [
  "$schema",
  "name",
  "displayName",
  "version",
  "description",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "metadata",
  "icon",
  "documentationUrl",
  "supportUrl",
  "privacyPolicyUrl",
  "termsOfServiceUrl",
  "defaultEnabled",
  "engines",
  "dependencies",
  "network",
  "userConfig",
  "types",
  "channels",
  "skills",
  "commands",
  "agents",
  "hooks",
  "mcpServers",
  "lspServers",
  "outputStyles",
  "workflows",
  "experimental",
]
/** plugin 설정 공통 필드 (기능 emit 금지) */
const COMMON_KEYS = ["name", "version", "description", "author", "homepage", "repository", "license", "keywords"]
const STRING_KEYS = ["displayName", "version", "description", "homepage", "repository", "license", "icon", "documentationUrl", "supportUrl", "privacyPolicyUrl", "termsOfServiceUrl"]

/** Claude 디렉터리 README 최소 단어 수 (claude plugin validate --profile directory) */
const README_MIN_WORDS = 40
/** Chat · Cowork plugin 한도 (claude.com docs plugins/platform-support) */
const MAX_FILES = 5000
const MAX_BYTES = 200 * 1000 * 1000
/** Anthropic 디렉터리 icon 규칙 (claude plugin validate 2.1.333 ICON_MISSING Fix 원문) */
const ICON_MAX_BYTES = 2 * 1000 * 1000
const ICON_MIN_SIDE = 512
const ICON_MAX_SIDE = 2048

/** claude target 묶음 (메모리). 같은 입력 = 같은 바이트 */
export function claudeTarget(input: TargetInput): TargetBundle {
  const plugin = input.plugin
  if (plugin === undefined) throw new TargetUsageError("--target claude needs plugin in mext.config.ts (plugin: { name, … })")
  const issues: BuildIssue[] = []
  const warnings: TargetWarning[] = []
  const files = new Map<string, Uint8Array>()
  const fail = (message: string): void => void issues.push({ code: "INVALID_PLUGIN", message })
  const warn = (message: string): void => void warnings.push({ code: "PLUGIN_TARGET", message })
  const reserved = (path: string): boolean => path === CLAUDE_MANIFEST_FILE || path === CLAUDE_MCP_FILE || path === SKILLS_DIR || path.startsWith(`${SKILLS_DIR}/`)

  // com.anthropic 기능 emit = plugin.json 최상위 (공통 필드 키 = 설정 소유)
  const emitted: Record<string, unknown> = {}
  emitPluginFeatures(input, plugin, "claude", {
    into: () => emitted,
    where: (_ns, key) => `${CLAUDE_MANIFEST_FILE} ${key}`,
    reserved,
    files,
    fail,
    warnings,
  })
  for (const key of Object.keys(emitted)) {
    if (COMMON_KEYS.includes(key)) fail(`${CLAUDE_MANIFEST_FILE}: ${key} comes from plugin.${key} in mext.config.ts (a feature cannot set it)`)
  }

  const common: Record<string, unknown> = {
    name: plugin.name,
    ...(plugin.version !== undefined ? { version: plugin.version } : {}),
    ...(plugin.description !== undefined ? { description: plugin.description } : {}),
    ...(plugin.author !== undefined ? { author: pick(plugin.author, ["name", "email", "url"]) } : {}),
    ...(plugin.homepage !== undefined ? { homepage: plugin.homepage } : {}),
    ...(plugin.repository !== undefined ? { repository: plugin.repository } : {}),
    ...(plugin.license !== undefined ? { license: plugin.license } : {}),
    ...(plugin.keywords !== undefined ? { keywords: [...plugin.keywords] } : {}),
  }
  const merged: Record<string, unknown> = { ...emitted, ...common }
  // Claude Fields 표 순서. 표 밖 키 = 뒤 (검사가 오류로 보고한다)
  const manifest = Object.fromEntries(
    [...MANIFEST_KEYS.filter((k) => k in merged), ...Object.keys(merged).filter((k) => !MANIFEST_KEYS.includes(k))].map((k) => [k, merged[k]]),
  )

  // Skill 먼저 묶는다: plugin.json 경로 값이 skills/ 를 가리킬 수 있다
  const skills = collectSkills(input.cwd, { ...(input.registry ? { registry: input.registry } : {}), ...skillsOptionsFor(input.skills, "claude") })
  for (const skill of skills.skills) {
    for (const file of skill.files) files.set(`${SKILLS_DIR}/${skill.name}/${file}`, readFileSync(resolve(skill.dir, file)))
  }

  // README · LICENSE (Claude 디렉터리 제출 요건). README 40 단어 미만 = 경고 (specs/extensions.md §5.2)
  const readme = addPluginDocFiles(input, plugin, files, fail)
  if (readme !== undefined) {
    const words = new TextDecoder().decode(readme).split(/\s+/).filter((w) => w !== "").length
    if (words < README_MIN_WORDS) warn(`README.md (plugin.readme ${plugin.readme}): ${words} word${words === 1 ? "" : "s"}; the Claude directory needs at least ${README_MIN_WORDS} words`)
  }

  for (const p of claudeManifestProblems(manifest)) fail(p)
  // 통로 키 (specs/extensions.md §3.5): 정식 키 뒤 사전순. 아는 키 = 오류 (덮어쓰지 않는다), 그 외 = 경고하고 그대로
  const builtin = featureNames(input, "com.anthropic")
  const passed: string[] = []
  for (const [key, value] of passthroughEntries(input, plugin, "com.anthropic", "manifestExtra")) {
    const at = `com.anthropic/manifestExtra: "${key}"`
    if (COMMON_KEYS.includes(key)) fail(`${at} is a known plugin.json key; use plugin.${key}`)
    else if (builtin.includes(key) || key in emitted) fail(`${at} is a known plugin.json key; use extensions["com.anthropic"].${key}`)
    else if (MANIFEST_KEYS.includes(key)) fail(`${at} is a known plugin.json key that mext does not build (specs/extensions.md §5.2)`)
    else {
      manifest[key] = value
      passed.push(key)
      warnings.push({ code: "PLUGIN_PASSTHROUGH", message: `${at} is passed through unchecked (not in the Claude Fields table)` })
    }
  }
  for (const message of claudeNameWarnings(plugin.name)) warn(message)
  // 경로 값 = 루트 안 · 묶음에 있는 파일 또는 폴더 (Claude 컴포넌트 경로는 "./styles/" 처럼 폴더도 받는다)
  for (const [where, path] of Object.entries(emitted).flatMap(([key, value]) => pathValues(value, `${CLAUDE_MANIFEST_FILE}: ${key}`))) {
    const trimmed = path.length > 2 ? path.replace(/\/$/, "") : path
    const problem = pluginPathProblem(trimmed)
    const file = trimmed.slice(2)
    if (problem !== undefined) fail(`${where} ${problem}`)
    else if (!files.has(file) && ![...files.keys()].some((f) => f.startsWith(`${file}/`))) fail(`${where} points to ${path}, which is not in the bundle`)
  }
  const icon = typeof manifest.icon === "string" ? files.get(manifest.icon.slice(2)) : undefined
  // 경고 = 원본 경로 (사용자가 고칠 파일)
  const iconSource = (plugin.extensions?.["com.anthropic"] as { icon?: unknown } | undefined)?.icon
  if (icon !== undefined) for (const p of claudeIconProblems(typeof iconSource === "string" ? iconSource : (manifest.icon as string), icon)) warn(`com.anthropic/icon: ${p}`)
  files.set(CLAUDE_MANIFEST_FILE, json(manifest))

  // 고정 URL 원격 서버 (Chat · Cowork · Code 모두 로드). headers · 인증 설정 없음 (설치하는 모든 사람에게 가는 파일)
  if (plugin.mcp !== undefined) {
    const server = input.serverName ?? plugin.name
    const config = { mcpServers: { [server]: { type: "http", url: plugin.mcp.url } } }
    for (const p of claudeMcpProblems(config)) fail(p)
    if (new URL(plugin.mcp.url).protocol === "http:") {
      warn(`${CLAUDE_MCP_FILE}: ${server} url ${plugin.mcp.url} is loopback http: Chat and Cowork connect to connectors from Anthropic's servers, so only Claude Code reaches it (use the public https URL)`)
    }
    files.set(CLAUDE_MCP_FILE, json(config))
  }

  const marketplace = files.get(CLAUDE_MARKETPLACE_FILE)
  if (marketplace !== undefined) {
    const parsed = parseJson(marketplace)
    const result = claudeMarketplaceProblems(parsed, plugin.name)
    for (const p of result.problems) fail(p)
    for (const w of result.warnings) warn(w)
  }

  issues.push(...skills.issues)
  warnings.push(...skills.warnings)

  const sorted = new Map([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  for (const p of claudeFileProblems(sorted)) fail(p)
  // Claude 디렉터리 제한 파일 (specs/extensions.md §5.2). Verified 조직 = 끈다
  if ((plugin.extensions?.["com.anthropic"] as { verifiedOrganization?: unknown } | undefined)?.verifiedOrganization !== true) {
    const executable = new Set(skills.skills.flatMap((s) => s.files.filter((f) => isExecutable(resolve(s.dir, f))).map((f) => `${SKILLS_DIR}/${s.name}/${f}`)))
    const restricted = claudeRestrictedFiles([...sorted.keys()], executable)
    if (restricted.length > 0) {
      const shown = restricted.slice(0, RESTRICTED_SHOWN).join(", ") + (restricted.length > RESTRICTED_SHOWN ? ` and ${restricted.length - RESTRICTED_SHOWN} more` : "")
      warn(
        `${restricted.length} file${restricted.length === 1 ? "" : "s"} the Claude directory accepts only from Verified organizations: ${shown}. ` +
          'Exclude them from the claude bundle (skills.targets.claude.exclude) or from every bundle (skills.exclude); a Verified organization can set extensions["com.anthropic"].verifiedOrganization: true',
      )
    }
  }
  return {
    target: "claude",
    name: plugin.name,
    ...(plugin.version !== undefined ? { version: plugin.version } : {}),
    files: sorted,
    skills: skills.skills.map((s) => s.name),
    mcp: sorted.has(CLAUDE_MCP_FILE),
    app: false,
    ...(passed.length > 0 ? { passthrough: passed } : {}),
    issues,
    warnings,
  }
}

/** .claude-plugin/plugin.json 위반 (plugins-reference "Fields"). 빈 배열 = 통과 */
export function claudeManifestProblems(manifest: unknown): string[] {
  const at = CLAUDE_MANIFEST_FILE
  if (!isRecord(manifest)) return [`${at} must be a JSON object`]
  const problems: string[] = []
  for (const key of Object.keys(manifest)) if (!MANIFEST_KEYS.includes(key)) problems.push(`${at}: unknown top-level key ${key} (Claude Code drops it)`)
  const name = manifest.name
  if (typeof name !== "string" || name.trim() === "") problems.push(`${at}: name must be a non-empty string`)
  else {
    const reserved = claudeReservedName(name)
    if (reserved !== undefined) problems.push(`${at}: name "${name}" is reserved: it passes as one of Anthropic's own (${reserved})`)
  }
  for (const key of STRING_KEYS) if (manifest[key] !== undefined && typeof manifest[key] !== "string") problems.push(`${at}: ${key} must be a string`)
  if (typeof manifest.homepage === "string" && !URL.canParse(manifest.homepage)) problems.push(`${at}: homepage must be a URL`)
  if (manifest.author !== undefined) {
    if (!isRecord(manifest.author)) problems.push(`${at}: author must be an object`)
    else {
      if (typeof manifest.author.name !== "string" || manifest.author.name.trim() === "") problems.push(`${at}: author.name is required (Claude plugin author = { name, email?, url? })`)
      for (const [key, value] of Object.entries(manifest.author)) {
        if (!["name", "email", "url"].includes(key)) problems.push(`${at}: unknown author key ${key}`)
        else if (typeof value !== "string") problems.push(`${at}: author.${key} must be a string`)
      }
    }
  }
  if (manifest.keywords !== undefined && (!Array.isArray(manifest.keywords) || !manifest.keywords.every((k) => typeof k === "string"))) {
    problems.push(`${at}: keywords must be an array of strings`)
  }
  return problems
}

/**
 * Claude 예약 plugin 이름 (plugins-reference "name"): 대소문자 무시 · 구분자 연속 = 하나.
 * 접두 claude- · anthropic- · anthropics- · cc-plugin- · 정확히 claude · anthropic · anthropics · claude-code · claude-mods ·
 * official 이 claude · anthropic 옆. 해당 = 이유, 아님 = undefined
 */
function claudeReservedName(name: string): string | undefined {
  const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  const joined = words.join("-")
  const prefix = ["claude-", "anthropic-", "anthropics-", "cc-plugin-"].find((p) => joined.startsWith(p))
  if (prefix !== undefined) return `starts with ${prefix}`
  if (["claude", "anthropic", "anthropics", "claude-code", "claude-mods"].includes(joined)) return `is ${joined}`
  const official = words.findIndex((w, i) => w === "official" && ["claude", "anthropic"].some((b) => words[i - 1] === b || words[i + 1] === b))
  if (official >= 0) return "puts official beside claude or anthropic"
  return undefined
}

/** 예약은 아니지만 claude · anthropic · anthropics 단어가 있는 이름 = 경고 (validate "reads as one of Anthropic's own") */
function claudeNameWarnings(name: string): string[] {
  if (claudeReservedName(name) !== undefined) return []
  const words = name.toLowerCase().split(/[^a-z0-9]+/)
  return words.some((w) => ["claude", "anthropic", "anthropics"].includes(w)) ? [`plugin name "${name}" reads as one of Anthropic's own (claude plugin validate warns)`] : []
}

/** .mcp.json 위반. mext 가 만드는 형식 = { mcpServers: { <이름>: { type: "http", url } } } */
export function claudeMcpProblems(config: unknown): string[] {
  const at = CLAUDE_MCP_FILE
  if (!isRecord(config)) return [`${at} must be a JSON object`]
  const problems: string[] = []
  for (const key of Object.keys(config)) if (key !== "mcpServers") problems.push(`${at}: unknown top-level key ${key}`)
  if (!isRecord(config.mcpServers)) return [...problems, `${at}: mcpServers must be an object`]
  for (const [name, server] of Object.entries(config.mcpServers)) {
    const where = `${at}: mcpServers["${name}"]`
    if (!isRecord(server)) {
      problems.push(`${where} must be an object`)
      continue
    }
    if (server.type !== "http") problems.push(`${where}.type must be "http" (a fixed-URL remote server loads in Chat, Cowork and Claude Code)`)
    for (const key of Object.keys(server)) if (!["type", "url"].includes(key)) problems.push(`${where}: unknown key ${key}`)
    if (typeof server.url !== "string" || !URL.canParse(server.url)) problems.push(`${where}.url must be an absolute URL`)
  }
  return problems
}

/** marketplace.json 위반 · 경고 (marketplace-reference). 항목 = 이 plugin 하나 (source "./") */
export function claudeMarketplaceProblems(marketplace: unknown, pluginName: string): { problems: string[]; warnings: string[] } {
  const at = CLAUDE_MARKETPLACE_FILE
  if (!isRecord(marketplace)) return { problems: [`${at} must be a JSON object`], warnings: [] }
  const problems: string[] = []
  const warnings: string[] = []
  const name = marketplace.name
  const nameProblem = typeof name === "string" ? claudeMarketplaceNameProblem(name) : "must be a string"
  if (nameProblem !== undefined) problems.push(`${at}: name ${nameProblem}`)
  const owner = marketplace.owner
  if (!isRecord(owner) || typeof owner.name !== "string" || owner.name.trim() === "") {
    problems.push(`${at}: owner.name is required (set extensions["com.anthropic"].marketplace.owner or plugin.author.name)`)
  }
  if (marketplace.description === undefined) warnings.push(`${at}: no description (set marketplace.description or plugin.description; claude plugin validate warns)`)
  const plugins = marketplace.plugins
  const entry = Array.isArray(plugins) && plugins.length === 1 && isRecord(plugins[0]) ? plugins[0] : undefined
  if (entry === undefined) problems.push(`${at}: plugins must list this plugin once`)
  else {
    if (entry.name !== pluginName) problems.push(`${at}: plugins[0].name ${JSON.stringify(entry.name)} must equal plugin.json name "${pluginName}"`)
    if (entry.source !== "./") problems.push(`${at}: plugins[0].source must be "./" (the plugin root is the marketplace root)`)
  }
  return { problems, warnings }
}

/** 묶음 파일 규칙: bin/ 없음 (Chat · Cowork 설치 거부) · Chat · Cowork plugin 한도 */
function claudeFileProblems(files: ReadonlyMap<string, Uint8Array>): string[] {
  const problems: string[] = []
  const bin = [...files.keys()].find((f) => f.startsWith("bin/"))
  if (bin !== undefined) problems.push(`${bin}: a top-level bin/ directory stops Chat and Cowork from installing the plugin`)
  if (files.size > MAX_FILES) problems.push(`the plugin has ${files.size} files (Chat and Cowork accept at most ${MAX_FILES})`)
  const total = [...files.values()].reduce((sum, b) => sum + b.byteLength, 0)
  if (total > MAX_BYTES) problems.push(`the plugin is ${total} bytes (Chat and Cowork accept at most 200 MB)`)
  return problems
}

/** Anthropic 디렉터리 icon 규칙: 정사각형 PNG · JPEG, 512 ~ 2048 px, 2 MB 미만 (SVG · WebP 불가) */
function claudeIconProblems(path: string, bytes: Uint8Array): string[] {
  const ext = extname(path).toLowerCase()
  const listing = "the Anthropic directory listing needs a square PNG or JPEG, 512 to 2048 px, under 2 MB"
  if (![".png", ".jpg", ".jpeg"].includes(ext)) return [`${path}: ${listing} (Claude Code ignores icon)`]
  if (bytes.byteLength >= ICON_MAX_BYTES) return [`${path}: ${bytes.byteLength} bytes; ${listing}`]
  const raster = rasterSize(bytes)
  if (raster === undefined || raster.format === "webp") return [`${path}: not a PNG or JPEG that can be decoded; ${listing}`]
  const { width, height } = raster
  if (width !== height || width < ICON_MIN_SIDE || width > ICON_MAX_SIDE) return [`${path}: ${width}x${height}px; ${listing}`]
  return []
}

/** claude build 출력 (specs/extensions.md §5.2). dir = 묶음 폴더 (상대 경로). 홈에 쓰지 않는다: 명령만 안내 */
export function claudeSummary(bundle: TargetBundle, dir: string): string {
  const marketplace = bundle.files.has(CLAUDE_MARKETPLACE_FILE)
  const parts = [
    `${bundle.name}${bundle.version !== undefined ? `@${bundle.version}` : ""}`,
    `${bundle.skills.length} skill${bundle.skills.length === 1 ? "" : "s"}`,
    ...(bundle.mcp ? [CLAUDE_MCP_FILE] : []),
    ...(marketplace ? ["marketplace.json"] : []),
  ]
  return [
    `Plugin (claude): ${dir}/ (${parts.join(", ")})`,
    `Try: claude --plugin-dir ${dir} · claude plugin validate ${dir}/${CLAUDE_MANIFEST_FILE}${marketplace ? ` · claude plugin marketplace add ./${dir}` : ""}`,
  ].join("\n")
}

/* mext test --target claude (specs/extensions.md §6.1) */

/** tools/list 항목 중 판정에 쓰는 부분 */
export interface ClaudeTool {
  name: string
  title?: unknown
  annotations?: Record<string, unknown>
  _meta?: Record<string, unknown>
}

const TOOL_NAME_MAX = 64

/**
 * Claude 디렉터리 도구 요건 위반 (connectors/building/submission · review-criteria): title · readOnlyHint 또는 destructiveHint · 이름 64자.
 * 실서버 tools/list 값 그대로 (mext 서버가 아니어도 같은 규칙). 없음 = []
 */
export function claudeToolFindings(tool: ClaudeTool): string[] {
  const findings: string[] = []
  const a = tool.annotations ?? {}
  const title = typeof tool.title === "string" && tool.title !== "" ? tool.title : typeof a.title === "string" && a.title !== "" ? a.title : undefined
  if (title === undefined || title === tool.name) findings.push("title missing: the Claude directory requires a title on every tool (set defineCommand title)")
  // MCP 기본 destructiveHint = true 에 기대지 않는다: readOnlyHint true 또는 destructiveHint 명시
  if (a.readOnlyHint !== true && typeof a.destructiveHint !== "boolean") {
    findings.push("readOnlyHint or destructiveHint missing: the Claude directory requires readOnlyHint: true for read-only tools and destructiveHint for the others")
  }
  if (tool.name.length > TOOL_NAME_MAX) findings.push(`name longer than ${TOOL_NAME_MAX} characters (${tool.name.length})`)
  return findings
}

export interface ClaudeTestItem {
  status: "pass" | "warn" | "fail" | "info"
  message: string
}

/**
 * claude plugin validate --json 결과 → 항목 (specs/extensions.md §6.1 단계 3). file = 묶음 기준 파일 경로 (메시지용).
 * manifest.errors = fail · warnings = warn · provides ≠ 묶음 = fail · directory.findings = blocking warn · 그 외 info
 */
export function claudeValidateItems(file: string, run: { code: number; stdout: string; stderr: string }, bundle: Pick<TargetBundle, "name" | "skills" | "files">): ClaudeTestItem[] {
  let report: unknown
  try {
    report = JSON.parse(run.stdout)
  } catch {
    report = undefined
  }
  const manifest = isRecord(report) && isRecord(report.manifest) ? report.manifest : undefined
  if (manifest === undefined) {
    const line = (run.stderr || run.stdout).trim().split("\n").at(-1) ?? ""
    return [{ status: "fail", message: `claude plugin validate ${file}: exit ${run.code}, no JSON report${line !== "" ? `: ${line}` : ""}` }]
  }
  const text = (entry: unknown): string => (isRecord(entry) ? [entry.path ?? entry.field, entry.message].filter((v) => typeof v === "string" && v !== "").join(": ") : String(entry))
  const errors = Array.isArray(manifest.errors) ? manifest.errors : []
  const warnings = Array.isArray(manifest.warnings) ? manifest.warnings : []
  const items: ClaudeTestItem[] = [
    ...errors.map((e): ClaudeTestItem => ({ status: "fail", message: `claude plugin validate ${file}: ${text(e)}` })),
    ...warnings.map((w): ClaudeTestItem => ({ status: "warn", message: `claude plugin validate ${file}: ${text(w)}` })),
  ]
  if (errors.length === 0 && run.code !== 0 && (report as { success?: unknown }).success !== true) {
    items.push({ status: "fail", message: `claude plugin validate ${file}: exit ${run.code} without errors in the report` })
  }
  // provides = plugin manifest 검사에만 (marketplace = null)
  const provides = (report as { provides?: unknown }).provides
  if (isRecord(provides)) {
    const servers = Array.isArray(provides.mcpServers) ? provides.mcpServers.flatMap((s) => (isRecord(s) && typeof s.name === "string" ? [`${s.name} ${String(s.type)}`] : [])) : []
    const skills = Array.isArray(provides.skills) ? provides.skills.filter((s): s is string => typeof s === "string") : []
    const expectedServers = bundleServers(bundle)
    const expectedSkills = bundle.skills.map((s) => `${bundle.name}:${s}`)
    const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i])
    if (!same(servers, expectedServers)) items.push({ status: "fail", message: `claude plugin validate ${file}: MCP servers ${servers.join(" · ") || "none"} (bundle: ${expectedServers.join(" · ") || "none"})` })
    else if (!same(skills, expectedSkills)) items.push({ status: "fail", message: `claude plugin validate ${file}: skills ${skills.join(" · ") || "none"} (bundle: ${expectedSkills.join(" · ") || "none"})` })
    else items.push({ status: "pass", message: `claude plugin validate ${file}: provides ${[...servers.map((s) => `mcp ${s}`), ...skills].join(" · ") || "nothing"}` })
  } else if (errors.length === 0) items.push({ status: "pass", message: `claude plugin validate ${file}: passed` })
  const directory = (report as { directory?: unknown }).directory
  const findings = isRecord(directory) && Array.isArray(directory.findings) ? directory.findings.filter(isRecord) : []
  for (const f of findings) {
    items.push({ status: f.blocking === true ? "warn" : "info", message: `directory: ${String(f.code)}: ${String(f.message)}` })
  }
  return items
}

/** 묶음 .mcp.json 의 서버 ("<이름> <type>") */
function bundleServers(bundle: Pick<TargetBundle, "files">): string[] {
  const bytes = bundle.files.get(CLAUDE_MCP_FILE)
  const config = bytes !== undefined ? parseJson(bytes) : undefined
  const servers = isRecord(config) && isRecord(config.mcpServers) ? config.mcpServers : {}
  return Object.entries(servers).map(([name, s]) => `${name} ${isRecord(s) ? String(s.type) : "?"}`)
}

/** 수동 체크리스트 (specs/extensions.md §6.1 단계 4): Claude 에서만 확인되는 항목 */
export function claudeManualItems(bundle: Pick<TargetBundle, "name" | "skills" | "files"> & Partial<Pick<TargetBundle, "passthrough">>, mcpUrl: string | undefined, tools: readonly ClaudeTool[]): string[] {
  const servers = bundleServers(bundle).map((s) => s.split(" ")[0]!)
  const items = [
    `Claude Code: claude --plugin-dir <bundle> loads ${bundle.skills.length > 0 ? bundle.skills.map((s) => `/${bundle.name}:${s}`).join(" · ") : "the plugin"}${servers.length > 0 ? ` and /mcp shows ${servers.map((s) => `plugin:${bundle.name}:${s}`).join(" · ")} connected` : ""}`,
    "Chat: Customize > Plugins > Upload plugin (zip of the bundle folder) installs it; the skills answer in a chat",
  ]
  if (servers.length > 0) items.push("Chat and Cowork: connect the bundled server on the plugin's Connectors tab (sign-in if the server asks)")
  if (mcpUrl !== undefined && new URL(mcpUrl).protocol === "http:") items.push(`${CLAUDE_MCP_FILE}: ${mcpUrl} is loopback: Chat and Cowork need the public https URL`)
  if ((bundle.passthrough?.length ?? 0) > 0) items.push(`claude plugin validate reports Unrecognized field for passthrough keys (${bundle.passthrough!.join(", ")}): expected`)
  if (bundle.files.has(CLAUDE_MARKETPLACE_FILE)) items.push("Marketplace: claude plugin marketplace add <repository or folder> lists the plugin (Chat: Add marketplace takes a Git repository URL)")
  for (const tool of tools) {
    // 모델이 부르는 화면 도구만 (app 전용 = 화면 안에서 부른다)
    const ui = tool._meta?.ui
    const visibility = isRecord(ui) && Array.isArray(ui.visibility) ? ui.visibility : ["model", "app"]
    if (isRecord(ui) && ui.resourceUri !== undefined && visibility.includes("model")) items.push(`${tool.name}: Claude shows the view (MCP App) when the tool is called`)
  }
  items.push(
    "CI: claude-code-action: check out the bundle at a tag and pass it as a local plugin_marketplaces path; gh-aw: skills: <owner>/<bundle repo>/skills/<skill>@<tag> (specs/extensions.md §5.4)",
  )
  return items
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return undefined
  }
}

const RESTRICTED_SHOWN = 5
/** Claude 디렉터리가 인증 없는 조직에게 받는 확장자 (실측 + 공개 보고 기반 추정, specs/extensions.md §5.2 제한 파일) */
const CLAUDE_ALLOWED_EXTENSIONS = new Set([".md", ".markdown", ".txt", ".json", ".yaml", ".yml", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico"])
const CLAUDE_ALLOWED_BARE = new Set(["license", "licence", "notice", "copying"])
/** 허용 확장자여도 패키지 목록 · 빌드 · 지침 파일 이름 = 이름을 바꾸라는 안내 대상 */
const CLAUDE_RESTRICTED_NAMES = new Set(["package.json", "package-lock.json", "requirements.txt", "claude.md", "agents.md"])

/**
 * 묶음 파일 중 Claude 디렉터리 제한 파일 후보 (정렬). plugin 루트 생성 파일 (.claude-plugin/ · .mcp.json) 은 보지 않는다.
 * executable = 실행 비트가 있는 원본의 묶음 경로
 */
export function claudeRestrictedFiles(paths: readonly string[], executable: ReadonlySet<string> = new Set()): string[] {
  return paths
    .filter((path) => !path.startsWith(".claude-plugin/") && path !== CLAUDE_MCP_FILE)
    .filter((path) => {
      const name = posix.basename(path).toLowerCase()
      const ext = posix.extname(name)
      if (executable.has(path) || CLAUDE_RESTRICTED_NAMES.has(name)) return true
      return ext === "" ? !CLAUDE_ALLOWED_BARE.has(name) : !CLAUDE_ALLOWED_EXTENSIONS.has(ext)
    })
    .sort()
}

function isExecutable(path: string): boolean {
  if (process.platform === "win32") return false
  try {
    return (statSync(path).mode & 0o111) !== 0
  } catch {
    return false
  }
}
