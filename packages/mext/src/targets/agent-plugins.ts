import { PLUGIN_NAME } from "../plugin.ts"

/**
 * Agent Plugins 1.0 산출물 검사 (specs/extensions.md §5 T1). 스키마 원본 = https://agent-plugins.org/schemas/1.0.0/ 의
 * plugin.schema.json · mcp.schema.json. 실행 중 내려받지 않고 규칙 사본을 코드로 가진다 (Agent Plugins §5.2 와 같은 원칙).
 * target 과 무관 (claude target 도 같은 검사를 쓴다)
 */

export const PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
export const MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json"
export const PLUGIN_MANIFEST_FILE = "plugin.json"
export const MCP_CONFIG_FILE = "mcp.json"

const MANIFEST_KEYS = ["$schema", "name", "version", "description", "author", "homepage", "repository", "license", "keywords", "extensions"]
const STRING_KEYS = ["version", "description", "homepage", "repository", "license"]
/** .codex-plugin/plugin.json 의 최상위 키. Agent Plugins manifest 에는 없다 (extensions["com.openai"] 아래) */
const CODEX_TOP_KEYS = ["interface", "apps", "skills", "mcpServers", "hooks"]

/** plugin.json 위반 (메시지 목록, "plugin.json" 접두). 빈 배열 = 통과 */
export function pluginManifestProblems(manifest: unknown): string[] {
  const at = PLUGIN_MANIFEST_FILE
  if (!isObject(manifest)) return [`${at} must be a JSON object`]
  const problems: string[] = []
  for (const key of Object.keys(manifest)) {
    if (CODEX_TOP_KEYS.includes(key)) problems.push(`${at}: top-level ${key} is a .codex-plugin field (move it under extensions["com.openai"])`)
    else if (!MANIFEST_KEYS.includes(key)) problems.push(`${at}: unknown top-level key ${key}`)
  }
  if (manifest.$schema !== PLUGIN_SCHEMA) problems.push(`${at}: $schema must be ${PLUGIN_SCHEMA}`)
  const name = manifest.name
  if (typeof name !== "string" || name.length < 1 || name.length > 64 || !PLUGIN_NAME.test(name)) problems.push(`${at}: name must match the Agent Plugins name pattern (at most 64)`)
  for (const key of STRING_KEYS) if (manifest[key] !== undefined && typeof manifest[key] !== "string") problems.push(`${at}: ${key} must be a string`)
  if (manifest.author !== undefined) {
    if (!isObject(manifest.author)) problems.push(`${at}: author must be an object`)
    else {
      for (const [key, value] of Object.entries(manifest.author)) {
        if (!["name", "email", "url"].includes(key)) problems.push(`${at}: unknown author key ${key}`)
        else if (typeof value !== "string") problems.push(`${at}: author.${key} must be a string`)
      }
    }
  }
  if (manifest.keywords !== undefined && (!Array.isArray(manifest.keywords) || !manifest.keywords.every((k) => typeof k === "string"))) {
    problems.push(`${at}: keywords must be an array of strings`)
  }
  if (manifest.extensions !== undefined) {
    if (!isObject(manifest.extensions)) problems.push(`${at}: extensions must be an object`)
    else for (const [ns, value] of Object.entries(manifest.extensions)) if (!isObject(value)) problems.push(`${at}: extensions["${ns}"] must be an object`)
  }
  return problems
}

/** mcp.json 위반 ("mcp.json" 접두). mext 가 만드는 형식 = streamable-http 만 */
export function mcpConfigProblems(config: unknown): string[] {
  const at = MCP_CONFIG_FILE
  if (!isObject(config)) return [`${at} must be a JSON object`]
  const problems: string[] = []
  for (const key of Object.keys(config)) if (key !== "$schema" && key !== "mcpServers") problems.push(`${at}: unknown top-level key ${key}`)
  if (config.$schema !== MCP_SCHEMA) problems.push(`${at}: $schema must be ${MCP_SCHEMA}`)
  if (!isObject(config.mcpServers)) return [...problems, `${at}: mcpServers must be an object`]
  for (const [name, server] of Object.entries(config.mcpServers)) {
    const where = `${at}: mcpServers["${name}"]`
    if (!isObject(server)) {
      problems.push(`${where} must be an object`)
      continue
    }
    if (server.type !== "streamable-http") problems.push(`${where}.type must be "streamable-http"`)
    for (const key of Object.keys(server)) if (!["type", "url", "headers"].includes(key)) problems.push(`${where}: unknown key ${key}`)
    if (typeof server.url !== "string" || server.url === "") problems.push(`${where}.url must be a non-empty string`)
    if (server.headers !== undefined && (!isObject(server.headers) || !Object.values(server.headers).every((v) => typeof v === "string"))) {
      problems.push(`${where}.headers must map header names to strings`)
    }
  }
  return problems
}

/** plugin 루트 기준 상대 경로 (Agent Plugins §4.1): "./" 시작 · 루트 안 (.. 없음) · 역슬래시 없음 */
export function pluginPathProblem(path: string): string | undefined {
  if (!path.startsWith("./") || path === "./") return `${JSON.stringify(path)} must be a "./" relative path`
  if (path.includes("\\")) return `${JSON.stringify(path)} must use "/" separators`
  const parts = path.slice(2).split("/")
  if (parts.some((p) => p === ".." || p === "." || p === "")) return `${JSON.stringify(path)} must stay inside the plugin root (no "..", ".", or empty segments)`
  return undefined
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
