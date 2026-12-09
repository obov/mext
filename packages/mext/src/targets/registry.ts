import type { BuildIssue } from "../errors.ts"
import type { Icon } from "../icons.ts"
import { isRecord, json, TargetUsageError, type TargetBundle, type TargetInput, type TargetWarning } from "./common.ts"

/**
 * registry target (specs/extensions.md §5.5): plugin 설정 · mcp.icons → 공식 MCP Registry server.json (메모리).
 * 스키마 = modelcontextprotocol/registry 안정 2025-12-11. 새 입력 없이 기존 메타데이터만 쓴다. 쓰기 전 T3 검사 (INVALID_PLUGIN)
 */

export const REGISTRY_FILE = "server.json"
export const REGISTRY_SCHEMA_URL = "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json"

const DESCRIPTION_MAX = 100
const TITLE_MAX = 100
const NAME_PATTERN = /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/
const ICON_MIME_TYPES = ["image/png", "image/jpeg", "image/jpg", "image/svg+xml", "image/webp"]
const ICON_SIZES = /^(\d+x\d+|any)$/
const REPOSITORY_SOURCES: Readonly<Record<string, string>> = { "github.com": "github", "gitlab.com": "gitlab" }

/** 코드 포인트 수 (스키마 maxLength = 유니코드 문자 수) */
const length = (value: string): number => Array.from(value).length

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

const isHttp = (url: URL): boolean => url.protocol === "https:" || url.protocol === "http:"

/** loopback · 사설 표기 호스트 (Registry 사용자가 닿지 않는 주소) */
function isLoopback(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, "")
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || host.startsWith("127.") || host === "0.0.0.0"
}

/** namespace (name 앞 절반) 와 근거. 못 정함 = undefined (specs/extensions.md §5.5) */
export function registryNamespace(repository: string | undefined, homepage: string | undefined): { namespace: string; via: "github" | "domain" } | undefined {
  const repo = repository === undefined ? undefined : parseUrl(repository)
  if (repo !== undefined && repo.protocol === "https:" && repo.hostname === "github.com") {
    const owner = /^\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/[^/]+(?:\/|$)/.exec(repo.pathname)?.[1]
    if (owner !== undefined) return { namespace: `io.github.${owner}`, via: "github" }
  }
  const site = homepage === undefined ? undefined : parseUrl(homepage)
  if (site !== undefined && isHttp(site)) {
    const host = site.hostname.replace(/^www\./, "")
    const labels = host.split(".")
    const domain = labels.length >= 2 && labels.every((l) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(l)) && !/^\d+$/.test(labels.at(-1)!) && !(host in REPOSITORY_SOURCES)
    if (domain) return { namespace: [...labels].reverse().join("."), via: "domain" }
  }
  return undefined
}

/** 범위 (^ ~ > < = * x) · "latest" · 공백 = 정확한 버전이 아니다 (스키마 version 설명) */
function versionProblem(version: string): string | undefined {
  if (version === "latest") return '"latest" is not a specific version'
  if (/^[\^~<>=]/.test(version) || /[*\s|]/.test(version) || /(^|\.)[xX](\.|$)/.test(version)) return "version ranges are rejected (use an exact version such as 1.0.2)"
  return undefined
}

/** registry target 묶음 (메모리). 같은 입력 = 같은 바이트 */
export function registryTarget(input: TargetInput): TargetBundle {
  const plugin = input.plugin
  if (plugin === undefined) throw new TargetUsageError("--target registry needs plugin in mext.config.ts (plugin: { name, … })")
  const issues: BuildIssue[] = []
  const warnings: TargetWarning[] = []
  const files = new Map<string, Uint8Array>()
  const fail = (message: string): void => void issues.push({ code: "INVALID_PLUGIN", message: `registry: ${message}` })
  const warn = (message: string): void => void warnings.push({ code: "PLUGIN_TARGET", message: `registry: ${message}` })

  const ns = registryNamespace(plugin.repository, plugin.homepage)
  if (ns === undefined) {
    fail("the server name needs a namespace: set plugin.repository (https://github.com/<owner>/<repo>) or plugin.homepage (a domain you own)")
  }
  const description = plugin.description
  if (description === undefined) fail(`plugin.description is required (the Registry needs 1~${DESCRIPTION_MAX} characters)`)
  else if (length(description) > DESCRIPTION_MAX) fail(`plugin.description is ${length(description)} characters (the Registry allows at most ${DESCRIPTION_MAX}; shorten it, mext does not truncate)`)
  const version = plugin.version
  if (version === undefined) fail("plugin.version is required (or version in package.json)")
  else {
    const problem = versionProblem(version)
    if (problem !== undefined) fail(`plugin.version ${version}: ${problem}`)
    else if (version.length > 255) fail("plugin.version is longer than 255 characters")
  }

  // title = 확장 선언의 표시 이름 (com.anthropic displayName → com.openai interface.displayName)
  const anthropic = plugin.extensions?.["com.anthropic"]
  const openai = plugin.extensions?.["com.openai"]
  const titleValue = typeof anthropic?.displayName === "string" ? anthropic.displayName : isRecord(openai?.interface) && typeof openai.interface.displayName === "string" ? openai.interface.displayName : undefined
  if (titleValue !== undefined && (titleValue === "" || length(titleValue) > TITLE_MAX)) fail(`title (extensions displayName) must be 1~${TITLE_MAX} characters`)

  const home = plugin.homepage === undefined ? undefined : parseUrl(plugin.homepage)
  if (plugin.homepage !== undefined && (home === undefined || !isHttp(home))) warn(`plugin.homepage "${plugin.homepage}" is not an http(s) URL; websiteUrl is left out`)

  const repo = plugin.repository === undefined ? undefined : parseUrl(plugin.repository)
  const source = repo === undefined ? undefined : REPOSITORY_SOURCES[repo.hostname]
  let repository: { url: string; source: string } | undefined
  if (plugin.repository !== undefined) {
    if (repo !== undefined && repo.protocol === "https:" && source !== undefined) repository = { url: `https://${repo.hostname}/${repo.pathname.split("/").slice(1, 3).join("/").replace(/\.git$/, "")}`, source }
    else warn(`plugin.repository "${plugin.repository}" is not a github.com or gitlab.com https URL; repository is left out (the Registry needs a source)`)
  }

  const icons = registryIcons(input.serverIcons, warn)

  const remote = plugin.mcp === undefined ? undefined : parseUrl(plugin.mcp.url)
  if (plugin.mcp === undefined) fail("plugin.mcp.url is required (the Registry lists a remote server; mext builds no npm · PyPI · OCI package)")
  else if (remote === undefined || !isHttp(remote)) fail(`plugin.mcp.url "${plugin.mcp.url}" must be an http(s) URL`)
  else if (remote.protocol === "http:" || isLoopback(remote)) {
    warn(`plugin.mcp.url ${plugin.mcp.url} is ${isLoopback(remote) ? "a loopback address" : "plain http"}: use the public https URL before publishing (the Registry lists servers others connect to)`)
  }

  const server: Record<string, unknown> = {
    $schema: REGISTRY_SCHEMA_URL,
    ...(ns !== undefined ? { name: `${ns.namespace}/${plugin.name}` } : {}),
    ...(titleValue !== undefined ? { title: titleValue } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(home !== undefined && isHttp(home) ? { websiteUrl: plugin.homepage } : {}),
    ...(repository !== undefined ? { repository } : {}),
    ...(icons.length > 0 ? { icons } : {}),
    ...(plugin.mcp !== undefined && remote !== undefined && isHttp(remote) ? { remotes: [{ type: "streamable-http", url: plugin.mcp.url }] } : {}),
  }
  // 출력 층: 입력 층이 이미 짚은 것은 되풀이하지 않는다
  if (issues.length === 0) for (const problem of registryServerProblems(server)) fail(problem)
  if (issues.length === 0) files.set(REGISTRY_FILE, json(server))

  return { target: "registry", name: plugin.name, ...(version !== undefined ? { version } : {}), files, skills: [], mcp: plugin.mcp !== undefined, app: false, issues, warnings }
}

/** mcp.icons → server.json icons. https · 255자 이하만 (Registry 는 https URL 만 받는다) */
function registryIcons(serverIcons: readonly Icon[] | undefined, warn: (message: string) => void): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  let skipped = 0
  for (const icon of serverIcons ?? []) {
    const url = parseUrl(icon.src)
    if (url === undefined || url.protocol !== "https:" || icon.src.length > 255) {
      skipped++
      continue
    }
    out.push({
      src: icon.src,
      ...(icon.mimeType !== undefined && ICON_MIME_TYPES.includes(icon.mimeType) ? { mimeType: icon.mimeType } : {}),
      ...(icon.sizes !== undefined && icon.sizes.every((s) => ICON_SIZES.test(s)) ? { sizes: [...icon.sizes] } : {}),
      ...(icon.theme !== undefined ? { theme: icon.theme } : {}),
    })
  }
  if (skipped > 0) warn(`${skipped} of ${(serverIcons ?? []).length} mcp.icons left out: the Registry takes https URLs (255 characters at most), not data: URIs or relative paths`)
  return out
}

/** server.json 의 키 (닫힌 목록: mext 가 내는 것만) */
const SERVER_KEYS = ["$schema", "name", "title", "description", "version", "websiteUrl", "repository", "icons", "remotes"]

/**
 * T3 출력 층: 공식 server.schema.json (2025-12-11) 의 ServerDetail 규칙 중 mext 가 내는 필드를 직접 검사한다.
 * 문제 없음 = []. 사본 스키마와 같은 판정인지는 tests/target-registry.test.ts 가 사본으로 대조한다
 */
export function registryServerProblems(value: unknown): string[] {
  if (!isRecord(value)) return ["server.json must be an object"]
  const out: string[] = []
  const unknown = Object.keys(value).filter((k) => !SERVER_KEYS.includes(k))
  if (unknown.length > 0) out.push(`server.json: unknown key${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}`)
  const text = (key: string, min: number, max: number, required: boolean): string | undefined => {
    const v = value[key]
    if (v === undefined) {
      if (required) out.push(`server.json: ${key} is required`)
      return undefined
    }
    if (typeof v !== "string") out.push(`server.json: ${key} must be a string`)
    else if (length(v) < min || length(v) > max) out.push(`server.json: ${key} must be ${min}~${max} characters (got ${length(v)})`)
    else return v
    return undefined
  }
  const name = text("name", 3, 200, true)
  if (name !== undefined && !NAME_PATTERN.test(name)) out.push(`server.json: name "${name}" must be <reverse-DNS namespace>/<name> (one slash, ${NAME_PATTERN.source})`)
  text("title", 1, TITLE_MAX, false)
  text("description", 1, DESCRIPTION_MAX, true)
  const version = text("version", 1, 255, true)
  if (version !== undefined) {
    const problem = versionProblem(version)
    if (problem !== undefined) out.push(`server.json: version ${version}: ${problem}`)
  }
  const uri = (where: string, v: unknown, protocols: readonly string[]): void => {
    const url = typeof v === "string" ? parseUrl(v) : undefined
    if (url === undefined || !protocols.includes(url.protocol)) out.push(`${where} must be a ${protocols.map((p) => p.slice(0, -1)).join(" or ")} URL`)
  }
  if (value.$schema !== undefined) uri("server.json: $schema", value.$schema, ["https:"])
  if (value.websiteUrl !== undefined) uri("server.json: websiteUrl", value.websiteUrl, ["https:", "http:"])
  if (value.repository !== undefined) {
    const r = value.repository
    if (!isRecord(r)) out.push("server.json: repository must be an object")
    else {
      for (const key of ["url", "source"]) if (typeof r[key] !== "string" || r[key] === "") out.push(`server.json: repository.${key} is required`)
      if (typeof r.url === "string") uri("server.json: repository.url", r.url, ["https:", "http:"])
    }
  }
  if (value.icons !== undefined) {
    if (!Array.isArray(value.icons)) out.push("server.json: icons must be an array")
    else {
      for (const [i, icon] of value.icons.entries()) {
        const at = `server.json: icons[${i}]`
        if (!isRecord(icon)) out.push(`${at} must be an object`)
        else {
          if (typeof icon.src !== "string" || icon.src.length > 255) out.push(`${at}.src must be a string of at most 255 characters`)
          else uri(`${at}.src`, icon.src, ["https:"])
          if (icon.mimeType !== undefined && !ICON_MIME_TYPES.includes(icon.mimeType as string)) out.push(`${at}.mimeType must be one of ${ICON_MIME_TYPES.join(", ")}`)
          if (icon.theme !== undefined && icon.theme !== "light" && icon.theme !== "dark") out.push(`${at}.theme must be light or dark`)
          if (icon.sizes !== undefined && (!Array.isArray(icon.sizes) || icon.sizes.some((s) => typeof s !== "string" || !ICON_SIZES.test(s)))) out.push(`${at}.sizes must be WxH strings or "any"`)
        }
      }
    }
  }
  if (value.remotes === undefined) out.push("server.json: remotes is required (mext builds no packages)")
  else if (!Array.isArray(value.remotes) || value.remotes.length === 0) out.push("server.json: remotes must be a non-empty array")
  else {
    for (const [i, remote] of value.remotes.entries()) {
      const at = `server.json: remotes[${i}]`
      if (!isRecord(remote)) out.push(`${at} must be an object`)
      else {
        if (remote.type !== "streamable-http" && remote.type !== "sse") out.push(`${at}.type must be streamable-http or sse`)
        if (typeof remote.url !== "string" || !/^https?:\/\/\S+$/.test(remote.url)) out.push(`${at}.url must be an http(s) URL`)
      }
    }
  }
  return out
}

/** registry build 출력 (specs/extensions.md §5.5). 게시 명령은 안내만 한다 (실행하지 않는다) */
export function registrySummary(bundle: TargetBundle, dir: string): string {
  return [
    `Registry (registry): ${dir}/ (${bundle.name}${bundle.version !== undefined ? `@${bundle.version}` : ""}, ${REGISTRY_FILE})`,
    "Check: mext test --target registry · Publish (you run it): mcp-publisher login <github | dns | http> && mcp-publisher publish",
  ].join("\n")
}
