import { readdirSync, statSync, type Dirent } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { BuildIssue, BuildIssueCode } from "./errors.ts"
import { isSegment } from "./ids.ts"

/**
 * commands/ 외 스캔 폴더 (resources/ · prompts/) 의 공통 파일 규칙 (§12.3 "공통 = §3").
 * private (`_` · `.` 접두) · 제외 (*.test.ts · *.spec.ts · *.d.ts) · 폴더 · 파일 kebab-case.
 * 폴더 없음 = 기능 없음 (issue 아님). 식별자 규칙 (중복 등) 은 호출자 몫
 */

export interface ModuleFile {
  /** 폴더 기준 상대 경로 (posix) */
  file: string
  /** 경로 세그먼트 (.ts 제외, index 포함) */
  segments: string[]
}

const EXCLUDED_SUFFIXES = [".test.ts", ".spec.ts", ".d.ts"]

/** label = issue 의 file 접두 (폴더 이름) */
export function walkModuleFiles(dir: string, label: string): { files: ModuleFile[]; issues: BuildIssue[] } {
  const root = resolve(dir)
  const files: ModuleFile[] = []
  const issues: BuildIssue[] = []
  if (!isDirectory(root)) return { files, issues }

  const visit = (abs: string, segments: string[]): void => {
    const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
    for (const entry of entries) {
      const name = entry.name
      if (name.startsWith("_") || name.startsWith(".")) continue
      const rel = [...segments, name].join("/")
      const childAbs = join(abs, name)
      if (isDirEntry(abs, entry)) {
        if (!isSegment(name)) {
          issues.push({ code: "INVALID_SEGMENT", message: `directory "${name}" is not kebab-case`, file: `${label}/${rel}` })
          continue
        }
        visit(childAbs, [...segments, name])
        continue
      }
      if (!name.endsWith(".ts") || EXCLUDED_SUFFIXES.some((s) => name.endsWith(s))) continue
      if (!isFileEntry(abs, entry)) continue
      const base = name.slice(0, -".ts".length)
      if (!isSegment(base)) {
        issues.push({ code: "INVALID_SEGMENT", message: `file "${name}" is not kebab-case`, file: `${label}/${rel}` })
        continue
      }
      files.push({ file: rel, segments: [...segments, base] })
    }
  }

  visit(root, [])
  return { files, issues }
}

/** 각 파일의 default export import. import 실패 = LOAD_FAILED, guard 불통과 = invalidCode */
export async function importModuleDefaults<T>(
  dir: string,
  files: readonly ModuleFile[],
  label: string,
  guard: (value: unknown) => value is T,
  invalidCode: BuildIssueCode,
  definer: string,
): Promise<{ modules: (ModuleFile & { value: T })[]; issues: BuildIssue[] }> {
  const root = resolve(dir)
  const modules: (ModuleFile & { value: T })[] = []
  const issues: BuildIssue[] = []
  for (const entry of files) {
    let mod: { default?: unknown }
    try {
      mod = (await import(pathToFileURL(join(root, entry.file)).href)) as { default?: unknown }
    } catch (error) {
      issues.push({ code: "LOAD_FAILED", message: error instanceof Error ? error.message : String(error), file: `${label}/${entry.file}` })
      continue
    }
    if (!guard(mod.default)) {
      issues.push({ code: invalidCode, message: `default export is not a ${definer} result`, file: `${label}/${entry.file}` })
      continue
    }
    modules.push({ ...entry, value: mod.default })
  }
  return { modules, issues }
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
