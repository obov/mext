import { declarationProblems, type ExtensionValues, type Feature } from "./features.ts"

/**
 * mext.config.ts plugin (specs/extensions.md §2.2): target 묶음 plugin.json 의 원천. Agent Plugins 1.0 manifest 필드 +
 * scope plugin 기능 선언 (extensions) + 이 서버의 공개 MCP 엔드포인트 (mcp → mcp.json)
 */
export interface PluginConfig {
  /** Agent Plugins name: 소문자 · 숫자 · . · - (64자 이하, -- · .. 없음) */
  name: string
  version?: string
  description?: string
  author?: { name?: string; email?: string; url?: string }
  homepage?: string
  repository?: string
  license?: string
  keywords?: string[]
  /** "./" 프로젝트 파일 → 모든 묶음의 plugin 루트 README.md (Claude 디렉터리 = 40 단어 이상, specs/extensions.md §2.2) */
  readme?: string
  /** "./" 프로젝트 파일 → 모든 묶음의 plugin 루트 LICENSE (license = SPDX 문자열은 따로) */
  licenseFile?: string
  /** 공개 MCP 엔드포인트 → mcp.json (streamable-http). 없음 = mcp.json 없음 */
  mcp?: { url: string }
  /** 클라이언트 전용 설정 (scope plugin 기능). 이름 = 벤더 문서 그대로 */
  extensions?: PluginExtensions
}

/**
 * plugin.extensions. 프로젝트 기능의 타입은 선언 병합으로 더한다 (declare module "@obov/mext" { interface PluginExtensions { … } })
 */
export interface PluginExtensions {
  [namespace: string]: Record<string, unknown> | undefined
}

/** Agent Plugins 1.0 plugin.schema.json name 패턴 */
export const PLUGIN_NAME = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/

const PLUGIN_KEYS = ["name", "version", "description", "author", "homepage", "repository", "license", "keywords", "readme", "licenseFile", "mcp", "extensions"]
/** .codex-plugin 형식의 최상위 키 = plugin.extensions["com.openai"] 로 옮긴다 */
const OPENAI_TOP_KEYS = ["interface", "apps", "skills", "mcpServers", "hooks", "onboardingSkill"]
/** Claude plugin.json 전용 키 = plugin.extensions["com.anthropic"] 로 옮긴다 */
const CLAUDE_TOP_KEYS = ["displayName", "icon", "documentationUrl", "supportUrl", "privacyPolicyUrl", "termsOfServiceUrl"]
const STRING_KEYS = ["version", "description", "homepage", "repository", "license"] as const

/** plugin 설정 문제 (설정 오류 메시지, "plugin" 접두). 없음 = undefined */
export function pluginConfigProblem(value: unknown, catalog: ReadonlyMap<string, Feature>): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "plugin must be an object ({ name, version, extensions, … })"
  const p = value as Record<string, unknown>
  const misplaced = Object.keys(p).filter((k) => OPENAI_TOP_KEYS.includes(k))
  if (misplaced.length > 0) return `plugin.${misplaced[0]} belongs under plugin.extensions["com.openai"] (Agent Plugins manifests have no ${misplaced[0]} field)`
  const claude = Object.keys(p).filter((k) => CLAUDE_TOP_KEYS.includes(k))
  if (claude.length > 0) return `plugin.${claude[0]} belongs under plugin.extensions["com.anthropic"] (Claude plugin.json field)`
  const unknown = Object.keys(p).filter((k) => !PLUGIN_KEYS.includes(k))
  if (unknown.length > 0) return `unknown plugin key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`
  if (typeof p.name !== "string" || p.name.length > 64 || !PLUGIN_NAME.test(p.name)) {
    return 'plugin.name must be lowercase letters, digits, "." and "-" (at most 64, e.g. "my-plugin")'
  }
  for (const key of STRING_KEYS) {
    if (p[key] !== undefined && (typeof p[key] !== "string" || (p[key] as string).trim() === "")) return `plugin.${key} must be a non-empty string`
  }
  if (p.author !== undefined) {
    const a = p.author as Record<string, unknown> | null
    if (typeof a !== "object" || a === null || Array.isArray(a)) return "plugin.author must be an object ({ name, email, url })"
    const extra = Object.keys(a).filter((k) => !["name", "email", "url"].includes(k))
    if (extra.length > 0) return `plugin.author: unknown key${extra.length === 1 ? "" : "s"}: ${extra.join(", ")} (name · email · url)`
    for (const [k, v] of Object.entries(a)) if (typeof v !== "string") return `plugin.author.${k} must be a string`
  }
  for (const key of ["readme", "licenseFile"]) {
    const v = p[key]
    if (v !== undefined && (typeof v !== "string" || !/^\.\/[^\\]+$/.test(v) || v.split("/").includes(".."))) return `plugin.${key} must be a "./" path to a file in the project (e.g. "./PLUGIN_README.md")`
  }
  if (p.keywords !== undefined && (!Array.isArray(p.keywords) || !p.keywords.every((k) => typeof k === "string"))) return "plugin.keywords must be an array of strings"
  if (p.mcp !== undefined) {
    const m = p.mcp as Record<string, unknown> | null
    if (typeof m !== "object" || m === null || Array.isArray(m) || Object.keys(m).some((k) => k !== "url")) return "plugin.mcp must be { url }"
    if (typeof m.url !== "string" || !isPublicMcpUrl(m.url)) return "plugin.mcp.url must be an https URL (http only for localhost · 127.0.0.1 · [::1])"
  }
  const { problems } = declarationProblems(p.extensions, "plugin", catalog, "plugin.extensions")
  return problems[0]
}

/** 검사를 통과한 plugin.extensions 의 정규형 (scope plugin 기능의 declare 결과) */
export function pluginExtensionValues(plugin: PluginConfig, catalog: ReadonlyMap<string, Feature>): ExtensionValues {
  return declarationProblems(plugin.extensions, "plugin", catalog, "plugin.extensions").values
}

function isPublicMcpUrl(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.username !== "" || url.password !== "") return false
  if (url.protocol === "https:") return true
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
}
