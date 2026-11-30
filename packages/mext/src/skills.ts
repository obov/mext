import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { join, relative, resolve, sep } from "node:path"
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
  /** SKILL_FORMAT = 명세 밖 필드 · SKILL.md 없는 폴더. SKILL_COMMAND_REF = 본문의 없는 명령어 ID */
  code: "SKILL_FORMAT" | "SKILL_COMMAND_REF"
  message: string
}

export interface SkillCollection {
  skills: SkillEntry[]
  /** INVALID_SKILL */
  issues: BuildIssue[]
  warnings: SkillWarning[]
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
export function collectSkills(cwd: string, options: { registry?: Registry } = {}): SkillCollection {
  const root = resolve(cwd, SKILLS_DIR)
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
    const dir = join(root, entry.name)
    const files = walk(dir, where, result.issues)
    if (files === undefined) continue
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
    result.skills.push({ name: entry.name, dir, files })
  }
  return result
}

/** 폴더 하위 파일 (posix, 정렬). 심볼릭 링크 · 루트 밖 = issue 후 undefined */
function walk(dir: string, where: string, issues: BuildIssue[]): string[] | undefined {
  const real = realpathSync(dir)
  const out: string[] = []
  let ok = true
  const visit = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const abs = join(current, entry.name)
      const rel = relative(dir, abs).split(sep).join("/")
      if (entry.isSymbolicLink()) {
        issues.push(issue(`${where}/${rel} must not be a symbolic link`))
        ok = false
      } else if (entry.isDirectory()) visit(abs)
      else if (entry.isFile()) {
        if (!realpathSync(abs).startsWith(real + sep)) {
          issues.push(issue(`${where}/${rel} resolves outside the skill folder`))
          ok = false
        } else out.push(rel)
      }
    }
  }
  visit(dir)
  return ok ? out.sort() : undefined
}

function issue(message: string): BuildIssue {
  return { code: "INVALID_SKILL", message }
}
