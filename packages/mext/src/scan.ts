import { readdirSync, readFileSync, statSync, type Dirent } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { isCommand } from "./command.ts"
import type { Feature } from "./features.ts"
import { withFeedback, type FeedbackConfig } from "./feedback.ts"
import { MextBuildError, type BuildIssue } from "./errors.ts"
import { isSegment } from "./ids.ts"
import type { MextState } from "./state.ts"
import { createRegistry, type Registry, type RegistryCommandInput, type RegistryNamespaceInput } from "./registry.ts"
import { applyPolicies, isPolicy, policyFilesFor, type Policy } from "./policy.ts"

export interface ScannedFile {
  id: string
  /** commands/ 기준 상대 경로 (posix) */
  file: string
}

export interface ScanResult {
  /** commands/ 절대 경로 */
  dir: string
  commands: RegistryCommandInput[]
  /** _index.md 가 있는 네임스페이스. "" = 루트 (commands/_index.md) */
  namespaces: RegistryNamespaceInput[]
  /** 폴더 정책 (spec §4). commands/ 기준 경로 → 정책. 경로 순 */
  policies: PolicyEntry[]
}

/** 폴더 정책 파일 하나 (commands/<폴더>/_policy.ts) */
export interface PolicyEntry {
  /** commands/ 기준 상대 경로 (posix). "_policy.ts" = 루트 */
  file: string
  policy: Policy
}

/** 폴더 정책 파일 이름 (spec §4 폴더 정책) */
export const POLICY_FILE = "_policy.ts"

const EXCLUDED_SUFFIXES = [".test.ts", ".spec.ts", ".d.ts"]

/**
 * commands/ 파일 트리를 파일 규칙으로 해석 (import 없음).
 * index.ts = 네임스페이스 자체 명령어 · `_` `.` 접두 = private · *.test.ts *.spec.ts *.d.ts 제외 ·
 * 같은 레벨 x.ts + x/ = 오류 · 세그먼트 kebab-case.
 */
export function walkCommands(dir: string): { files: ScannedFile[]; namespaces: RegistryNamespaceInput[]; policies: string[] } {
  const { files, namespaces, policies, issues } = collectWalk(dir)
  if (issues.length > 0) throw new MextBuildError(issues)
  return { files, namespaces, policies }
}

function collectWalk(dir: string): { files: ScannedFile[]; namespaces: RegistryNamespaceInput[]; policies: string[]; issues: BuildIssue[] } {
  const root = resolve(dir)
  const files: ScannedFile[] = []
  const namespaces: RegistryNamespaceInput[] = []
  const policies: string[] = []
  const issues: BuildIssue[] = []

  if (!isDirectory(root)) {
    return { files, namespaces, policies, issues: [{ code: "COMMANDS_DIR_MISSING", message: `commands directory not found: ${root}` }] }
  }

  const visit = (abs: string, segments: string[]): void => {
    const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
    const fileNames = new Set(entries.filter((e) => isFileEntry(abs, e)).map((e) => e.name))
    for (const entry of entries) {
      const name = entry.name
      const rel = [...segments, name].join("/")
      const childAbs = join(abs, name)
      const isDir = isDirEntry(abs, entry)

      if (name.startsWith("_") || name.startsWith(".")) {
        if (name === "_index.md" && !isDir) {
          namespaces.push({ id: segments.join("."), description: readFileSync(childAbs, "utf8").trim() })
        }
        // 폴더 정책 (spec §4). 이 폴더가 commands/ 트리에 포함될 때만 (private 폴더 안은 방문하지 않는다)
        if (name === POLICY_FILE && isFileEntry(abs, entry)) policies.push(rel)
        continue
      }

      if (isDir) {
        if (!isSegment(name)) {
          issues.push({ code: "INVALID_SEGMENT", message: `directory "${name}" is not kebab-case`, file: rel })
          continue
        }
        if (fileNames.has(`${name}.ts`)) {
          issues.push({
            code: "PATH_COLLISION",
            message: `${[...segments, `${name}.ts`].join("/")} and ${rel}/ coexist. Use ${rel}/index.ts for the namespace command`,
            file: rel,
          })
          continue
        }
        visit(childAbs, [...segments, name])
        continue
      }

      if (!name.endsWith(".ts") || EXCLUDED_SUFFIXES.some((s) => name.endsWith(s))) continue
      if (!isFileEntry(abs, entry)) continue
      const base = name.slice(0, -".ts".length)
      if (base === "index") {
        if (segments.length === 0) {
          issues.push({ code: "ROOT_INDEX", message: "commands/index.ts has no ID", file: rel })
          continue
        }
        files.push({ id: segments.join("."), file: rel })
        continue
      }
      if (!isSegment(base)) {
        issues.push({ code: "INVALID_SEGMENT", message: `file "${name}" is not kebab-case`, file: rel })
        continue
      }
      files.push({ id: [...segments, base].join("."), file: rel })
    }
  }

  visit(root, [])
  return { files, namespaces, policies: policies.sort(), issues }
}

/** 파일 트리 해석 + 각 파일의 default export (defineCommand) import */
export async function scanCommands(dir: string): Promise<ScanResult> {
  const root = resolve(dir)
  const { files, namespaces, policies: policyFiles } = walkCommands(root)
  const { commands, issues } = await importCommands(root, files)
  const policies = await importPolicies(root, policyFiles)
  issues.push(...policies.issues)
  if (issues.length > 0) throw new MextBuildError(issues)
  return { dir: root, commands, namespaces, policies: policies.policies }
}

/**
 * scanCommands 의 수집형 (mext build 의 일괄 검증용). 던지지 않는다.
 * 파일 규칙 위반이 있어도 해석된 파일은 import 해 LOAD_FAILED · INVALID_COMMAND 까지 issues 에 모은다
 */
export async function collectCommands(dir: string): Promise<ScanResult & { issues: BuildIssue[] }> {
  const root = resolve(dir)
  const walked = collectWalk(root)
  const { commands, issues } = await importCommands(root, walked.files)
  const policies = await importPolicies(root, walked.policies)
  return { dir: root, commands, namespaces: walked.namespaces, policies: policies.policies, issues: [...walked.issues, ...issues, ...policies.issues] }
}

/**
 * _policy.ts import (spec §4 폴더 정책). default export 가 definePolicy 결과가 아님 · definePolicy 형식 오류 (TypeError) = INVALID_POLICY,
 * 그 외 import 실패 = LOAD_FAILED
 */
async function importPolicies(root: string, files: readonly string[]): Promise<{ policies: PolicyEntry[]; issues: BuildIssue[] }> {
  const issues: BuildIssue[] = []
  const policies: PolicyEntry[] = []
  for (const file of files) {
    let mod: { default?: unknown }
    try {
      mod = (await import(pathToFileURL(join(root, file)).href)) as { default?: unknown }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      issues.push({ code: message.startsWith("definePolicy: ") ? "INVALID_POLICY" : "LOAD_FAILED", message, file })
      continue
    }
    if (!isPolicy(mod.default)) {
      issues.push({ code: "INVALID_POLICY", message: "default export of _policy.ts is not a definePolicy result", file })
      continue
    }
    policies.push({ file, policy: mod.default })
  }
  return { policies, issues }
}

/**
 * 명령어에 폴더 정책 적용 (spec §4). 위치 기준: 명령어 파일의 폴더와 상위 폴더의 _policy.ts (루트부터).
 * 파일 없는 명령어 (내장 feedback) = 루트 정책만. 적용된 정책 = RegistryCommandInput.policies
 */
export function withPolicies(commands: readonly RegistryCommandInput[], policies: readonly PolicyEntry[]): RegistryCommandInput[] {
  if (policies.length === 0) return [...commands]
  const byFile = new Map(policies.map((p) => [p.file, p.policy]))
  const files = new Set(byFile.keys())
  return commands.map((entry) => {
    const applied = policyFilesFor(entry.file, files)
    if (applied.length === 0) return entry
    return { ...entry, command: applyPolicies(entry.command, applied.map((f) => byFile.get(f)!)), policies: applied }
  })
}

async function importCommands(
  root: string,
  files: readonly ScannedFile[],
): Promise<{ commands: RegistryCommandInput[]; issues: BuildIssue[] }> {
  const issues: BuildIssue[] = []
  const commands: RegistryCommandInput[] = []
  for (const { id, file } of files) {
    let mod: { default?: unknown }
    try {
      mod = (await import(pathToFileURL(join(root, file)).href)) as { default?: unknown }
    } catch (error) {
      issues.push({ code: "LOAD_FAILED", message: error instanceof Error ? error.message : String(error), file, id })
      continue
    }
    if (!isCommand(mod.default)) {
      issues.push({ code: "INVALID_COMMAND", message: "default export is not a defineCommand result", file, id })
      continue
    }
    commands.push({ id, file, command: mod.default })
  }
  return { commands, issues }
}

/** 개발 모드 런타임 스캔: commands/ → Registry. features = mext.config.ts features (specs/extensions.md §2.3) */
export async function loadRegistry(dir: string, options: LoadRegistryOptions = {}): Promise<Registry> {
  const scanned = await scanCommands(dir)
  const builtin = withFeedback(scanned.commands, options)
  if (builtin.issues.length > 0) throw new MextBuildError(builtin.issues)
  return createRegistry({
    ...scanned,
    commands: withPolicies(builtin.commands, scanned.policies),
    namespaces: [...scanned.namespaces, ...builtin.namespaces],
    root: dir,
    ...(options.features ? { features: options.features } : {}),
  })
}

/** loadRegistry 옵션 = mext.config.ts 의 일부 (features · 내장 명령어 feedback 과 그 server 정보) */
export interface LoadRegistryOptions {
  features?: readonly Feature[] | undefined
  /** true = mext dev 전용 (devFeedback 로 바꾼 뒤 넘긴다). 그 외 = FEEDBACK_DEV_ONLY */
  feedback?: FeedbackConfig | true | undefined
  mcp?: { name?: string } | undefined
  cli?: { version?: string } | undefined
  /** feedback dedupe · rateLimit 공유 저장소 */
  state?: MextState | undefined
  /** 실패 영수증 서명 키 원천 (config.secret, 없으면 MEXT_SECRET) */
  secret?: string | undefined
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function isDirEntry(parent: string, entry: Dirent): boolean {
  return entry.isDirectory() || (entry.isSymbolicLink() && isDirectory(join(parent, entry.name)))
}

function isFileEntry(parent: string, entry: Dirent): boolean {
  if (entry.isFile()) return true
  if (!entry.isSymbolicLink()) return false
  try {
    return statSync(join(parent, entry.name)).isFile()
  } catch {
    return false
  }
}
