import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { join, posix, relative, resolve, sep } from "node:path"
import type { BuildIssue } from "./errors.ts"
import type { Registry } from "./registry.ts"

/**
 * Skill 묶기 · 검사 (specs/extensions.md §5.1). target 과 무관: 프로젝트 skills/ (mext.md §7) 를 Agent Skills 명세
 * (https://agentskills.io/specification) 로 검사하고 복사할 파일 목록을 만든다. Skill 을 만들거나 고치지 않는다
 */

export const SKILLS_DIR = "skills"
export const SKILL_FILE = "SKILL.md"

/** 묶을 Skill 하나 */
export interface SkillEntry {
  /** frontmatter name (= 폴더 이름) */
  name: string
  /** 폴더 절대 경로 */
  dir: string
  /** 폴더 기준 파일 (posix, 정렬). SKILL.md 포함 */
  files: string[]
}

export interface SkillWarning {
  /**
   * SKILL_FORMAT = 명세 밖 필드 · SKILL.md 없는 폴더. SKILL_COMMAND_REF = 본문의 없는 명령어 ID.
   * SKILL_EXCLUDED_REF = 본문이 가리키는 경로가 제외됨 (specs/extensions.md §5.1)
   */
  code: "SKILL_FORMAT" | "SKILL_COMMAND_REF" | "SKILL_EXCLUDED_REF"
  message: string
}

export interface SkillCollection {
  skills: SkillEntry[]
  /** INVALID_SKILL */
  issues: BuildIssue[]
  warnings: SkillWarning[]
}

/** target 별 추가 제외를 받는 target */
export const SKILL_TARGETS = ["openai", "claude"] as const
export type SkillTarget = (typeof SKILL_TARGETS)[number]

/** mext.config.ts skills (specs/extensions.md §2.5) */
export interface SkillsConfig {
  /** 묶음에서 뺄 패턴 (skills/ 기준 posix 경로, gitignore 부분 집합). 기본 제외 목록에 더한다 */
  exclude?: readonly string[]
  /** target 별 추가 제외 (그 target 의 모든 묶음). 기본 ∪ exclude ∪ targets.<target>.exclude */
  targets?: { readonly [T in SkillTarget]?: { exclude?: readonly string[] } }
}

/**
 * 기본 제외 목록 (끌 수 없다, specs/extensions.md §5.1): 점 파일 · 폴더, 의존성 · 캐시, Skill 루트 evals/ (skill-creator 평가 파일).
 * skill-creator package_skill.py 의 제외 (__pycache__ · node_modules · *.pyc · .DS_Store · 루트 evals) + 점 파일 전반
 */
export const DEFAULT_SKILL_EXCLUDE: readonly string[] = [".*", "node_modules/", "__pycache__/", "*.pyc", "*/evals/"]

/** 제외 패턴 하나 (컴파일) */
interface ExcludePattern {
  source: string
  /** 끝 / = 폴더만 */
  dirOnly: boolean
  /** / 있음 = skills/ 기준 경로 전체, 없음 = 이름 하나 */
  anchored: boolean
  regex: RegExp
}

/** 패턴 형식 오류 (설정 오류 메시지). 통과 = undefined */
export function skillPatternProblem(pattern: unknown): string | undefined {
  if (typeof pattern !== "string" || pattern.trim() === "") return "must be a non-empty string"
  if (/[![\]\\]/.test(pattern)) return "! (negation), [ ] and \\ are not supported"
  if (pattern !== pattern.trim()) return "must not start or end with spaces"
  const body = pattern.replace(/^\//, "").replace(/\/$/, "")
  if (body === "") return "must name a path"
  if (body.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return "must not contain empty, . or .. segments"
  return undefined
}

/** mext.config.ts skills 검사. 통과 = undefined */
export function skillsConfigProblem(value: unknown): string | undefined {
  if (!isPlainObject(value)) return "skills must be an object ({ exclude: [pattern, …], targets: { claude: { exclude } } })"
  const extra = Object.keys(value).filter((k) => k !== "exclude" && k !== "targets")
  if (extra.length > 0) return `skills: unknown key${extra.length === 1 ? "" : "s"}: ${extra.join(", ")} (exclude, targets)`
  const problem = excludeProblem(value.exclude, "skills.exclude")
  if (problem !== undefined || value.targets === undefined) return problem
  if (!isPlainObject(value.targets)) return "skills.targets must be an object ({ openai?: { exclude }, claude?: { exclude } })"
  const unknown = Object.keys(value.targets).filter((k) => !(SKILL_TARGETS as readonly string[]).includes(k))
  if (unknown.length > 0) return `skills.targets: unknown key${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")} (${SKILL_TARGETS.join(", ")})`
  for (const target of SKILL_TARGETS) {
    const entry = value.targets[target]
    if (entry === undefined) continue
    if (!isPlainObject(entry)) return `skills.targets.${target} must be an object ({ exclude: [pattern, …] })`
    const keys = Object.keys(entry).filter((k) => k !== "exclude")
    if (keys.length > 0) return `skills.targets.${target}: unknown key${keys.length === 1 ? "" : "s"}: ${keys.join(", ")} (exclude)`
    const p = excludeProblem(entry.exclude, `skills.targets.${target}.exclude`)
    if (p !== undefined) return p
  }
  return undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function excludeProblem(exclude: unknown, at: string): string | undefined {
  if (exclude === undefined) return undefined
  if (!Array.isArray(exclude)) return `${at} must be an array of patterns`
  for (const [i, pattern] of exclude.entries()) {
    const problem = skillPatternProblem(pattern)
    if (problem !== undefined) return `${at}[${i}] ${typeof pattern === "string" && pattern !== "" ? `"${pattern}" ` : ""}${problem}`
  }
  return undefined
}

/** collectSkills 의 target 선택 (skills 설정 → 공통 exclude + target 전용 exclude) */
export function skillsOptionsFor(config: SkillsConfig | undefined, target: SkillTarget): { exclude?: readonly string[]; target?: { name: SkillTarget; exclude: readonly string[] } } {
  const only = config?.targets?.[target]?.exclude
  return { ...(config?.exclude !== undefined ? { exclude: config.exclude } : {}), ...(only !== undefined && only.length > 0 ? { target: { name: target, exclude: only } } : {}) }
}

function compilePattern(source: string): ExcludePattern {
  const dirOnly = source.endsWith("/")
  const body = source.replace(/^\//, "").replace(/\/$/, "")
  const anchored = source.startsWith("/") || body.includes("/")
  let re = ""
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (ch === "*" && body[i + 1] === "*") {
      const slashAfter = body[i + 2] === "/"
      const slashBefore = i === 0 || body[i - 1] === "/"
      if (slashBefore && slashAfter) {
        re += "(?:.*/)?"
        i += 2
      } else if (slashBefore && i + 2 === body.length) {
        re = re.endsWith("/") ? `${re.slice(0, -1)}(?:/.*)?` : `${re}.*`
        i += 1
      } else {
        re += ".*"
        i += 1
      }
    } else if (ch === "*") re += "[^/]*"
    else if (ch === "?") re += "[^/]"
    else re += ch.replace(/[.+^${}()|]/g, "\\$&")
  }
  return { source, dirOnly, anchored, regex: new RegExp(`^${re}$`) }
}

/** skills/ 기준 경로 (path) 가 제외 패턴에 맞으면 그 패턴. isDir = path 가 폴더 */
function matchExclude(patterns: readonly ExcludePattern[], path: string, isDir: boolean): string | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1)
  for (const p of patterns) {
    if (p.dirOnly && !isDir) continue
    if (p.regex.test(p.anchored ? path : name)) return p.source
  }
  return undefined
}

/** Agent Skills name: 1 ~ 64자, a-z 0-9 -, 양끝 - 없음, -- 없음 */
export const SKILL_NAME = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
const KNOWN_FIELDS = ["name", "description", "license", "compatibility", "metadata", "allowed-tools"]

/** frontmatter 값: 문자열 · metadata (문자열 → 문자열) */
export type FrontmatterValue = string | Record<string, string>

/**
 * SKILL.md frontmatter (YAML 부분 집합): 첫 줄 --- 부터 다음 --- 까지. key: 값 (평문 · 따옴표) · 한 단계 들여쓴 key: 값 (맵).
 * 그 외 구문 (목록 · 여러 줄 문자열 · 더 깊은 들여쓰기) = error
 */
export function parseFrontmatter(text: string): { data: Record<string, FrontmatterValue>; body: string } | { error: string } {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/)
  if (lines[0]?.trim() !== "---") return { error: "SKILL.md must start with a --- frontmatter block" }
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---")
  if (end < 0) return { error: "frontmatter has no closing ---" }
  const data: Record<string, FrontmatterValue> = {}
  let map: Record<string, string> | undefined
  for (const [i, raw] of lines.slice(1, end).entries()) {
    const line = raw.replace(/\s+$/, "")
    if (line === "" || /^\s*#/.test(line)) continue
    const at = `frontmatter line ${i + 2}`
    const nested = /^\s+/.test(line)
    const match = /^\s*([A-Za-z0-9_-]+):(?:\s+(.*))?$/.exec(line)
    if (!match) return { error: `${at}: expected "key: value" (lists and multi-line values are not supported)` }
    const [, key, rawValue] = match as unknown as [string, string, string | undefined]
    if (nested) {
      if (map === undefined) return { error: `${at}: unexpected indentation` }
      if (rawValue === undefined) return { error: `${at}: nested maps deeper than one level are not supported` }
      const value = scalar(rawValue)
      if (value === undefined) return { error: `${at}: unsupported value ${rawValue}` }
      map[key] = value
      continue
    }
    map = undefined
    if (key in data) return { error: `${at}: duplicate key ${key}` }
    if (rawValue === undefined) {
      map = {}
      data[key] = map
      continue
    }
    const value = scalar(rawValue)
    if (value === undefined) return { error: `${at}: unsupported value ${rawValue}` }
    data[key] = value
  }
  return { data, body: lines.slice(end + 1).join("\n") }
}

/** 평문 · 따옴표 문자열 한 줄. 블록 (| >) · 흐름 ([ {) = undefined */
function scalar(raw: string): string | undefined {
  const v = raw.trim()
  if (v.startsWith('"')) {
    try {
      const parsed = JSON.parse(v) as unknown
      return typeof parsed === "string" ? parsed : undefined
    } catch {
      return undefined
    }
  }
  if (v.startsWith("'")) return v.length >= 2 && v.endsWith("'") ? v.slice(1, -1).replace(/''/g, "'") : undefined
  if (/^[|>[{&*!]/.test(v)) return undefined
  return v.replace(/\s+#.*$/, "")
}

/** frontmatter 명세 검사 (오류 메시지 목록). folder = 폴더 이름 */
export function skillFrontmatterProblems(data: Record<string, FrontmatterValue>, folder: string): { problems: string[]; unknown: string[] } {
  const problems: string[] = []
  const text = (key: string): string | undefined => (typeof data[key] === "string" ? (data[key] as string) : undefined)
  const name = text("name")
  if (name === undefined || name === "") problems.push("name is required")
  else {
    if (name.length > 64 || !SKILL_NAME.test(name)) problems.push(`name "${name}" must be 1-64 lowercase letters, digits and single hyphens (no leading or trailing hyphen)`)
    if (name !== folder) problems.push(`name "${name}" must match the folder name "${folder}"`)
  }
  if (data.name !== undefined && typeof data.name !== "string") problems.push("name must be a string")
  const description = text("description")
  if (description === undefined || description.trim() === "") problems.push("description is required")
  else if (description.length > 1024) problems.push(`description must be at most 1024 characters (got ${description.length})`)
  if (data.description !== undefined && typeof data.description !== "string") problems.push("description must be a string")
  if (data.compatibility !== undefined) {
    const c = text("compatibility")
    if (c === undefined || c.length < 1 || c.length > 500) problems.push("compatibility must be 1-500 characters")
  }
  if (data.metadata !== undefined && typeof data.metadata !== "object") problems.push("metadata must be a map of string keys to string values")
  for (const key of ["license", "allowed-tools"]) if (data[key] !== undefined && typeof data[key] !== "string") problems.push(`${key} must be a string`)
  const unknown = Object.keys(data).filter((k) => !KNOWN_FIELDS.includes(k))
  return { problems, unknown }
}

/** 본문 인라인 코드의 점 구분 kebab-case 중 Registry 네임스페이스 아래인데 명령어 · 별칭이 아닌 것 (정렬, 중복 없음) */
export function unknownCommandRefs(body: string, registry: Registry): string[] {
  const out = new Set<string>()
  for (const match of body.matchAll(/`([a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+)`/g)) {
    const id = match[1]!
    const root = id.slice(0, id.indexOf("."))
    if (!registry.namespaces.has(root)) continue
    if (registry.commands.has(id) || registry.aliases.has(id) || registry.namespaces.has(id)) continue
    out.add(id)
  }
  return [...out].sort()
}

/**
 * 프로젝트 skills/ 수집 · 검사. 없음 = 빈 결과. registry = 명령어 참조 경고 (없으면 하지 않는다).
 * 심볼릭 링크 · 루트 밖 경로 = INVALID_SKILL (복사하지 않는다)
 */
export function collectSkills(
  cwd: string,
  options: { registry?: Registry; exclude?: readonly string[] | undefined; target?: { name: SkillTarget; exclude: readonly string[] } | undefined } = {},
): SkillCollection {
  const root = resolve(cwd, SKILLS_DIR)
  const common = [...DEFAULT_SKILL_EXCLUDE, ...(options.exclude ?? [])]
  // target 전용 패턴 = 뒤에 (같은 경로는 공통 패턴이 먼저 맞아 "the bundle" 로 알린다)
  const targetOnly = new Set((options.target?.exclude ?? []).filter((p) => !common.includes(p)))
  const patterns = [...common, ...targetOnly].map(compilePattern)
  const result: SkillCollection = { skills: [], issues: [], warnings: [] }
  let entries
  try {
    if (lstatSync(root).isSymbolicLink()) {
      result.issues.push(issue(`${SKILLS_DIR}/ must not be a symbolic link`))
      return result
    }
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return result
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (entry.name.startsWith(".")) continue
    const where = `${SKILLS_DIR}/${entry.name}`
    if (entry.isSymbolicLink()) {
      result.issues.push(issue(`${where} must not be a symbolic link`))
      continue
    }
    if (!entry.isDirectory()) continue
    // 폴더 자체가 제외 = 묶지 않는다 (경고 없음)
    if (matchExclude(patterns, entry.name, true) !== undefined) continue
    const dir = join(root, entry.name)
    const tree = walk(dir, where, entry.name, patterns, result.issues)
    if (tree === undefined) continue
    const { files } = tree
    const skillFileExcluded = tree.excluded.get(SKILL_FILE)
    if (skillFileExcluded !== undefined) {
      result.issues.push(issue(`${where}/${SKILL_FILE} cannot be excluded (matches "${skillFileExcluded}")`))
      continue
    }
    if (!files.includes(SKILL_FILE)) {
      result.warnings.push({ code: "SKILL_FORMAT", message: `${where} has no ${SKILL_FILE} (not packaged)` })
      continue
    }
    const parsed = parseFrontmatter(readFileSync(join(dir, SKILL_FILE), "utf8"))
    if ("error" in parsed) {
      result.issues.push(issue(`${where}/${SKILL_FILE}: ${parsed.error}`))
      continue
    }
    const { problems, unknown } = skillFrontmatterProblems(parsed.data, entry.name)
    if (problems.length > 0) {
      for (const p of problems) result.issues.push(issue(`${where}/${SKILL_FILE}: ${p}`))
      continue
    }
    if (unknown.length > 0) result.warnings.push({ code: "SKILL_FORMAT", message: `${where}/${SKILL_FILE}: field${unknown.length === 1 ? "" : "s"} outside the Agent Skills specification: ${unknown.join(", ")}` })
    if (options.registry) {
      for (const id of unknownCommandRefs(parsed.body, options.registry)) {
        result.warnings.push({ code: "SKILL_COMMAND_REF", message: `${where}/${SKILL_FILE}: \`${id}\` is not a command (renamed or removed?)` })
      }
    }
    for (const [ref, pattern] of excludedRefs(parsed.body, tree)) {
      const bundle = targetOnly.has(pattern) ? `the ${options.target!.name} bundle` : "the bundle"
      result.warnings.push({ code: "SKILL_EXCLUDED_REF", message: `${where}/${SKILL_FILE}: ${ref} is excluded from ${bundle} ("${pattern}")` })
    }
    result.skills.push({ name: entry.name, dir, files })
  }
  return result
}

/** Skill 폴더 읽기 결과. files = 묶을 파일 · excluded = 제외된 파일 · 폴더 (폴더 기준 경로 → 패턴) · dirs = 묶이는 쪽에서 본 폴더 */
interface SkillTree {
  files: string[]
  excluded: Map<string, string>
  dirs: Set<string>
}

/**
 * 폴더 하위 파일 (posix, 정렬). 제외 패턴에 맞는 파일 · 폴더는 읽지 않는다 (그 아래 심볼릭 링크 검사 없음).
 * 묶이는 쪽의 심볼릭 링크 · 루트 밖 = issue 후 undefined
 */
function walk(dir: string, where: string, skill: string, patterns: readonly ExcludePattern[], issues: BuildIssue[]): SkillTree | undefined {
  const real = realpathSync(dir)
  const tree: SkillTree = { files: [], excluded: new Map(), dirs: new Set() }
  let ok = true
  const visit = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const abs = join(current, entry.name)
      const rel = relative(dir, abs).split(sep).join("/")
      const pattern = matchExclude(patterns, `${skill}/${rel}`, entry.isDirectory())
      if (pattern !== undefined) {
        tree.excluded.set(rel, pattern)
        continue
      }
      if (entry.isSymbolicLink()) {
        issues.push(issue(`${where}/${rel} must not be a symbolic link`))
        ok = false
      } else if (entry.isDirectory()) {
        tree.dirs.add(rel)
        visit(abs)
      } else if (entry.isFile()) {
        if (!realpathSync(abs).startsWith(real + sep)) {
          issues.push(issue(`${where}/${rel} resolves outside the skill folder`))
          ok = false
        } else tree.files.push(rel)
      }
    }
  }
  visit(dir)
  tree.files.sort()
  return ok ? tree : undefined
}

/**
 * SKILL.md 본문이 가리키는 경로 중 제외된 것 → [경로, 패턴] (본문 순서, 중복 없음). specs/extensions.md §5.1 "제외 참조".
 * 상대 링크 · 인라인 코드 (펜스 코드 블록 밖). 제외된 파일 · 폴더 아래, 또는 묶이는 파일이 없고 제외된 것만 있는 폴더
 */
export function excludedRefs(body: string, tree: Pick<SkillTree, "files" | "excluded" | "dirs">): Array<[string, string]> {
  const out = new Map<string, string>()
  const text = withoutFences(body)
  const candidates: string[] = []
  for (const m of text.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g)) candidates.push(m[1]!.replace(/[#?].*$/, ""))
  for (const m of text.matchAll(/`([^`\s]+)`/g)) candidates.push(m[1]!)
  for (const raw of candidates) {
    if (raw === "" || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw) || raw.startsWith("/") || raw.startsWith("#")) continue
    if (!/^[\w.@~+-][\w./@~+-]*$/.test(raw)) continue
    let path: string
    try {
      path = posix.normalize(decodeURI(raw)).replace(/\/$/, "")
    } catch {
      continue
    }
    if (path === "." || path === ".." || path.startsWith("../")) continue
    const pattern = excludedPattern(path, tree)
    if (pattern !== undefined && !out.has(path)) out.set(path, pattern)
  }
  return [...out]
}

function excludedPattern(path: string, tree: Pick<SkillTree, "files" | "excluded" | "dirs">): string | undefined {
  // 제외된 파일 · 폴더 자신 또는 그 아래
  for (let at = path; ; ) {
    const hit = tree.excluded.get(at)
    if (hit !== undefined) return hit
    const slash = at.lastIndexOf("/")
    if (slash < 0) break
    at = at.slice(0, slash)
  }
  // 묶이는 파일이 없는 폴더 (안의 것이 모두 제외)
  if (tree.dirs.has(path) && !tree.files.some((f) => f.startsWith(`${path}/`))) {
    for (const [excluded, pattern] of tree.excluded) if (excluded.startsWith(`${path}/`)) return pattern
  }
  return undefined
}

/** 펜스 코드 블록 (``` · ~~~) 줄을 뺀 본문 */
function withoutFences(body: string): string {
  const out: string[] = []
  let fence: string | undefined
  for (const line of body.split(/\r?\n/)) {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (fence === undefined && m) fence = m[1]![0]!.repeat(m[1]!.length)
    else if (fence !== undefined && m && m[1]!.startsWith(fence)) fence = undefined
    else if (fence === undefined) out.push(line)
  }
  return out.join("\n")
}

function issue(message: string): BuildIssue {
  return { code: "INVALID_SKILL", message }
}
