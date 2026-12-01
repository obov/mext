import { readFileSync } from "node:fs"
import { extname, resolve } from "node:path"
import { rasterSize } from "../brand-images.ts"
import { CLAUDE_MARKETPLACE_FILE, claudeMarketplaceNameProblem } from "../catalog.ts"
import type { BuildIssue } from "../errors.ts"
import { collectSkills, SKILLS_DIR } from "../skills.ts"
import { pluginPathProblem } from "./agent-plugins.ts"
import { emitPluginFeatures, isRecord, json, pathValues, pick, TargetUsageError, type TargetBundle, type TargetInput, type TargetWarning } from "./common.ts"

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
  const skills = collectSkills(input.cwd, input.registry ? { registry: input.registry } : {})
  for (const skill of skills.skills) {
    for (const file of skill.files) files.set(`${SKILLS_DIR}/${skill.name}/${file}`, readFileSync(resolve(skill.dir, file)))
  }

  for (const p of claudeManifestProblems(manifest)) fail(p)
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
  if (icon !== undefined) for (const p of claudeIconProblems(manifest.icon as string, icon)) warn(`com.anthropic/icon: ${p}`)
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
  return {
    target: "claude",
    name: plugin.name,
    ...(plugin.version !== undefined ? { version: plugin.version } : {}),
    files: sorted,
    skills: skills.skills.map((s) => s.name),
    mcp: sorted.has(CLAUDE_MCP_FILE),
    app: false,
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

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return undefined
  }
}
