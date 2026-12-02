import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { brandImageProblems } from "../brand-images.ts"
import { appIdFormatMessage, OPENAI_APP_FILE, OPENAI_APP_ID, OPENAI_INTERFACE_KEYS, OPENAI_INTERFACE_PATHS } from "../catalog.ts"
import type { BuildIssue } from "../errors.ts"
import type { PluginConfig } from "../plugin.ts"
import { registryLabelFindings } from "../entrypoint-labels.ts"
import { collectSkills, SKILLS_DIR, skillsOptionsFor } from "../skills.ts"
import { ARCHIVE_MAX_BYTES, archiveProblems, zipArchive } from "../zip.ts"
import { MCP_CONFIG_FILE, MCP_SCHEMA, mcpConfigProblems, PLUGIN_MANIFEST_FILE, PLUGIN_SCHEMA, pluginManifestProblems, pluginPathProblem } from "./agent-plugins.ts"
import { addPluginDocFiles, emitPluginFeatures, featureNames, isRecord, json, passthroughEntries, pathValues, pick, TargetUsageError, type TargetBundle, type TargetInput, type TargetWarning } from "./common.ts"

/**
 * openai target (specs/extensions.md §5): plugin 설정 · 카탈로그 → Agent Plugins 포터블 plugin 루트 (메모리).
 * plugin.json (extensions = scope plugin 기능 emit 병합) · mcp.json · skills/ · 기능 emit 파일. .codex-plugin 은 만들지 않는다.
 * 쓰기 전 T1 검사 (INVALID_PLUGIN) · Skill 검사 (INVALID_SKILL). mext build --target · mext test --target 이 같은 함수를 쓴다
 */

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

  // scope plugin 기능 emit (카탈로그 id 순). local · portal = 등록 연결 (.app.json) 을 넣지 않는다
  const extensions: Record<string, Record<string, unknown>> = {}
  emitPluginFeatures(input, plugin, "openai", {
    skip: (id) => (bundle === "local" || bundle === "portal") && id === "com.openai/apps",
    into: (ns) => (extensions[ns] ??= {}),
    where: (ns, key) => `extensions["${ns}"].${key}`,
    reserved,
    files,
    fail,
    warnings,
  })

  // 통로 키 (specs/extensions.md §3.5): extensions["com.openai"] · interface 의 정식 키 뒤 사전순. 아는 키 = 오류
  const builtin = featureNames(input, "com.openai")
  const extraTop = passthroughEntries(input, plugin, "com.openai", "manifestExtra")
  const extraInterface = passthroughEntries(input, plugin, "com.openai", "interfaceExtra")
  if (extraTop.length > 0 || extraInterface.length > 0) {
    const into = (extensions["com.openai"] ??= {})
    const emittedKeys = Object.keys(into)
    for (const [key, value] of extraTop) {
      const at = `com.openai/manifestExtra: "${key}"`
      if (builtin.includes(key) || emittedKeys.includes(key)) fail(`${at} is a known com.openai key; use extensions["com.openai"].${key}`)
      else {
        into[key] = value
        warnings.push({ code: "PLUGIN_PASSTHROUGH", message: `${at} is passed through unchecked (not a known com.openai key)` })
      }
    }
    const iface: Record<string, unknown> = isRecord(into.interface) ? { ...into.interface } : {}
    for (const [key, value] of extraInterface) {
      const at = `com.openai/interfaceExtra: "${key}"`
      if (OPENAI_INTERFACE_KEYS.includes(key) || key in iface) fail(`${at} is a known interface key; use extensions["com.openai"].interface.${key}`)
      else {
        iface[key] = value
        warnings.push({ code: "PLUGIN_PASSTHROUGH", message: `${at} is passed through unchecked (not a known interface key)` })
      }
    }
    if (Object.keys(iface).length > 0) into.interface = iface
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
  const skills = collectSkills(input.cwd, { ...(input.registry ? { registry: input.registry } : {}), ...skillsOptionsFor(input.skills, "openai") })
  for (const skill of skills.skills) {
    for (const file of skill.files) files.set(`${SKILLS_DIR}/${skill.name}/${file}`, readFileSync(resolve(skill.dir, file)))
  }

  addPluginDocFiles(input, plugin, files, fail)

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
  // upload · portal = mcp.json 을 넣지 않는다 (업로드 묶음의 MCP 설정 = 승인 조직만), local = 필수
  if (plugin.mcp !== undefined && bundle !== "upload" && bundle !== "portal") {
    const config = { $schema: MCP_SCHEMA, mcpServers: { [input.serverName ?? plugin.name]: { type: "streamable-http", url: plugin.mcp.url } } }
    for (const p of mcpConfigProblems(config)) fail(p)
    files.set(MCP_CONFIG_FILE, json(config))
  }
  if (bundle === "local" && plugin.mcp === undefined) fail("--bundle local needs plugin.mcp.url in mext.config.ts (the local install connects to the server through mcp.json)")
  if (bundle === "upload" && skills.skills.length === 0) fail("--bundle upload needs at least one skill in skills/ (an uploaded plugin must contain a skill: archive_plugin_files_missing)")
  // portal = Skills only 제출 (specs/extensions.md §5 제출 규칙 P1). apps · mcp = 묶지 않고 알린다
  if (bundle === "portal") {
    const declared = plugin.extensions?.["com.openai"] as Record<string, unknown> | undefined
    if (declared?.apps !== undefined) warnings.push({ code: "PLUGIN_TARGET", message: "portal: com.openai/apps (.app.json) is excluded from a Skills only submission (app_configuration_excluded). With MCP submissions are not built yet" })
    if (plugin.mcp !== undefined) warnings.push({ code: "PLUGIN_TARGET", message: "portal: plugin.mcp (mcp.json) is excluded from a Skills only submission (mcp_configuration_excluded). With MCP submissions are not built yet" })
    warnings.push({ code: "PLUGIN_TARGET", message: PORTAL_SKILLS_ONLY_PAUSED })
    if (skills.skills.length === 0) fail("portal: needs at least one skill in skills/ (a public submission must contain a valid skill: plugin_runtime_surface_missing)")
    for (const p of portalProblems(plugin, openai)) fail(`portal: ${p}`)
  }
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
  // upload · portal = 업로드 규칙 (F3) 사본. ZIP 은 규칙을 통과할 때만
  let archive: Uint8Array | undefined
  if (bundle === "upload" || bundle === "portal") {
    for (const p of archiveProblems(sorted)) fail(`${bundle}: ${p}`)
    if (input.archive === true && issues.length === 0) {
      archive = zipArchive(sorted)
      if (archive.byteLength > ARCHIVE_MAX_BYTES) fail(`${bundle}: the ZIP is ${archive.byteLength} bytes (at most 100 MB: archive_too_large)`)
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

/** openai build 출력 (specs/extensions.md §5). dir = 묶음 폴더 (상대 경로). ZIP · marketplace 파일 = 폴더 옆 */
export function openAiSummary(bundle: TargetBundle, dir: string): string {
  const parts = [
    `${bundle.name}${bundle.version !== undefined ? `@${bundle.version}` : ""}`,
    `${bundle.skills.length} skill${bundle.skills.length === 1 ? "" : "s"}`,
    ...(bundle.mcp ? [MCP_CONFIG_FILE] : []),
    ...(bundle.app ? [OPENAI_APP_FILE] : []),
  ]
  const lines = [`Plugin (${bundle.target}${bundle.bundle !== undefined ? `, ${bundle.bundle}` : ""}): ${dir}/ (${parts.join(", ")})`]
  if (bundle.archive !== undefined) {
    const where = bundle.bundle === "portal" ? PORTAL_SUBMIT : "Upload: ChatGPT > Plugins > Upload plugin"
    lines.push(`Archive: ${dir}.zip (${bundle.files.size} files, ${(bundle.archive.byteLength / 1024).toFixed(1)} KB). ${where}`)
  } else if (bundle.bundle === "portal") lines.push(`${PORTAL_SUBMIT} · zip the folder, or build with --archive`)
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

/** 공개 디렉터리 제출 안내 (developers.openai.com plugins/deploy/submission, 2026-12-02) */
const PORTAL_SUBMIT =
  "Submit: https://platform.openai.com/plugins > Upload new or existing plugin > Submit for review (requires individual or business verification; a draft takes a new ZIP with Upload new version)"
/** 스킬만 있는 공개 제출 중단 (실측 2026-12-02, specs/extensions.md §5 스킬만 제출 중단). 재개가 실측되면 지운다 */
export const PORTAL_SKILLS_ONLY_PAUSED =
  "portal: OpenAI is not accepting skills-only submissions (observed 2026-12-02); use --bundle upload for personal or workspace install (ChatGPT > Plugins > Upload plugin)"

/** semver 2.0 (submission plugin_version_*: 명시적인 semver) */
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
/** 최종 디렉터리 제출 한도 (developers.openai.com plugins/deploy/submission · submission-errors, 2026-12-02) */
const PORTAL_LIMITS = { displayName: 30, shortDescription: 30, longDescription: 4000, developerName: 80, capability: 120, capabilities: 20, defaultPrompt: 128, defaultPrompts: 3, url: 1024, keywords: 25 } as const
const PORTAL_URL_KEYS = ["websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"] as const

/**
 * ChatGPT 공개 디렉터리 Skills only 제출 규칙 (specs/extensions.md §5 제출 규칙 P1). 위반 메시지 목록 (괄호 = 포털 오류 코드).
 * 글자 수 = 유니코드 코드 포인트. 문자 종류 (character_unsupported) 는 원문 규칙이 없어 보지 않는다
 */
export function portalProblems(plugin: PluginConfig, openai: Record<string, unknown> | undefined): string[] {
  const out: string[] = []
  const len = (v: string): number => Array.from(v).length
  if (plugin.version === undefined || !SEMVER.test(plugin.version)) out.push(`plugin.version must be an explicit semver such as 1.0.0 (got ${plugin.version === undefined ? "none" : JSON.stringify(plugin.version)}: plugin_version_invalid)`)
  if (plugin.description === undefined) out.push("plugin.description is required (plugin_description_missing)")
  if (plugin.author?.name === undefined || plugin.author.name.trim() === "") out.push("plugin.author.name is required (plugin_author_name_missing)")
  if ((plugin.keywords?.length ?? 0) > PORTAL_LIMITS.keywords) out.push(`plugin.keywords: at most ${PORTAL_LIMITS.keywords} (got ${plugin.keywords!.length})`)
  const iface = isRecord(openai?.interface) ? openai.interface : {}
  const str = (key: string): string | undefined => (typeof iface[key] === "string" ? (iface[key] as string) : undefined)
  const limited = (key: "displayName" | "shortDescription" | "longDescription" | "developerName", required: boolean, code: string): void => {
    const v = str(key)
    if (v === undefined) {
      if (required) out.push(`interface.${key} is required (${code}_required)`)
      return
    }
    if (len(v) > PORTAL_LIMITS[key]) out.push(`interface.${key} is ${len(v)} characters (at most ${PORTAL_LIMITS[key]}: ${code}_too_long)`)
  }
  limited("displayName", true, "submission_display_name")
  limited("shortDescription", true, "submission_subtitle")
  limited("longDescription", true, "submission_description")
  // 포털이 인증된 개발자 이름으로 바꾼다 (developer_name_defaulted): 없어도 된다
  limited("developerName", false, "submission_developer_name")
  if (str("category") === undefined) out.push("interface.category is required (plugin_category_missing)")
  if (str("logo") === undefined) out.push("interface.logo is required (plugin_logo_path_missing)")
  if (str("composerIcon") === undefined) out.push("interface.composerIcon is required (plugin_composer_icon_path_missing)")
  // 실측 (2026-12-02 초안 Findings blocking "Terms of service URL is required."). 문서는 skills-only 선택이라 적는다
  if (str("termsOfServiceURL") === undefined) out.push("interface.termsOfServiceURL is required (the portal blocks without it: \"Terms of service URL is required.\")")
  const capabilities = Array.isArray(iface.capabilities) ? (iface.capabilities as string[]) : []
  if (capabilities.length > PORTAL_LIMITS.capabilities) out.push(`interface.capabilities: at most ${PORTAL_LIMITS.capabilities} (got ${capabilities.length})`)
  for (const c of capabilities) if (len(c) > PORTAL_LIMITS.capability) out.push(`interface.capabilities: "${c.slice(0, 20)}…" is ${len(c)} characters (at most ${PORTAL_LIMITS.capability}: plugin_capability_invalid)`)
  const prompts = typeof iface.defaultPrompt === "string" ? [iface.defaultPrompt] : Array.isArray(iface.defaultPrompt) ? (iface.defaultPrompt as string[]) : []
  if (prompts.length > PORTAL_LIMITS.defaultPrompts) out.push(`interface.defaultPrompt: at most ${PORTAL_LIMITS.defaultPrompts} (got ${prompts.length})`)
  for (const [i, p] of prompts.entries()) {
    if (len(p) > PORTAL_LIMITS.defaultPrompt) out.push(`interface.defaultPrompt[${i}] is ${len(p)} characters (at most ${PORTAL_LIMITS.defaultPrompt})`)
    if (/(^|\s)@\S/.test(p)) out.push(`interface.defaultPrompt[${i}] must not @mention (plugin_default_prompt_mention)`)
    if (prompts.indexOf(p) !== i) out.push(`interface.defaultPrompt[${i}] repeats an earlier prompt (plugin_default_prompt_duplicate)`)
  }
  for (const key of PORTAL_URL_KEYS) {
    const v = str(key)
    if (v !== undefined && len(v) > PORTAL_LIMITS.url) out.push(`interface.${key} is ${len(v)} characters (at most ${PORTAL_LIMITS.url})`)
  }
  return out
}
