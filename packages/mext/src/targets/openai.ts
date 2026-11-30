import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { relative, resolve, sep } from "node:path"
import { brandImageProblems } from "../brand-images.ts"
import { appIdFormatMessage, OPENAI_APP_FILE, OPENAI_APP_ID, OPENAI_INTERFACE_PATHS } from "../catalog.ts"
import type { BuildIssue } from "../errors.ts"
import { registryLabelFindings } from "../entrypoint-labels.ts"
import type { Icon } from "../icons.ts"
import type { Feature } from "../features.ts"
import { pluginExtensionValues, type PluginConfig } from "../plugin.ts"
import type { Registry } from "../registry.ts"
import { collectSkills, SKILLS_DIR, type SkillWarning } from "../skills.ts"
import { ARCHIVE_MAX_BYTES, archiveProblems, zipArchive } from "../zip.ts"
import { MCP_CONFIG_FILE, MCP_SCHEMA, mcpConfigProblems, PLUGIN_MANIFEST_FILE, PLUGIN_SCHEMA, pluginManifestProblems, pluginPathProblem } from "./agent-plugins.ts"

/**
 * openai target (specs/extensions.md §5): plugin 설정 · 카탈로그 → Agent Plugins 포터블 plugin 루트 (메모리).
 * plugin.json (extensions = scope plugin 기능 emit 병합) · mcp.json · skills/ · 기능 emit 파일. .codex-plugin 은 만들지 않는다.
 * 쓰기 전 T1 검사 (INVALID_PLUGIN) · Skill 검사 (INVALID_SKILL). mext build --target · mext test --target 이 같은 함수를 쓴다
 */

export const TARGETS = ["openai"] as const
export type TargetName = (typeof TARGETS)[number]
/** .mext 기준 산출 폴더 */
export const TARGETS_DIR = "targets"

/** 출력 namespace → 기본 target (emit 규칙에 target 이 없을 때) */
const NAMESPACE_TARGETS: Readonly<Record<string, TargetName>> = { "com.openai": "openai" }

/** --target 사용법 오류 (모르는 target · plugin 설정 없음). CLI exit 2 */
export class TargetUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TargetUsageError"
  }
}

export interface TargetWarning {
  /** PLUGIN_TARGET = 기능 emit 경고 (예 apps id 접두). SKILL_* = specs/extensions.md §5.1 */
  code: "PLUGIN_TARGET" | SkillWarning["code"]
  message: string
}

/** 묶음 종류 (specs/extensions.md §5 "묶음 종류"). upload = ChatGPT 업로드 (.app.json), local = 개인 marketplace (mcp.json) */
export const BUNDLES = ["upload", "local"] as const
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
  /** ZIP 도 만든다 (bundle upload 만) */
  archive?: boolean | undefined
}

/** target 이름 확인. 모르는 이름 · plugin 없음 = TargetUsageError */
export function assertTarget(target: string, plugin: PluginConfig | undefined): asserts target is TargetName {
  if (!(TARGETS as readonly string[]).includes(target)) throw new TargetUsageError(`unknown target "${target}" (available: ${TARGETS.join(", ")})`)
  if (plugin === undefined) throw new TargetUsageError(`--target ${target} needs plugin in mext.config.ts (plugin: { name, … })`)
}

/** --bundle · --archive 조합 확인. 잘못된 값 · --target 없음 · upload 없는 --archive = TargetUsageError */
export function assertBundle(target: string | undefined, bundle: string | undefined, archive: boolean | undefined): asserts bundle is BundleKind | undefined {
  if (bundle !== undefined && !(BUNDLES as readonly string[]).includes(bundle)) throw new TargetUsageError(`unknown bundle "${bundle}" (available: ${BUNDLES.join(", ")})`)
  if (target === undefined && (bundle !== undefined || archive === true)) throw new TargetUsageError(`--${bundle !== undefined ? "bundle" : "archive"} needs --target openai`)
  if (archive === true && bundle !== "upload") throw new TargetUsageError("--archive needs --bundle upload (the ZIP is for ChatGPT > Plugins > Upload plugin)")
}

/** 개인 marketplace 이름 (bundle local) */
export const LOCAL_MARKETPLACE = "mext-local"
const LOCAL_SUFFIX = "-local"

/** openai target 묶음 (메모리). 같은 입력 = 같은 바이트 */
export function openAiTarget(input: TargetInput): TargetBundle {
  const plugin = input.plugin
  if (plugin === undefined) throw new TargetUsageError("--target openai needs plugin in mext.config.ts (plugin: { name, … })")
  const issues: BuildIssue[] = []
  const warnings: TargetWarning[] = []
  const files = new Map<string, Uint8Array>()
  const fail = (message: string): void => void issues.push({ code: "INVALID_PLUGIN", message })
  const reserved = (path: string): boolean => path === PLUGIN_MANIFEST_FILE || path === MCP_CONFIG_FILE || path === SKILLS_DIR || path.startsWith(`${SKILLS_DIR}/`)
  const bundle = input.bundle
  // local = 업로드한 같은 이름 plugin 과 설치 · 캐시 · 설정 키가 겹치지 않게 (specs/extensions.md §5 묶음 종류)
  const name = bundle === "local" ? `${plugin.name}${LOCAL_SUFFIX}` : plugin.name

  // scope plugin 기능 emit (카탈로그 id 순). local = 등록 연결 (.app.json) 을 넣지 않는다
  const extensions: Record<string, Record<string, unknown>> = {}
  const values = pluginExtensionValues(plugin, input.catalog)
  for (const [id, feature] of input.catalog) {
    const slash = id.indexOf("/")
    const value = values[id.slice(0, slash)]?.[id.slice(slash + 1)]
    if (value === undefined || (bundle === "local" && id === "com.openai/apps")) continue
    for (const [ns, rule] of Object.entries(feature.emit)) {
      if (rule.plugin === undefined || (rule.target ?? NAMESPACE_TARGETS[ns]) !== "openai") continue
      const emitted = rule.plugin(value, { cwd: input.cwd })
      const into = (extensions[ns] ??= {})
      for (const [key, v] of Object.entries(emitted.manifest ?? {})) {
        if (key in into) fail(`${id}: extensions["${ns}"].${key} is already set by another feature`)
        else into[key] = v
      }
      for (const [path, content] of Object.entries(emitted.files ?? {})) {
        const problem = pluginPathProblem(path)
        if (problem !== undefined) {
          fail(`${id}: file ${problem}`)
          continue
        }
        const file = path.slice(2)
        if (reserved(file)) fail(`${id}: file ${path} is generated by the target`)
        else if (files.has(file)) fail(`${id}: file ${path} is emitted twice`)
        else {
          const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content instanceof Uint8Array ? content : readProjectFile(input.cwd, content.copy, `${id}: `, fail)
          if (bytes !== undefined) files.set(file, bytes)
        }
      }
      for (const message of emitted.warnings ?? []) warnings.push({ code: "PLUGIN_TARGET", message: `${id}: ${message}` })
    }
  }

  const openai = extensions["com.openai"]
  if (bundle === "local" && isRecord(openai?.interface) && typeof openai.interface.displayName === "string") {
    openai.interface = { ...openai.interface, displayName: `${openai.interface.displayName} (local)` }
  }
  // upload = .app.json id 형식 위반이 오류 (submission-errors app_id_format). 기본 묶음 = 기능 emit 경고
  const app = bundle === "upload" ? files.get(OPENAI_APP_FILE) : undefined
  if (app !== undefined) {
    const apps = (JSON.parse(new TextDecoder().decode(app)) as { apps: Record<string, { id: string }> }).apps
    for (const [alias, { id }] of Object.entries(apps)) {
      if (OPENAI_APP_ID.test(id)) continue
      const message = `com.openai/apps: ${appIdFormatMessage(alias, id)}`
      fail(message)
      // 같은 내용의 기능 emit 경고는 오류로 바뀐다
      const at = warnings.findIndex((w) => w.message === message)
      if (at >= 0) warnings.splice(at, 1)
    }
  }

  const manifest: Record<string, unknown> = {
    $schema: PLUGIN_SCHEMA,
    name,
    ...(plugin.version !== undefined ? { version: plugin.version } : {}),
    ...(plugin.description !== undefined ? { description: plugin.description } : {}),
    ...(plugin.author !== undefined ? { author: pick(plugin.author, ["name", "email", "url"]) } : {}),
    ...(plugin.homepage !== undefined ? { homepage: plugin.homepage } : {}),
    ...(plugin.repository !== undefined ? { repository: plugin.repository } : {}),
    ...(plugin.license !== undefined ? { license: plugin.license } : {}),
    ...(plugin.keywords !== undefined ? { keywords: [...plugin.keywords] } : {}),
    ...(Object.keys(extensions).length > 0 ? { extensions } : {}),
  }
  // Skill 먼저 묶는다: extensions 경로 값이 skills/ 를 가리킬 수 있다 (onboardingSkill)
  const skills = collectSkills(input.cwd, input.registry ? { registry: input.registry } : {})
  for (const skill of skills.skills) {
    for (const file of skill.files) files.set(`${SKILLS_DIR}/${skill.name}/${file}`, readFileSync(resolve(skill.dir, file)))
  }

  for (const p of pluginManifestProblems(manifest)) fail(p)
  // extensions 안 경로 값 = 루트 안 · 묶음에 있는 파일
  for (const [where, path] of pathValues(extensions, "extensions")) {
    const problem = pluginPathProblem(path)
    if (problem !== undefined) fail(`${PLUGIN_MANIFEST_FILE}: ${where} ${problem}`)
    else if (!files.has(path.slice(2))) fail(`${PLUGIN_MANIFEST_FILE}: ${where} points to ${path}, which is not in the bundle`)
  }
  // 로고 파일 · 로고 없음 (specs/extensions.md §3.3 com.openai/interface)
  const iface = extensions["com.openai"]?.interface as Readonly<Record<string, unknown>> | undefined
  for (const key of OPENAI_INTERFACE_PATHS) {
    const path = iface?.[key]
    const bytes = typeof path === "string" ? files.get(path.slice(2)) : undefined
    if (bytes !== undefined) for (const p of brandImageProblems(path as string, bytes)) fail(`${PLUGIN_MANIFEST_FILE}: interface.${key} ${p}`)
  }
  const missingLogos = (["logo", "composerIcon"] as const).filter((key) => typeof iface?.[key] !== "string")
  if (missingLogos.length > 0) {
    warnings.push({
      code: "PLUGIN_TARGET",
      message: `com.openai/interface: ${missingLogos.join(" · ")} missing: plugin lists show a generic icon (the public directory requires logo and composerIcon)`,
    })
  }
  files.set(PLUGIN_MANIFEST_FILE, json(manifest))

  // 서버 = { type, url } 만: 인증 표기 (extensions) 는 Codex 해석기가 거부한다 (specs/extensions.md §5 "인증 표기").
  // upload = mcp.json 을 넣지 않는다 (업로드 묶음의 MCP 설정 = 승인 조직만), local = 필수
  if (plugin.mcp !== undefined && bundle !== "upload") {
    const config = { $schema: MCP_SCHEMA, mcpServers: { [input.serverName ?? plugin.name]: { type: "streamable-http", url: plugin.mcp.url } } }
    for (const p of mcpConfigProblems(config)) fail(p)
    files.set(MCP_CONFIG_FILE, json(config))
  }
  if (bundle === "local" && plugin.mcp === undefined) fail("--bundle local needs plugin.mcp.url in mext.config.ts (the local install connects to the server through mcp.json)")
  if (bundle === "upload" && skills.skills.length === 0) fail("--bundle upload needs at least one skill in skills/ (an uploaded plugin must contain a skill: archive_plugin_files_missing)")
  if (bundle === undefined && files.has(MCP_CONFIG_FILE) && files.has(OPENAI_APP_FILE)) {
    warnings.push({
      code: "PLUGIN_TARGET",
      message: "the bundle has both .app.json (registered connection) and mcp.json (bundled server): ChatGPT may connect to the server twice. Use --bundle upload (ChatGPT upload) or --bundle local (personal marketplace)",
    })
  }

  issues.push(...skills.issues)
  warnings.push(...skills.warnings)

  // entrypoint 표시 (specs/extensions.md §3.3): title · icons · 형식 = 오류, mimeType · sizes · 서버 아이콘 = 경고
  if (input.registry !== undefined) {
    for (const f of registryLabelFindings(input.registry, input.serverIcons)) {
      if (f.level === "error") issues.push({ code: "INVALID_EXTENSION", message: `com.openai/entrypoints: ${f.message}` })
      else if (f.level === "warning") warnings.push({ code: "PLUGIN_TARGET", message: `com.openai/entrypoints: ${f.message}` })
    }
  }

  const sorted = new Map([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  // upload = 업로드 규칙 (F3) 사본. ZIP 은 규칙을 통과할 때만
  let archive: Uint8Array | undefined
  if (bundle === "upload") {
    for (const p of archiveProblems(sorted)) fail(`upload: ${p}`)
    if (input.archive === true && issues.length === 0) {
      archive = zipArchive(sorted)
      if (archive.byteLength > ARCHIVE_MAX_BYTES) fail(`upload: the ZIP is ${archive.byteLength} bytes (at most 100 MB: archive_too_large)`)
    }
  }
  const category = isRecord(openai?.interface) && typeof openai.interface.category === "string" ? openai.interface.category : "Productivity"
  const marketplace =
    bundle === "local"
      ? json({
          name: LOCAL_MARKETPLACE,
          interface: { displayName: "mext local" },
          plugins: [{ name, source: { source: "local", path: `./.codex/plugins/${name}` }, policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category }],
        })
      : undefined
  return {
    target: "openai",
    ...(bundle !== undefined ? { bundle } : {}),
    name,
    ...(plugin.version !== undefined ? { version: plugin.version } : {}),
    files: sorted,
    skills: skills.skills.map((s) => s.name),
    mcp: sorted.has(MCP_CONFIG_FILE),
    app: sorted.has(OPENAI_APP_FILE),
    ...(archive !== undefined ? { archive } : {}),
    ...(marketplace !== undefined ? { marketplace } : {}),
    issues,
    warnings,
  }
}

/** 산출 폴더 이름 (.mext/targets 기준): openai · openai-upload · openai-local */
export function targetDirName(bundle: Pick<TargetBundle, "target" | "bundle">): string {
  return bundle.bundle !== undefined ? `${bundle.target}-${bundle.bundle}` : bundle.target
}

/** build 출력 (specs/extensions.md §5). dir = 묶음 폴더 (상대 경로). ZIP · marketplace 파일 = 폴더 옆 */
export function targetSummary(bundle: TargetBundle, dir: string): string {
  const parts = [
    `${bundle.name}${bundle.version !== undefined ? `@${bundle.version}` : ""}`,
    `${bundle.skills.length} skill${bundle.skills.length === 1 ? "" : "s"}`,
    ...(bundle.mcp ? [MCP_CONFIG_FILE] : []),
    ...(bundle.app ? [OPENAI_APP_FILE] : []),
  ]
  const lines = [`Plugin (${bundle.target}${bundle.bundle !== undefined ? `, ${bundle.bundle}` : ""}): ${dir}/ (${parts.join(", ")})`]
  if (bundle.archive !== undefined) {
    lines.push(`Archive: ${dir}.zip (${bundle.files.size} files, ${(bundle.archive.byteLength / 1024).toFixed(1)} KB). Upload: ChatGPT > Plugins > Upload plugin`)
  }
  if (bundle.marketplace !== undefined) {
    // 홈에 쓰지 않는다: 명령만 안내
    lines.push(
      "Install (personal marketplace; mext does not write to your home folder):",
      `  mkdir -p ~/.codex/plugins ~/.agents/plugins && cp -R ${dir} ~/.codex/plugins/${bundle.name}`,
      `  ~/.agents/plugins/marketplace.json: copy ${dir}.marketplace.json if the file does not exist, otherwise add its plugins[0] entry`,
      "  restart ChatGPT Desktop, then install the plugin from Plugins",
    )
  }
  return lines.join("\n")
}

/** 프로젝트 루트 기준 "./" 경로 파일 읽기. 루트 밖 · 심볼릭 링크 · 없음 = fail 후 undefined */
function readProjectFile(cwd: string, path: string, prefix: string, fail: (message: string) => void): Uint8Array | undefined {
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
function pathValues(value: unknown, where: string): Array<[string, string]> {
  if (typeof value === "string") return value.startsWith("./") || value.startsWith("../") ? [[where, value]] : []
  if (Array.isArray(value)) return value.flatMap((v, i) => pathValues(v, `${where}[${i}]`))
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([k, v]) => pathValues(v, /^[A-Za-z_$][\w$]*$/.test(k) ? `${where}.${k}` : `${where}["${k}"]`))
  }
  return []
}

function pick<T extends object>(value: T, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.flatMap((k) => (k in value ? [[k, (value as Record<string, unknown>)[k]]] : [])))
}

function json(value: unknown): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
