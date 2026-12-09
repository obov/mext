import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { relative, resolve, sep } from "node:path"
import type { BuildIssue } from "../errors.ts"
import type { Feature } from "../features.ts"
import type { Icon } from "../icons.ts"
import { pluginExtensionValues, type PluginConfig } from "../plugin.ts"
import type { Registry } from "../registry.ts"
import type { SkillsConfig, SkillWarning } from "../skills.ts"
import { pluginPathProblem } from "./agent-plugins.ts"

/**
 * target 공통 (specs/extensions.md §5): 이름 · 사용법 오류 · 묶음 모양 · scope plugin 기능 emit 수집 · 프로젝트 파일 읽기.
 * 대상별 생성 (manifest 모양 · 검사) = targets/<이름>.ts
 */

export const TARGETS = ["openai", "claude", "registry"] as const
export type TargetName = (typeof TARGETS)[number]
/** 클라이언트 plugin 묶음 target = --target all 이 만드는 것. registry 는 all 에 들지 않는다 (specs/extensions.md §5.5) */
export const ALL_TARGETS: readonly TargetName[] = ["openai", "claude"]
/** --target all = ALL_TARGETS 전부 */
export const TARGET_ALL = "all"
/** .mext 기준 산출 폴더 */
export const TARGETS_DIR = "targets"

/** 출력 namespace → 기본 target (emit 규칙에 target 이 없을 때) */
const NAMESPACE_TARGETS: Readonly<Record<string, TargetName>> = { "com.openai": "openai", "com.anthropic": "claude" }

/** --target 사용법 오류 (모르는 target · plugin 설정 없음). CLI exit 2 */
export class TargetUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TargetUsageError"
  }
}

export interface TargetWarning {
  /**
   * PLUGIN_TARGET = 기능 emit 경고 (예 apps id 접두). PLUGIN_PASSTHROUGH = 검사 없이 내보낸 통로 키 (specs/extensions.md §3.5).
   * SKILL_* = specs/extensions.md §5.1
   */
  code: "PLUGIN_TARGET" | "PLUGIN_PASSTHROUGH" | SkillWarning["code"]
  message: string
}

/**
 * 묶음 종류 (specs/extensions.md §5 "묶음 종류"). upload = ChatGPT 업로드 (.app.json), local = 개인 marketplace (mcp.json),
 * portal = ChatGPT 공개 디렉터리 제출 (Skills only: apps · mcp 없음, 제출 규칙 P1)
 */
export const BUNDLES = ["upload", "local", "portal"] as const
export type BundleKind = (typeof BUNDLES)[number]

export interface TargetBundle {
  target: TargetName
  /** 없음 = 선언 그대로 (기본 묶음) */
  bundle?: BundleKind
  name: string
  version?: string
  /** plugin 루트 기준 posix 경로 → 내용 (경로 정렬) */
  files: ReadonlyMap<string, Uint8Array>
  skills: string[]
  /** 검사 없이 내보낸 통로 키 (specs/extensions.md §3.5, claude = plugin.json 최상위). 없음 = undefined */
  passthrough?: string[]
  mcp: boolean
  app: boolean
  /** --archive: plugin 루트 = ZIP 루트 */
  archive?: Uint8Array
  /** bundle local: 개인 marketplace 파일 (~/.agents/plugins/marketplace.json 형식) */
  marketplace?: Uint8Array
  /** INVALID_PLUGIN · INVALID_SKILL · INVALID_EXTENSION (entrypoint 표시). 있으면 쓰지 않는다 */
  issues: BuildIssue[]
  warnings: TargetWarning[]
}

export interface TargetInput {
  /** 프로젝트 루트 (skills/ · 기능 emit 의 복사 원천) */
  cwd: string
  plugin: PluginConfig | undefined
  /** mcp.json 서버 키. 기본 plugin.name (mext.config.ts mcp.name) */
  serverName?: string | undefined
  catalog: ReadonlyMap<string, Feature>
  /** Skill 본문의 명령어 참조 검사 · entrypoint 표시 판정 (없으면 하지 않는다) */
  registry?: Registry
  /** mext.config.ts mcp.icons (인라인 값). entrypoint 표시 판정의 서버 아이콘 */
  serverIcons?: readonly Icon[] | undefined
  /** 묶음 종류. 없음 = 선언 그대로 */
  bundle?: BundleKind | undefined
  /** ZIP 도 만든다 (bundle upload · portal 만) */
  archive?: boolean | undefined
  /** mext.config.ts skills (제외 패턴, specs/extensions.md §2.5) */
  skills?: SkillsConfig | undefined
}

/** target 이름 확인 (all = all 허용 시). 모르는 이름 · plugin 없음 = TargetUsageError */
export function assertTarget(target: string, plugin: PluginConfig | undefined, options: { all?: boolean } = {}): asserts target is TargetName {
  const names: readonly string[] = options.all === true ? [...TARGETS, TARGET_ALL] : TARGETS
  if (!names.includes(target)) throw new TargetUsageError(`unknown target "${target}" (available: ${names.join(", ")})`)
  if (plugin === undefined) throw new TargetUsageError(`--target ${target} needs plugin in mext.config.ts (plugin: { name, … })`)
}

/** --bundle · --archive 조합 확인. 잘못된 값 · --target 없음 · upload · portal 없는 --archive = TargetUsageError */
export function assertBundle(target: string | undefined, bundle: string | undefined, archive: boolean | undefined): asserts bundle is BundleKind | undefined {
  if (bundle !== undefined && !(BUNDLES as readonly string[]).includes(bundle)) throw new TargetUsageError(`unknown bundle "${bundle}" (available: ${BUNDLES.join(", ")})`)
  // --bundle · --archive = openai 전용 (claude · all 과 함께 = 오류)
  if (target !== "openai" && (bundle !== undefined || archive === true)) throw new TargetUsageError(`--${bundle !== undefined ? "bundle" : "archive"} needs --target openai`)
  if (archive === true && bundle !== "upload" && bundle !== "portal") {
    throw new TargetUsageError("--archive needs --bundle upload or --bundle portal (the ZIP is for ChatGPT > Plugins > Upload plugin or the OpenAI developer portal)")
  }
}

/** 산출 폴더 이름 (.mext/targets 기준): openai · openai-upload · openai-local · openai-portal · claude */
export function targetDirName(bundle: Pick<TargetBundle, "target" | "bundle">): string {
  return bundle.bundle !== undefined ? `${bundle.target}-${bundle.bundle}` : bundle.target
}

export interface PluginEmitSink {
  /** 기능 id 를 건너뛴다 (예 bundle local 의 apps) */
  skip?: (id: string) => boolean
  /** 출력 namespace 의 manifest 병합 위치 */
  into: (namespace: string) => Record<string, unknown>
  /** 병합 충돌 메시지의 위치 표기 */
  where: (namespace: string, key: string) => string
  /** target 이 만드는 파일 (기능 emit 금지) */
  reserved: (file: string) => boolean
  files: Map<string, Uint8Array>
  fail: (message: string) => void
  warnings: TargetWarning[]
}

/**
 * scope plugin 기능 emit (카탈로그 id 순) 중 이 target 의 규칙 → manifest 병합 · plugin 루트 파일 · 경고.
 * 같은 키 두 번 · 루트 밖 · 예약 파일 · 두 번 낸 파일 = fail
 */
export function emitPluginFeatures(input: TargetInput, plugin: PluginConfig, target: TargetName, sink: PluginEmitSink): void {
  const values = pluginExtensionValues(plugin, input.catalog)
  for (const [id, feature] of input.catalog) {
    const slash = id.indexOf("/")
    const value = values[id.slice(0, slash)]?.[id.slice(slash + 1)]
    if (value === undefined || sink.skip?.(id) === true) continue
    for (const [ns, rule] of Object.entries(feature.emit)) {
      if (rule.plugin === undefined || (rule.target ?? NAMESPACE_TARGETS[ns]) !== target) continue
      const emitted = rule.plugin(value, { cwd: input.cwd, plugin })
      const into = sink.into(ns)
      for (const [key, v] of Object.entries(emitted.manifest ?? {})) {
        if (key in into) sink.fail(`${id}: ${sink.where(ns, key)} is already set by another feature`)
        else into[key] = v
      }
      for (const [path, content] of Object.entries(emitted.files ?? {})) {
        const problem = pluginPathProblem(path)
        if (problem !== undefined) {
          sink.fail(`${id}: file ${problem}`)
          continue
        }
        const file = path.slice(2)
        if (sink.reserved(file)) sink.fail(`${id}: file ${path} is generated by the target`)
        else if (sink.files.has(file)) sink.fail(`${id}: file ${path} is emitted twice`)
        else {
          const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content instanceof Uint8Array ? content : readProjectFile(input.cwd, content.copy, `${id}: `, sink.fail)
          if (bytes !== undefined) sink.files.set(file, bytes)
        }
      }
      for (const message of emitted.warnings ?? []) sink.warnings.push({ code: "PLUGIN_TARGET", message: `${id}: ${message}` })
    }
  }
}

/** 통로 키 (specs/extensions.md §3.5): 선언 값의 [키, 값] 사전순 (UTF-16 코드 단위). 없음 · 빈 객체 = [] */
export function passthroughEntries(input: TargetInput, plugin: PluginConfig, ns: string, key: string): Array<[string, unknown]> {
  const value = pluginExtensionValues(plugin, input.catalog)[ns]?.[key]
  if (!isRecord(value)) return []
  return Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

/** 카탈로그의 그 namespace 기능 이름 (id 의 / 뒤) */
export function featureNames(input: TargetInput, ns: string): string[] {
  return [...input.catalog.keys()].filter((id) => id.startsWith(`${ns}/`)).map((id) => id.slice(ns.length + 1))
}

/** plugin.readme · licenseFile → plugin 루트 파일 이름 (specs/extensions.md §2.2) */
export const PLUGIN_DOC_FILES = { readme: "README.md", licenseFile: "LICENSE" } as const

/**
 * plugin.readme · licenseFile 을 묶음 루트 README.md · LICENSE 로 넣는다 (모든 target · 묶음 종류).
 * 기능 emit 이 같은 파일을 냈으면 fail. 반환 = README 내용 (없으면 undefined)
 */
export function addPluginDocFiles(input: TargetInput, plugin: PluginConfig, files: Map<string, Uint8Array>, fail: (message: string) => void): Uint8Array | undefined {
  let readme: Uint8Array | undefined
  for (const [key, file] of Object.entries(PLUGIN_DOC_FILES) as Array<[keyof typeof PLUGIN_DOC_FILES, string]>) {
    const path = plugin[key]
    if (path === undefined) continue
    if (files.has(file)) {
      fail(`plugin.${key}: ${file} is also emitted by a feature`)
      continue
    }
    const bytes = readProjectFile(input.cwd, path, `plugin.${key}: `, fail)
    if (bytes === undefined) continue
    files.set(file, bytes)
    if (key === "readme") readme = bytes
  }
  return readme
}

/** 프로젝트 루트 기준 "./" 경로 파일 읽기. 루트 밖 · 심볼릭 링크 · 없음 = fail 후 undefined */
export function readProjectFile(cwd: string, path: string, prefix: string, fail: (message: string) => void): Uint8Array | undefined {
  const problem = pluginPathProblem(path)
  if (problem !== undefined) {
    fail(`${prefix}source ${problem}`)
    return undefined
  }
  const abs = resolve(cwd, path)
  try {
    if (lstatSync(abs).isSymbolicLink()) {
      fail(`${prefix}${path} must not be a symbolic link`)
      return undefined
    }
    const root = realpathSync(cwd)
    const rel = relative(root, realpathSync(abs))
    if (rel === "" || rel.startsWith(`..${sep}`) || rel === "..") {
      fail(`${prefix}${path} resolves outside the project`)
      return undefined
    }
    if (!lstatSync(abs).isFile()) {
      fail(`${prefix}${path} is not a file`)
      return undefined
    }
    return readFileSync(abs)
  } catch {
    fail(`${prefix}${path} not found`)
    return undefined
  }
}

/** 문자열 값 중 "./" · "../" 로 시작하는 것 (경로 값) */
export function pathValues(value: unknown, where: string): Array<[string, string]> {
  if (typeof value === "string") return value.startsWith("./") || value.startsWith("../") ? [[where, value]] : []
  if (Array.isArray(value)) return value.flatMap((v, i) => pathValues(v, `${where}[${i}]`))
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([k, v]) => pathValues(v, /^[A-Za-z_$][\w$]*$/.test(k) ? `${where}.${k}` : `${where}["${k}"]`))
  }
  return []
}

export function pick<T extends object>(value: T, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.flatMap((k) => (k in value ? [[k, (value as Record<string, unknown>)[k]]] : [])))
}

/** JSON = 2칸 들여쓰기 + 끝 줄바꿈 */
export function json(value: unknown): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
