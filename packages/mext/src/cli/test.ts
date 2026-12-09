import { spawn } from "node:child_process"
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import type { AuditEvent } from "../audit.ts"
import { declaredEntrypoints, entrypointLabelFindings, iconLabel, serverIconFindings, type LabelFinding, type LabelTool } from "../entrypoint-labels.ts"
import type { Icon } from "../icons.ts"
import { featureCatalog } from "../catalog.ts"
import { isPluginOnlyProject, loadConfig, pluginWithVersion, projectVersion, resolveCommandsDir, type MextConfig } from "../config.ts"
import { MextBuildError } from "../errors.ts"
import type { Feature, MockHostAction } from "../features.ts"
import { otherSettingValue, settingsReadProblems, settingsServerFindings } from "../settings.ts"
import { readViewResource, UI_EXTENSIONS, type ViewResource } from "../inspect/app.ts"
import { resolveAudit } from "../inspect/audit.ts"
import { createInspector, InspectUsageError, resolveTarget, type CallRecord, type Inspector } from "../inspect/inspector.ts"
import { loadProfiles, ProfileFileError, type ProfileSet } from "../inspect/profiles.ts"
import { isRecord, type RemoteTool } from "../remote/client.ts"
import type { Registry } from "../registry.ts"
import { loadRegistry } from "../scan.ts"
import { claudeManualItems, claudeTarget, claudeToolFindings, claudeValidateItems, CLAUDE_MANIFEST_FILE } from "../targets/claude.ts"
import { ALL_TARGETS, assertTarget, TARGET_ALL, TargetUsageError, TARGETS, type TargetBundle, type TargetInput, type TargetName } from "../targets/common.ts"
import { openAiTarget } from "../targets/openai.ts"
import { REGISTRY_FILE, registryTarget } from "../targets/registry.ts"
import { CLAUDE_MARKETPLACE_FILE } from "../catalog.ts"
import { table } from "./help.ts"
import { eventsSkipped, eventsStep } from "./test-events.ts"
import type { CliIo } from "./io.ts"
import { EXIT, formatJson } from "./output.ts"

export const TEST_PROG = "mext test"

/**
 * mext test --target openai · claude · all (specs/extensions.md §6 · §6.1).
 * openai = 산출물 (메모리) · 서버 점검 · 모의 호스트 · codex (선택) · 수동 체크리스트.
 * claude = 산출물 (메모리) · 서버 점검 (디렉터리 도구 요건) · claude plugin validate (선택) · 수동 체크리스트. all = 둘 다 (단계마다 target).
 * exit 0 = fail 없음 · 1 = fail 있음 · 2 = 사용법 오류. checks 경고 · 거부 = fail 아님
 */

export type StepStatus = "pass" | "warn" | "fail" | "skip" | "manual"
export type ItemStatus = "pass" | "warn" | "fail" | "info" | "todo"

export interface TestItem {
  status: ItemStatus
  message: string
  /** 도구 이름 (서버 점검 · 모의 호스트) */
  tool?: string
  /** 모의 호스트 호출: 결과 code (ok = 없음) · trace ID · 감사 outcome */
  code?: string
  traceId?: string
  audit?: string
}

export interface TestStep {
  name: "artifacts" | "server" | "mock-host" | "codex" | "events" | "claude" | "install" | "manual"
  /** --target all 일 때 이 단계의 target */
  target?: TargetName
  status: StepStatus
  items: TestItem[]
}

export interface TestReport {
  target: string
  url?: string
  profile?: string
  ok: boolean
  steps: TestStep[]
  /** --baseline 비교 결과 (차이 있음 = ok false) */
  baseline?: BaselineResult
}

/** 비교하는 항목 값 (traceId 제외, message 안의 대상 url = <url>) */
export type BaselineItem = Pick<TestItem, "status" | "message" | "tool" | "code" | "audit">

export type BaselineDifference =
  | { kind: "field"; field: "target" | "profile"; baseline: string | null; current: string | null }
  | { kind: "status"; step: string; baseline: string | null; current: string | null }
  | { kind: "removed" | "added"; step: string; item: BaselineItem }

export interface BaselineResult {
  file: string
  ok: boolean
  differences: BaselineDifference[]
}

/** 서버가 정한 경계 (거부) = fail 아님 (specs/extensions.md §6) */
const REJECTIONS = new Set(["UNAUTHENTICATED", "PERMISSION_DENIED", "APPROVAL_REQUIRED", "INPUT_UNAVAILABLE", "INPUT_DECLINED", "RATE_LIMITED"])
/** 호스트가 부르는 모양을 서버가 받지 못함 · 실행 실패 = fail. 그 외 선언 오류 (도메인 오류) = warn */
const FAILURES = new Set(["INVALID_ARGUMENT", "UNKNOWN_COMMAND", "EXECUTION_ERROR", "CLIENT_ERROR", "PROFILE_UNAVAILABLE", "CANCELLED"])
const AUDIT_WAIT_MS = 2_000
/** codex · claude CLI 실행 제한 */
const PROCESS_TIMEOUT_MS = 60_000
/** 임시 marketplace 이름 (사용자 codex 설정과 무관한 임시 CODEX_HOME 안) */
export const CODEX_MARKETPLACE = "mext-test"

class UsageError extends Error {}

interface Flags {
  target?: string
  url?: string
  as?: string
  profiles?: string
  baseline?: string
  /** events 단계 주체 A · B (--events-as <a>,<b>) */
  eventsAs?: readonly [string, string]
  json: boolean
  codex: boolean
  claude: boolean
  install: boolean
}

export async function testCommand(argv: readonly string[], io: CliIo): Promise<number> {
  let flags: Flags
  try {
    flags = parseFlags(argv)
  } catch (error) {
    if (error instanceof HelpRequested) {
      io.stdout.write(testHelp())
      return EXIT.ok
    }
    io.stderr.write(`error: ${(error as Error).message}\nRun "${TEST_PROG} --help" for usage.\n`)
    return EXIT.usage
  }
  try {
    // 기준 파일 오류 = 시험 전에 사용법 오류
    const baseline = flags.baseline !== undefined ? readBaseline(io.cwd, flags.baseline) : undefined
    const tested = await runTest(flags, io)
    const report = baseline !== undefined ? withBaseline(tested, baseline, flags.baseline!) : tested
    io.stdout.write(flags.json ? formatJson(report) : formatReport(report))
    return report.ok ? EXIT.ok : EXIT.error
  } catch (error) {
    if (error instanceof UsageError || error instanceof TargetUsageError || error instanceof InspectUsageError || error instanceof ProfileFileError) {
      io.stderr.write(`error: ${error.message}\n`)
      return EXIT.usage
    }
    throw error
  }
}

class HelpRequested extends Error {}

function parseFlags(argv: readonly string[]): Flags {
  const flags: Flags = { json: false, codex: true, claude: true, install: true }
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!
    if (tok === "--help" || tok === "-h") throw new HelpRequested()
    if (tok === "--json") flags.json = true
    else if (tok === "--no-codex") flags.codex = false
    else if (tok === "--no-claude") flags.claude = false
    else if (tok === "--no-install") flags.install = false
    else if (/^--events-as(=|$)/.test(tok)) {
      const value = tok.includes("=") ? tok.slice(tok.indexOf("=") + 1) : argv[++i]
      if (value === undefined || value === "" || (!tok.includes("=") && value.startsWith("--"))) throw new UsageError("--events-as requires a value")
      if (flags.eventsAs !== undefined) throw new UsageError("--events-as given twice")
      const names = value.split(",").map((s) => s.trim())
      if (names.length !== 2 || names.some((n) => n === "") || names[0] === names[1]) throw new UsageError("--events-as takes two different profiles (<a>,<b>)")
      flags.eventsAs = [names[0]!, names[1]!]
    } else if (/^--(target|url|as|profiles|baseline)(=|$)/.test(tok)) {
      const eq = tok.indexOf("=")
      const name = tok.slice(2, eq < 0 ? undefined : eq) as "target" | "url" | "as" | "profiles" | "baseline"
      const value = eq < 0 ? argv[++i] : tok.slice(eq + 1)
      if (value === undefined || value === "" || (eq < 0 && value.startsWith("--"))) throw new UsageError(`--${name} requires a value`)
      if (flags[name] !== undefined) throw new UsageError(`--${name} given twice`)
      flags[name] = value
    } else throw new UsageError(`unexpected argument "${tok}"`)
  }
  if (flags.target === undefined) throw new UsageError(`--target is required (${[...TARGETS, TARGET_ALL].join(", ")})`)
  if (flags.as?.includes(",")) throw new UsageError("--as takes one profile")
  return flags
}

async function runTest(flags: Flags, io: CliIo): Promise<TestReport> {
  const config = await loadConfig(io.cwd)
  // all 도 받는다 (assertTarget 의 좁힘은 사본에만)
  const requested: string = flags.target!
  assertTarget(requested, config.plugin, { all: true })
  const names: readonly TargetName[] = flags.target === TARGET_ALL ? ALL_TARGETS : [flags.target as TargetName]
  const catalog = featureCatalog(config.features ?? [])
  // registry (specs/extensions.md §6.2): 서버에 접속하지 않는다 (--url · MEXT_URL · mext dev 를 보지 않는다)
  if (flags.target === "registry") {
    const steps = await registrySteps(io, config, catalog)
    return { target: "registry", ok: steps.every((s) => s.status !== "fail"), steps }
  }
  // plugin 전용 프로젝트 (specs/extensions.md §5.3): --url · MEXT_URL 이 없으면 점검할 서버가 없다 (mext dev 잠금을 찾지 않는다)
  const pluginOnly = isPluginOnlyProject(io.cwd, config)
  if (pluginOnly && flags.url === undefined && (io.env.MEXT_URL ?? "") === "") {
    const steps: TestStep[] = []
    for (const name of names) {
      const own = name === "openai" ? await openAiSteps(flags, io, config, catalog, undefined) : await claudeSteps(flags, io, config, catalog, undefined)
      steps.push(...(names.length > 1 ? own.map((step) => ({ ...step, target: name })) : own))
    }
    return { target: flags.target!, ok: steps.every((s) => s.status !== "fail"), steps }
  }
  const profiles = loadProfiles(io.cwd, { ...(flags.profiles !== undefined ? { file: flags.profiles } : {}), env: io.env })
  const target = resolveTarget({ ...(flags.url !== undefined ? { url: flags.url } : {}), env: io.env, cwd: io.cwd })
  const audit = resolveAudit(target, io.cwd)
  const inspector = createInspector({ url: target.url, profiles, env: io.env, ...(audit.available ? { audit: audit.source } : {}) })
  try {
    const profile = inspector.profile(flags.as).name
    // 없는 프로필 = 사용법 오류 (시험 전)
    for (const name of flags.eventsAs ?? []) inspector.profile(name)
    const explicit = flags.url !== undefined ? "--url" : (io.env.MEXT_URL ?? "") !== "" ? "MEXT_URL" : undefined
    const server: ServerTarget = { inspector, profile, url: target.url, profiles, ...(explicit ? { explicit } : {}) }
    const steps: TestStep[] = []
    for (const name of names) {
      const own = name === "openai" ? await openAiSteps(flags, io, config, catalog, server) : await claudeSteps(flags, io, config, catalog, server)
      steps.push(...(names.length > 1 ? own.map((step) => ({ ...step, target: name })) : own))
    }
    return { target: flags.target!, url: target.url, profile, ok: steps.every((s) => s.status !== "fail"), steps }
  } finally {
    inspector.close()
  }
}

/** 시험 대상 서버. 없음 = plugin 전용 프로젝트 (서버 점검 · 모의 호스트 skip) */
interface ServerTarget {
  inspector: Inspector
  profile: string
  url: string
  profiles: ProfileSet
  /** 대상을 직접 지정함 (이 프로젝트의 mext dev 가 아님) */
  explicit?: "--url" | "MEXT_URL"
}

/** plugin 전용 프로젝트의 서버 단계 skip 이유 (specs/extensions.md §5.3) */
const PLUGIN_ONLY_SKIP = "plugin-only project (no commands/): no MCP server to check"

/** openai 단계 (specs/extensions.md §6) */
async function openAiSteps(flags: Flags, io: CliIo, config: MextConfig, catalog: ReadonlyMap<string, Feature>, target: ServerTarget | undefined): Promise<TestStep[]> {
  const { step: artifacts, bundle } = await artifactStep(io.cwd, config, catalog, target?.url, openAiTarget, "mcp.json")
  const { step: server, tools, resources, serverIcons, capabilities } = target
    ? await serverStep(target.inspector, target.profile, catalog)
    : { step: skipped("server", PLUGIN_ONLY_SKIP), tools: undefined, resources: new Map<string, ViewResource>(), serverIcons: undefined, capabilities: undefined }
  const { step: mock, settingsRead } = !target
    ? { step: skipped("mock-host", PLUGIN_ONLY_SKIP), settingsRead: undefined }
    : tools
      ? await mockHostStep(target.inspector, target.profile, catalog, tools, resources, capabilities)
      : { step: skipped("mock-host", "server checks could not list tools") }
  const codex = !flags.codex ? skipped("codex", "--no-codex") : bundle === undefined ? skipped("codex", "artifacts failed") : await codexStep(bundle, io.env)
  const events = await openAiEventsStep(flags, io, config, target)
  return [artifacts, server, mock, codex, events, manualStep(config, tools ?? [], resources, serverIcons, settingsRead)]
}

/** events 단계 (specs/extensions.md §6 단계 5): 이 프로젝트의 서버를 프로세스 안에서 + 가상 callback 호스트 */
async function openAiEventsStep(flags: Flags, io: CliIo, config: MextConfig, target: ServerTarget | undefined): Promise<TestStep> {
  if (!target) return skipped("events", PLUGIN_ONLY_SKIP)
  if (config.events?.mcp === undefined) return eventsSkipped("no events.mcp in mext.config.ts")
  if (target.explicit !== undefined) {
    return eventsSkipped(`${target.explicit}: runs only against this project's server in process (a remote server's callbacks need https and a public address: check on the real host)`)
  }
  return eventsStep({ cwd: io.cwd, config, profiles: target.profiles, env: io.env, primary: target.profile, ...(flags.eventsAs ? { subjects: flags.eventsAs } : {}) })
}

/** registry 단계 (specs/extensions.md §6.2). 산출물 + 수동 체크리스트. 서버 점검 없음 */
async function registrySteps(io: CliIo, config: MextConfig, catalog: ReadonlyMap<string, Feature>): Promise<TestStep[]> {
  const { step: artifacts, bundle } = await artifactStep(io.cwd, config, catalog, undefined, registryTarget, REGISTRY_FILE)
  const remote = config.plugin?.mcp?.url
  const manual: TestStep = {
    name: "manual",
    status: "manual",
    items:
      bundle === undefined
        ? []
        : [
            "Registry: publish with mcp-publisher (mcp-publisher login <github for io.github.* · dns · http for a domain>, then mcp-publisher publish in the folder with server.json); the Registry checks namespace ownership then",
            ...(remote !== undefined ? [`Registry: the remote url must be a public address the Registry's users can reach (${remote})`] : []),
            "Registry: packages (npm · PyPI · OCI) and repository.id are not generated; add by hand if you ship a local package",
          ].map((message) => ({ status: "todo" as const, message })),
  }
  return [artifacts, manual]
}

/** claude 단계 (specs/extensions.md §6.1). 모의 호스트 없음 (Claude 벤더 도구 확장 없음) */
async function claudeSteps(flags: Flags, io: CliIo, config: MextConfig, catalog: ReadonlyMap<string, Feature>, target: ServerTarget | undefined): Promise<TestStep[]> {
  const { step: artifacts, bundle } = await artifactStep(io.cwd, config, catalog, target?.url, claudeTarget, ".mcp.json")
  const { step: server, tools } = target ? await claudeServerStep(target.inspector, target.profile) : { step: skipped("server", PLUGIN_ONLY_SKIP), tools: undefined }
  const claude = !flags.claude ? skipped("claude", "--no-claude") : bundle === undefined ? skipped("claude", "artifacts failed") : await claudeValidateStep(bundle, io.env)
  const install = !flags.install ? skipped("install", "--no-install") : bundle === undefined ? skipped("install", "artifacts failed") : await ciInstallStep(bundle, io.env, flags.claude)
  const manual: TestStep = {
    name: "manual",
    status: "manual",
    items: bundle === undefined ? [] : claudeManualItems(bundle, config.plugin?.mcp?.url, tools ?? []).map((message) => ({ status: "todo" as const, message })),
  }
  return [artifacts, server, claude, install, manual]
}

/* 1. 산출물 */

async function artifactStep(
  cwd: string,
  config: MextConfig,
  catalog: ReadonlyMap<string, Feature>,
  url: string | undefined,
  generate: (input: TargetInput) => TargetBundle,
  mcpFile: string,
): Promise<{ step: TestStep; bundle?: TargetBundle }> {
  const items: TestItem[] = []
  let registry: Registry | undefined
  try {
    // plugin 전용 프로젝트 = Registry 없음 (명령어 참조 · entrypoint 판정 없음, specs/extensions.md §5.3)
    if (!isPluginOnlyProject(cwd, config)) registry = await loadRegistry(resolveCommandsDir(cwd, config), { features: config.features })
  } catch (error) {
    if (!(error instanceof MextBuildError)) throw error
    for (const issue of error.issues) items.push({ status: "fail", message: `${issue.code}: ${issue.id ? `${issue.id}: ` : ""}${issue.message}` })
    return { step: { name: "artifacts", status: "fail", items } }
  }
  const bundle = generate({ cwd, plugin: pluginWithVersion(config, projectVersion(cwd)), serverName: config.mcp?.name, catalog, ...(registry ? { registry } : {}), serverIcons: config.mcp?.icons, skills: config.skills })
  for (const issue of bundle.issues) items.push({ status: "fail", message: `${issue.code}: ${issue.message}` })
  // 통로 키 = 사용자가 고른 출력이라 info (specs/extensions.md §3.5)
  for (const warning of bundle.warnings) items.push({ status: warning.code === "PLUGIN_PASSTHROUGH" ? "info" : "warn", message: `${warning.code}: ${warning.message}` })
  if (bundle.issues.length > 0) return { step: { name: "artifacts", status: "fail", items } }
  const files = [...bundle.files.keys()]
  items.unshift({ status: "pass", message: `${bundle.name}${bundle.version !== undefined ? `@${bundle.version}` : ""}: ${files.length} file${files.length === 1 ? "" : "s"} (${files.join(" · ")})` })
  // mcp.json 의 서버 = 시험 대상과 다를 수 있다 (배포 주소 · 터널). 표시만
  if (config.plugin?.mcp && url !== undefined && config.plugin.mcp.url !== url) items.push({ status: "info", message: `${mcpFile} url ${config.plugin.mcp.url} (testing ${url})` })
  return { step: { name: "artifacts", status: statusOf(items), items }, bundle }
}

/* 2. 서버 점검 */

async function serverStep(
  inspector: Inspector,
  profile: string,
  catalog: ReadonlyMap<string, Feature>,
): Promise<{ step: TestStep; tools?: RemoteTool[]; resources: Map<string, ViewResource>; serverIcons?: Icon[]; capabilities?: Record<string, unknown> }> {
  const resources = new Map<string, ViewResource>()
  let tools: RemoteTool[]
  try {
    tools = await inspector.apps(profile).tools()
  } catch (error) {
    return { step: { name: "server", status: "fail", items: [{ status: "fail", message: `tools/list failed: ${error instanceof Error ? error.message : String(error)}` }] }, resources }
  }
  const items: TestItem[] = []
  // server capabilities (scope server 기능: settings). discover 실패 = 판정 없음 (아이콘 단계가 따로 보고한다)
  const capabilities = await inspector
    .apps(profile)
    .capabilities()
    .catch(() => undefined)
  let entrypointTools = 0
  for (const tool of tools) {
    // entrypoint 표시 (specs/extensions.md §3.3): 실서버 도구 title · annotations.title · icons
    if (entrypointsOfTool(tool).length > 0) {
      entrypointTools++
      for (const f of entrypointLabelFindings(labelToolOf(tool))) items.push({ status: LEVEL_STATUS[f.level], tool: tool.name, message: `com.openai/entrypoints: ${f.message}` })
    }
    const ui = isRecord(tool._meta?.ui) ? tool._meta.ui : undefined
    let resource: ViewResource | undefined
    if (ui?.resourceUri !== undefined) {
      resource = await readViewResource(inspector.apps(profile), ui.resourceUri)
      resources.set(tool.name, resource)
      for (const e of resource.errors) items.push({ status: "fail", tool: tool.name, message: e })
    }
    for (const feature of catalog.values()) {
      const warnings =
        feature.checks?.(tool, { client: { extensions: UI_EXTENSIONS }, ...(resource?.item ? { resource: resource.item } : {}), ...(capabilities ? { server: capabilities } : {}) }) ?? []
      for (const w of warnings) items.push({ status: "warn", tool: tool.name, message: `${feature.id}: ${w}` })
    }
    const outputs = featureKeys(tool, resource)
    if (outputs.length > 0 && !items.some((i) => i.tool === tool.name && i.status !== "info")) items.push({ status: "pass", tool: tool.name, message: `checked ${outputs.join(" · ")}` })
  }
  // settings (specs/extensions.md §6): 광고한 도구가 목록에 없음 = fail
  const settings = settingsServerFindings(capabilities, tools)
  for (const message of settings.fail) items.push({ status: "fail", message: `com.openai/settings: ${message}` })
  // 서버 아이콘 = serverInfo.icons (server/discover). entrypoint 가 있을 때만
  let serverIcons: Icon[] | undefined
  if (entrypointTools > 0) {
    try {
      const icons = (await inspector.apps(profile).serverInfo())?.icons
      serverIcons = Array.isArray(icons) ? (icons as Icon[]) : undefined
      for (const f of serverIconFindings(serverIcons)) items.push({ status: LEVEL_STATUS[f.level], message: `com.openai/entrypoints: ${f.message.replace("mcp.icons", "serverInfo.icons")}` })
    } catch (error) {
      items.push({ status: "warn", message: `server/discover failed: ${error instanceof Error ? error.message : String(error)}` })
    }
  }
  items.unshift({ status: "info", message: `${tools.length} tool${tools.length === 1 ? "" : "s"} listed with MCP Apps declared` })
  return { step: { name: "server", status: statusOf(items), items }, tools, resources, ...(serverIcons ? { serverIcons } : {}), ...(capabilities ? { capabilities } : {}) }
}

/** claude 서버 점검 (specs/extensions.md §6.1 단계 2): UI 자원 read 오류 = fail · 디렉터리 도구 요건 = warn · 위반 없는 도구 = pass */
async function claudeServerStep(inspector: Inspector, profile: string): Promise<{ step: TestStep; tools?: RemoteTool[] }> {
  let tools: RemoteTool[]
  try {
    tools = await inspector.apps(profile).tools()
  } catch (error) {
    return { step: { name: "server", status: "fail", items: [{ status: "fail", message: `tools/list failed: ${error instanceof Error ? error.message : String(error)}` }] } }
  }
  const items: TestItem[] = [{ status: "info", message: `${tools.length} tool${tools.length === 1 ? "" : "s"} listed with MCP Apps declared` }]
  for (const tool of tools) {
    const own: TestItem[] = []
    const ui = isRecord(tool._meta?.ui) ? tool._meta.ui : undefined
    if (ui?.resourceUri !== undefined) for (const e of (await readViewResource(inspector.apps(profile), ui.resourceUri)).errors) own.push({ status: "fail", tool: tool.name, message: e })
    for (const f of claudeToolFindings(tool)) own.push({ status: "warn", tool: tool.name, message: `claude: ${f}` })
    items.push(...(own.length > 0 ? own : [{ status: "pass" as const, tool: tool.name, message: "claude: title · annotations" }]))
  }
  return { step: { name: "server", status: statusOf(items), items }, tools }
}

const LEVEL_STATUS: Readonly<Record<LabelFinding["level"], ItemStatus>> = { error: "fail", warning: "warn", info: "info" }

/** tools/list 항목의 entrypoint 종류 (_meta["openai/ui"].entrypoints) */
function entrypointsOfTool(tool: RemoteTool): string[] {
  const ui = tool._meta?.["openai/ui"]
  return declaredEntrypoints(isRecord(ui) ? ui.entrypoints : undefined)
}

/** ChatGPT 제목 순서: title → annotations.title → name */
function labelToolOf(tool: RemoteTool): LabelTool {
  const title = typeof tool.title === "string" ? tool.title : typeof tool.annotations?.title === "string" ? tool.annotations.title : undefined
  return { name: tool.name, title, icons: Array.isArray(tool.icons) ? tool.icons : undefined }
}

/** 표시용: 도구 · UI 자원 _meta 의 mext · MCP Apps 밖 키 (기능 출력. 예 tool _meta["openai/ui"] · resource _meta["openai/ui"]) */
function featureKeys(tool: RemoteTool, resource: ViewResource | undefined): string[] {
  const own = (meta: unknown, where: string): string[] =>
    isRecord(meta) ? Object.keys(meta).filter((k) => k !== "ui" && !k.startsWith("dev.mext/")).map((k) => `${where} _meta["${k}"]`) : []
  return [...own(tool._meta, "tool"), ...own(resource?.item?._meta, "resource")]
}

/* 3. 모의 호스트 */

async function mockHostStep(
  inspector: Inspector,
  profile: string,
  catalog: ReadonlyMap<string, Feature>,
  tools: readonly RemoteTool[],
  resources: ReadonlyMap<string, ViewResource>,
  capabilities: Record<string, unknown> | undefined,
): Promise<{ step: TestStep; settingsRead?: Record<string, unknown> }> {
  const items: TestItem[] = []
  let settingsRead: Record<string, unknown> | undefined
  for (const tool of tools) {
    for (const feature of catalog.values()) {
      for (const action of feature.mockHost?.(tool, capabilities ? { server: capabilities } : {}) ?? []) {
        if (action.kind === "settings") {
          const trip = await settingsRoundTrip(inspector, profile, tools, action)
          items.push(...trip.items)
          settingsRead ??= trip.read
        } else items.push(await runAction(inspector, profile, tool, action, resources.get(tool.name)))
      }
    }
  }
  if (items.length === 0) return { step: skipped("mock-host", "no tool has a feature with host actions") }
  return { step: { name: "mock-host", status: statusOf(items), items }, ...(settingsRead ? { settingsRead } : {}) }
}

async function runAction(
  inspector: Inspector,
  profile: string,
  tool: RemoteTool,
  action: Exclude<MockHostAction, { kind: "settings" }>,
  resource: ViewResource | undefined,
): Promise<TestItem> {
  if (action.kind === "hostContext") return { status: "info", tool: tool.name, message: `${action.label}: hostContext ${JSON.stringify(action.context)}` }
  const record = await inspector.call(tool.name, action.arguments, { profile, exact: true })
  const audit = inspector.auditConnected ? await auditOutcome(inspector, record) : undefined
  const view = resource?.content ? `, view ${String(resource.content.mimeType)}` : ""
  const base = { tool: tool.name, traceId: record.traceId, ...(audit !== undefined ? { audit } : {}) }
  const auditText = audit !== undefined ? `, audit ${audit}` : ""
  if (record.ok) return { status: "pass", ...base, message: `${action.label}: ok${view}${auditText}` }
  return errorItem(record, action.label, base, auditText)
}

/** 실패한 호출 항목: 거부 = info · 호스트 모양 · 실행 실패 = fail · 그 외 = warn */
function errorItem(record: CallRecord, label: string, base: Pick<TestItem, "tool" | "traceId" | "audit">, suffix = ""): TestItem {
  const code = record.error?.code ?? "ERROR"
  const reason = typeof record.error?.reason === "string" ? ` (${record.error.reason})` : ""
  const status: ItemStatus = REJECTIONS.has(code) ? "info" : FAILURES.has(code) ? "fail" : "warn"
  const note = status === "info" ? " (rejected by the server)" : ""
  return { status, ...base, code, message: `${label}: ${code}${reason}${note}: ${record.error?.message ?? ""}${suffix}` }
}

/**
 * settings 왕복 (specs/extensions.md §6): read {} → 모양 검사 → 첫 property 를 다른 유효 값으로 update → read 로 반영 확인 → 원래 값으로 복원.
 * read = 첫 read 의 structuredContent (수동 체크리스트)
 */
async function settingsRoundTrip(
  inspector: Inspector,
  profile: string,
  tools: readonly RemoteTool[],
  action: Extract<MockHostAction, { kind: "settings" }>,
): Promise<{ items: TestItem[]; read?: Record<string, unknown> }> {
  const call = (tool: string, args: Record<string, unknown>) => inspector.call(tool, args, { profile, exact: true })
  const prefix = "com.openai/settings"
  const first = await call(action.readTool, {})
  if (!first.ok) return { items: [errorItem(first, `${prefix}: read {}`, { tool: action.readTool, traceId: first.traceId })] }
  const problems = settingsReadProblems(first.value, tools)
  if (problems.length > 0) return { items: problems.map((p) => ({ status: "fail" as const, tool: action.readTool, message: `${prefix}: ${p}` })) }
  const read = first.value as { schema: { properties: Record<string, unknown> }; values: Record<string, unknown>; layout?: unknown[] }
  const entries = Object.entries(read.schema.properties)
  const items: TestItem[] = [
    {
      status: "pass",
      tool: action.readTool,
      traceId: first.traceId,
      message: `${prefix}: read {}: ${entries.length} setting${entries.length === 1 ? "" : "s"}, ${read.layout?.length ?? 0} group${read.layout?.length === 1 ? "" : "s"}`,
    },
  ]
  const [key, property] = entries[0]!
  const before = read.values[key]
  const after = otherSettingValue(property, before)
  const label = `${prefix}: update { set: { ${key}: ${JSON.stringify(after)} } }`
  const updated = await call(action.updateTool, { set: { [key]: after } })
  if (!updated.ok) return { items: [...items, errorItem(updated, label, { tool: action.updateTool, traceId: updated.traceId })], read }
  const returned = (updated.value as { values?: Record<string, unknown> } | null)?.values?.[key]
  if (returned !== after) {
    items.push({ status: "fail", tool: action.updateTool, traceId: updated.traceId, message: `${label}: response values.${key} = ${JSON.stringify(returned)}` })
    return { items, read }
  }
  const again = await call(action.readTool, {})
  const persisted = again.ok ? (again.value as { values?: Record<string, unknown> } | null)?.values?.[key] : undefined
  if (persisted !== after) {
    items.push({ status: "fail", tool: action.readTool, traceId: again.traceId, message: `${label}: read again shows ${key} = ${JSON.stringify(persisted)} (not saved)` })
    return { items, read }
  }
  let restored = true
  if (after !== before) {
    const restore = await call(action.updateTool, { set: { [key]: before } })
    restored = restore.ok && (restore.value as { values?: Record<string, unknown> } | null)?.values?.[key] === before
  }
  items.push({ status: "pass", tool: action.updateTool, traceId: updated.traceId, message: `${label}: saved and read back${after === before ? " (same value)" : ", restored"}` })
  if (!restored) items.push({ status: "warn", tool: action.updateTool, message: `${prefix}: settings left changed: ${key}` })
  return { items, read }
}

/** 이 호출의 감사 outcome (trace ID). 오지 않음 = "none" */
async function auditOutcome(inspector: Inspector, record: CallRecord): Promise<string> {
  const deadline = Date.now() + AUDIT_WAIT_MS
  let event: AuditEvent | undefined
  while ((event = inspector.auditEvents().find((e) => e.traceId === record.traceId)) === undefined && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return event ? event.outcome : "none"
}

/* 4. codex */

async function codexStep(bundle: TargetBundle, env: Record<string, string | undefined>): Promise<TestStep> {
  const codex = findExecutable("codex", env.PATH ?? "")
  if (codex === undefined) return skipped("codex", "codex not found on PATH")
  const root = mkdtempSync(join(tmpdir(), "mext-test-codex-"))
  const items: TestItem[] = []
  try {
    const market = join(root, "market")
    for (const [file, content] of bundle.files) {
      const path = join(market, "plugins", bundle.name, file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content)
    }
    const marketplace = { name: CODEX_MARKETPLACE, plugins: [{ name: bundle.name, source: { source: "local", path: `./plugins/${bundle.name}` } }] }
    mkdirSync(join(market, ".agents/plugins"), { recursive: true })
    writeFileSync(join(market, ".agents/plugins/marketplace.json"), `${JSON.stringify(marketplace, null, 2)}\n`)
    // 사용자 codex 설정을 바꾸지 않는다: 임시 CODEX_HOME
    const home = join(root, "home")
    mkdirSync(home)
    const run = (args: string[]) => runProcess(codex, args, { ...env, CODEX_HOME: home })
    const id = `${bundle.name}@${CODEX_MARKETPLACE}`
    for (const [label, args] of [
      ["marketplace add", ["plugin", "marketplace", "add", market]],
      ["plugin add", ["plugin", "add", id]],
    ] as const) {
      const r = await run([...args])
      if (r.code !== 0) {
        items.push({ status: "fail", message: `codex ${label} exited ${r.code}: ${lastLine(r.stderr || r.stdout)}` })
        return { name: "codex", status: "fail", items }
      }
      items.push({ status: "pass", message: `codex ${label}` })
    }
    const list = await run(["plugin", "list"])
    const row = list.stdout.split("\n").find((l) => l.trim().startsWith(`${id} `))
    if (list.code !== 0 || row === undefined) items.push({ status: "fail", message: `codex plugin list has no ${id}` })
    else if (!/\binstalled\b/.test(row)) items.push({ status: "fail", message: `codex plugin list: ${row.trim()}` })
    else if (bundle.version !== undefined && !row.includes(bundle.version)) items.push({ status: "fail", message: `codex plugin list shows another version: ${row.trim()}` })
    else items.push({ status: "pass", message: `codex plugin list: ${row.trim().split(/\s{2,}/).slice(0, 3).join(" ")}` })
    return { name: "codex", status: statusOf(items), items }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/* claude plugin validate (specs/extensions.md §6.1 단계 3) */

async function claudeValidateStep(bundle: TargetBundle, env: Record<string, string | undefined>): Promise<TestStep> {
  const claude = findExecutable("claude", env.PATH ?? "")
  if (claude === undefined) return skipped("claude", "claude not found on PATH")
  // 사용자 설정을 바꾸지 않는다: 임시 폴더의 묶음에 읽기 명령만
  const root = mkdtempSync(join(tmpdir(), "mext-test-claude-"))
  try {
    for (const [file, content] of bundle.files) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), content)
    }
    const items: TestItem[] = []
    for (const file of [CLAUDE_MANIFEST_FILE, ...(bundle.files.has(CLAUDE_MARKETPLACE_FILE) ? [CLAUDE_MARKETPLACE_FILE] : [])]) {
      const run = await runProcess(claude, ["plugin", "validate", "--json", join(root, file)], env)
      items.push(...claudeValidateItems(file, run, bundle))
    }
    return { name: "claude", status: statusOf(items), items }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/* CI 설치 (specs/extensions.md §6.1 단계 4, §5.4) */

/** gh-aw GhSkillsMinVersion (v1.4.6) */
const GH_SKILLS_MIN = [2, 90, 0] as const

async function ciInstallStep(bundle: TargetBundle, env: Record<string, string | undefined>, claudeEnabled: boolean): Promise<TestStep> {
  const root = mkdtempSync(join(tmpdir(), "mext-test-install-"))
  try {
    const dir = join(root, "bundle")
    for (const [file, content] of bundle.files) {
      mkdirSync(dirname(join(dir, file)), { recursive: true })
      writeFileSync(join(dir, file), content)
    }
    const items = [...(await claudeInstallItems(bundle, dir, root, env, claudeEnabled)), ...(await ghSkillItems(bundle, dir, root, env))]
    const status: StepStatus = items.every((i) => i.status === "info") ? "skip" : statusOf(items)
    return { name: "install", status, items }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/** 사용자 설정에 쓰지 않는 환경 (임시 HOME). extra = 도구별 설정 폴더 */
function isolatedEnv(env: Record<string, string | undefined>, home: string, extra: Record<string, string>): Record<string, string | undefined> {
  mkdirSync(home, { recursive: true })
  return { ...env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), ...extra }
}

/** claude-code-action 순서: marketplace add → plugin install (base-action/src/install-plugins.ts) */
async function claudeInstallItems(bundle: TargetBundle, dir: string, root: string, env: Record<string, string | undefined>, enabled: boolean): Promise<TestItem[]> {
  if (!enabled) return [{ status: "info", message: "claude plugin install: --no-claude" }]
  const claude = findExecutable("claude", env.PATH ?? "")
  if (claude === undefined) return [{ status: "info", message: "claude plugin install: claude not found on PATH" }]
  const marketplaceFile = bundle.files.get(CLAUDE_MARKETPLACE_FILE)
  if (marketplaceFile === undefined) {
    return [{ status: "info", message: "claude plugin install: no marketplace.json (com.anthropic/marketplace): claude-code-action installs plugins from a marketplace" }]
  }
  const market = (JSON.parse(Buffer.from(marketplaceFile).toString("utf8")) as { name?: unknown }).name
  const home = join(root, "claude-home")
  const run = (args: string[]) => runProcess(claude, args, isolatedEnv(env, home, { CLAUDE_CONFIG_DIR: join(home, ".claude") }))
  const id = `${bundle.name}@${String(market)}`
  const items: TestItem[] = []
  for (const [label, args] of [
    ["marketplace add", ["plugin", "marketplace", "add", dir]],
    ["install", ["plugin", "install", id]],
  ] as const) {
    const r = await run([...args])
    if (r.code !== 0) return [...items, { status: "fail", message: `claude plugin ${label} exited ${r.code}: ${lastLine(r.stderr || r.stdout)}` }]
    items.push({ status: "pass", message: `claude plugin ${label}${label === "install" ? ` ${id}` : ""}` })
  }
  const list = await run(["plugin", "list", "--json"])
  let entry: { id?: unknown; version?: unknown; installPath?: unknown } | undefined
  try {
    const parsed = JSON.parse(list.stdout) as unknown
    entry = Array.isArray(parsed) ? (parsed as { id?: unknown }[]).find((p) => p?.id === id) : undefined
  } catch {
    entry = undefined
  }
  if (list.code !== 0 || entry === undefined) return [...items, { status: "fail", message: `claude plugin list --json has no ${id}` }]
  if (bundle.version !== undefined && entry.version !== bundle.version) {
    return [...items, { status: "fail", message: `claude plugin list shows version ${String(entry.version)}, bundle has ${bundle.version}` }]
  }
  const installed = typeof entry.installPath === "string" ? skillNames(join(entry.installPath, "skills")) : []
  const missing = bundle.skills.filter((name) => !installed.includes(name))
  if (missing.length > 0) return [...items, { status: "fail", message: `claude plugin install has no skills: ${missing.join(", ")}` }]
  return [...items, { status: "pass", message: `claude plugin list: ${id} ${String(entry.version)} (${installed.length} skill${installed.length === 1 ? "" : "s"})` }]
}

/** gh-aw 로컬 Skill 설치와 같은 명령 (actions/setup/js/install_frontmatter_skills.cjs) */
async function ghSkillItems(bundle: TargetBundle, dir: string, root: string, env: Record<string, string | undefined>): Promise<TestItem[]> {
  const gh = findExecutable("gh", env.PATH ?? "")
  if (gh === undefined) return [{ status: "info", message: "gh skill install: gh not found on PATH" }]
  const home = join(root, "gh-home")
  const ghEnv = isolatedEnv(env, home, { GH_CONFIG_DIR: join(home, ".config", "gh"), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" })
  const version = /gh version (\d+)\.(\d+)\.(\d+)/.exec((await runProcess(gh, ["--version"], ghEnv)).stdout)
  const parts = version ? [Number(version[1]), Number(version[2]), Number(version[3])] : undefined
  const min = GH_SKILLS_MIN.join(".")
  if (parts === undefined) return [{ status: "info", message: `gh skill install: gh version unknown (gh-aw needs ${min})` }]
  if (compareVersion(parts, GH_SKILLS_MIN) < 0) return [{ status: "info", message: `gh skill install: gh ${parts.join(".")} is older than ${min} (gh-aw skills)` }]
  if (bundle.skills.length === 0) return [{ status: "info", message: "gh skill install: no skills in the bundle" }]
  const items: TestItem[] = []
  // gh-aw 와 같이 설치 폴더 하나 (엔진 skills 폴더 자리). 설치 = <dest>/<이름>/SKILL.md (gh 2.106.1 실측)
  const dest = join(root, "gh-skills")
  for (const name of bundle.skills) {
    const r = await runProcess(gh, ["skill", "install", join(dir, "skills", name), name, "--from-local", "--dir", dest, "--force"], ghEnv)
    if (r.code !== 0) items.push({ status: "fail", message: `gh skill install ${name} exited ${r.code}: ${lastLine(r.stderr || r.stdout)}` })
    else if (!existsSync(join(dest, name, "SKILL.md"))) items.push({ status: "fail", message: `gh skill install ${name}: no ${name}/SKILL.md under --dir` })
    else items.push({ status: "pass", message: `gh skill install ${name} --from-local (gh ${parts.join(".")})` })
  }
  return items
}

function compareVersion(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! - b[i]!
  return 0
}

function skillNames(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, "SKILL.md")))
      .map((e) => e.name)
      .sort()
  } catch {
    return []
  }
}

function findExecutable(name: string, path: string): string | undefined {
  for (const dir of path.split(delimiter)) {
    if (dir === "") continue
    const candidate = join(dir, name)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // 다음 폴더
    }
  }
  return undefined
}

function runProcess(command: string, args: readonly string[], env: Record<string, string | undefined>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")))
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")))
    const timer = setTimeout(() => child.kill("SIGKILL"), PROCESS_TIMEOUT_MS)
    child.on("error", (error) => {
      clearTimeout(timer)
      resolve({ code: -1, stdout, stderr: error.message })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, stdout, stderr })
    })
  })
}

function lastLine(text: string): string {
  return text.trim().split("\n").filter((l) => !l.startsWith("WARNING:")).at(-1) ?? ""
}

/* 5. 수동 체크리스트 */

function manualStep(
  config: MextConfig,
  tools: readonly RemoteTool[],
  resources: ReadonlyMap<string, ViewResource>,
  serverIcons: readonly Icon[] | undefined,
  settingsRead: Record<string, unknown> | undefined,
): TestStep {
  const items: TestItem[] = []
  const todo = (message: string): void => void items.push({ status: "todo", message })
  const openai = config.plugin?.extensions?.["com.openai"] ?? {}
  const apps = openai.apps as Record<string, { id?: string }> | undefined
  // 서버 연결 없는 묶음 (Skill 만) = 업로드 · Skill 응답만 확인
  if (apps === undefined && config.plugin?.mcp === undefined) {
    todo("ChatGPT: upload the plugin (Plugins > Upload plugin); the skills answer in a chat")
    todo(
      "ChatGPT public directory: https://platform.openai.com/plugins > Upload new or existing plugin (mext build --target openai --bundle portal --archive; requires individual or business verification). OpenAI is not accepting skills-only submissions (observed 2026-12-02)",
    )
  }
  else todo("ChatGPT: install the plugin and connect the app (apps id · MCP server reachable over https)")
  for (const [alias, app] of Object.entries(apps ?? {})) if (app.id?.startsWith("plugin_")) todo(`apps.${alias}.id starts with "plugin_": check which id form ChatGPT accepts`)
  const iface = openai.interface as Record<string, unknown> | undefined
  if (iface) todo("Directory submission limits: displayName · shortDescription lengths (upload and directory limits differ)")
  if (typeof openai.onboardingSkill === "string") todo(`Onboarding: Setup runs skills/${openai.onboardingSkill} after install`)
  for (const tool of tools) {
    // entrypoint 표시 = 실서버 값 그대로 (ChatGPT 가 쓰는 순서: 도구 icons → serverInfo.icons → 기본)
    const types = entrypointsOfTool(tool)
    if (types.length > 0) {
      const label = labelToolOf(tool)
      const places = types.map((t) => ENTRYPOINT_PLACES[t] ?? t).join(" · ")
      const icons = label.icons && label.icons.length > 0 ? label.icons.map(iconLabel).join(" · ") : serverIcons && serverIcons.length > 0 ? `server icon ${serverIcons.map(iconLabel).join(" · ")}` : "a generic icon"
      todo(`${tool.name}: the ${places} show${types.length === 1 ? "s" : ""} "${label.title ?? tool.name}" with ${icons}`)
    }
    const list = (tool._meta?.["openai/ui"] as { entrypoints?: unknown } | undefined)?.entrypoints
    for (const entry of Array.isArray(list) ? list : []) {
      const type = (entry as { type?: unknown } | null)?.type
      if (type === "global") todo(`${tool.name}: appears in the sidebar (global entrypoint) and opens fullscreen`)
      else if (type === "thread") todo(`${tool.name}: can be added as a thread tab (thread entrypoint)`)
      else if (type === "file") {
        const exts = (entry as { extensions?: unknown }).extensions
        todo(`${tool.name}: ChatGPT Desktop only (not Web · iOS · Android): opening a ${Array.isArray(exts) ? exts.join(" · ") : "matching"} file uses this view`)
      }
    }
  }
  for (const [tool, resource] of resources) {
    const modes = isRecord(resource.item?._meta) ? resource.item._meta["openai/ui"] : undefined
    if (modes !== undefined) todo(`${tool}: the view opens with the declared display mode ${JSON.stringify(modes)} (entrypoints always open fullscreen)`)
  }
  if (settingsRead) settingsManual(settingsRead, tools, todo)
  return { name: "manual", status: "manual", items }
}

/** settings 수동 항목 (specs/extensions.md §6): 상세 화면 · layout tool 버튼 */
function settingsManual(read: Record<string, unknown>, tools: readonly RemoteTool[], todo: (message: string) => void): void {
  const properties = isRecord(read.schema) && isRecord(read.schema.properties) ? Object.keys(read.schema.properties) : []
  const groups = Array.isArray(read.layout) ? read.layout.filter(isRecord) : []
  const placed = new Set(groups.flatMap((g) => (Array.isArray(g.items) ? g.items : [])).flatMap((i) => (isRecord(i) && typeof i.property === "string" ? [i.property] : [])))
  const titles = [...groups.map((g) => String(g.title)), ...(properties.some((p) => !placed.has(p)) ? ["Other settings"] : [])]
  todo(`ChatGPT: plugin details page shows ${properties.length} setting${properties.length === 1 ? "" : "s"} (${titles.join(" · ")}); changing one persists after reopening`)
  for (const group of groups) {
    for (const item of Array.isArray(group.items) ? group.items : []) {
      if (!isRecord(item) || item.kind !== "tool" || typeof item.tool !== "string") continue
      const tool = tools.find((t) => t.name === item.tool)
      const app = isRecord(tool?._meta?.ui) && tool._meta.ui.resourceUri !== undefined
      todo(`${item.tool}: the settings button ${app ? "opens the view in a modal" : "shows a spinner, then a tooltip with the result text"}`)
    }
  }
}

/** 수동 체크리스트의 entrypoint 위치 이름 */
const ENTRYPOINT_PLACES: Readonly<Record<string, string>> = { global: "sidebar", thread: "thread tab menu", file: "open-with menu" }

/* 기준 비교 (--baseline) */

/** 기준 파일 = mext test --json 출력. 읽기 실패 · JSON 아님 · 모양 아님 = 사용법 오류 */
function readBaseline(cwd: string, file: string): TestReport {
  let text: string
  try {
    text = readFileSync(resolve(cwd, file), "utf8")
  } catch {
    throw new UsageError(`--baseline ${file}: cannot read the file`)
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new UsageError(`--baseline ${file}: not JSON`)
  }
  const isItem = (i: unknown) => isRecord(i) && typeof i.status === "string" && typeof i.message === "string"
  const isStep = (s: unknown) => isRecord(s) && typeof s.name === "string" && typeof s.status === "string" && Array.isArray(s.items) && s.items.every(isItem)
  if (!isRecord(value) || typeof value.target !== "string" || !Array.isArray(value.steps) || !value.steps.every(isStep)) {
    throw new UsageError(`--baseline ${file}: not a "${TEST_PROG} --json" report (target · steps)`)
  }
  return value as unknown as TestReport
}

/** 차이 있음 = ok false */
function withBaseline(report: TestReport, baseline: TestReport, file: string): TestReport {
  const differences = compareReports(baseline, report)
  return { ...report, ok: report.ok && differences.length === 0, baseline: { file, ok: differences.length === 0, differences } }
}

/** 기준 ↔ 현재. 차이 = 나아진 것 포함 모두 (specs/extensions.md §6) */
export function compareReports(baseline: TestReport, current: TestReport): BaselineDifference[] {
  const differences: BaselineDifference[] = []
  for (const field of ["target", "profile"] as const) {
    if ((baseline[field] ?? null) !== (current[field] ?? null)) differences.push({ kind: "field", field, baseline: baseline[field] ?? null, current: current[field] ?? null })
  }
  // 단계 키 = <target>/<name> (--target all) 또는 <name>
  const key = (s: TestStep): string => (s.target !== undefined ? `${s.target}/${s.name}` : s.name)
  const names = [...new Set([...baseline.steps.map(key), ...current.steps.map(key)])]
  for (const name of names) {
    const before = baseline.steps.find((s) => key(s) === name)
    const after = current.steps.find((s) => key(s) === name)
    // 기준에 없는 단계가 지금 skip = 차이 아님 (mext 가 더한 단계를 쓰지 않는 프로젝트의 기준 파일 유지)
    if (before === undefined && after?.status === "skip") continue
    if ((before?.status ?? null) !== (after?.status ?? null)) differences.push({ kind: "status", step: name, baseline: before?.status ?? null, current: after?.status ?? null })
    const a = (before?.items ?? []).map((i) => baselineItem(i, baseline.url))
    const b = (after?.items ?? []).map((i) => baselineItem(i, current.url))
    for (const change of diffItems(a, b)) differences.push({ ...change, step: name })
  }
  return differences
}

function baselineItem(item: TestItem, url: string | undefined): BaselineItem {
  const message = url ? item.message.split(url).join("<url>") : item.message
  return {
    status: item.status,
    ...(item.tool !== undefined ? { tool: item.tool } : {}),
    message,
    ...(item.code !== undefined ? { code: item.code } : {}),
    ...(item.audit !== undefined ? { audit: item.audit } : {}),
  }
}

/** 순서 있는 비교: 최장 공통 부분열 밖 = removed (기준에만) · added (현재에만) */
function diffItems(a: readonly BaselineItem[], b: readonly BaselineItem[]): { kind: "removed" | "added"; item: BaselineItem }[] {
  const ka = a.map((i) => JSON.stringify(i))
  const kb = b.map((i) => JSON.stringify(i))
  const lcs = Array.from({ length: ka.length + 1 }, () => Array.from({ length: kb.length + 1 }, () => 0))
  for (let i = ka.length - 1; i >= 0; i--) {
    for (let j = kb.length - 1; j >= 0; j--) lcs[i]![j] = ka[i] === kb[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
  }
  const out: { kind: "removed" | "added"; item: BaselineItem }[] = []
  let i = 0
  let j = 0
  while (i < ka.length || j < kb.length) {
    if (i < ka.length && j < kb.length && ka[i] === kb[j]) {
      i++
      j++
    } else if (j < kb.length && (i === ka.length || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) out.push({ kind: "added", item: b[j++]! })
    else out.push({ kind: "removed", item: a[i++]! })
  }
  return out
}

/* 출력 */

function skipped(name: TestStep["name"], reason: string): TestStep {
  return { name, status: "skip", items: [{ status: "info", message: reason }] }
}

function statusOf(items: readonly TestItem[]): StepStatus {
  if (items.some((i) => i.status === "fail")) return "fail"
  if (items.some((i) => i.status === "warn")) return "warn"
  return "pass"
}

const STEP_TITLES: Readonly<Record<TargetName, Partial<Record<TestStep["name"], string>>>> = {
  openai: { artifacts: "1. artifacts", server: "2. server checks", "mock-host": "3. mock host", codex: "4. codex", events: "5. events", manual: "6. manual checklist" },
  claude: { artifacts: "1. artifacts", server: "2. server checks", claude: "3. claude plugin validate", install: "4. CI install", manual: "5. manual checklist" },
  registry: { artifacts: "1. artifacts", manual: "2. manual checklist" },
}

/** 단계 제목. all = "[<target>] " 접두 */
function stepTitle(step: TestStep, target: string): string {
  const own = (step.target ?? target) as TargetName
  return `${step.target !== undefined ? `[${step.target}] ` : ""}${STEP_TITLES[own]?.[step.name] ?? step.name}`
}

export function formatReport(report: TestReport): string {
  const lines = [`${TEST_PROG} --target ${report.target}: ${report.url ?? "-"} as ${report.profile ?? "-"}`]
  for (const step of report.steps) {
    lines.push("", `${stepTitle(step, report.target)}  ${step.status}`)
    lines.push(...table(step.items.map((i) => [i.status, i.tool !== undefined ? `${i.tool}: ${i.message}` : i.message])).map((l) => `  ${l}`))
  }
  if (report.baseline) {
    const { file, differences } = report.baseline
    lines.push("", `Baseline: ${file}`)
    if (differences.length === 0) lines.push("  no differences")
    const rows = differences.map((d): string[] =>
      d.kind === "field"
        ? ["", d.field, `${d.baseline ?? "none"} → ${d.current ?? "none"}`]
        : d.kind === "status"
          ? ["", d.step, `${d.baseline ?? "none"} → ${d.current ?? "none"}`]
          : [d.kind === "removed" ? "-" : "+", d.step, `${d.item.status}  ${d.item.tool !== undefined ? `${d.item.tool}: ` : ""}${d.item.message}`],
    )
    lines.push(...table(rows).map((l) => `  ${l}`))
  }
  const count = (status: ItemStatus) => report.steps.reduce((n, s) => n + (s.name === "manual" ? 0 : s.items.filter((i) => i.status === status).length), 0)
  const baseline = report.baseline ? `, ${report.baseline.differences.length} baseline difference${report.baseline.differences.length === 1 ? "" : "s"}` : ""
  lines.push("", `Result: ${count("fail")} fail, ${count("warn")} warn${baseline}${report.ok ? "" : " (exit 1)"}`)
  return `${lines.join("\n")}\n`
}

export function testHelp(): string {
  const lines = [
    "Test a client plugin bundle against a running server (no deploy, no publish).",
    "",
    "Usage:",
    `  ${TEST_PROG} --target openai [--url <MCP URL>] [--as <profile>] [--events-as <a>,<b>] [--json] [--no-codex] [--baseline <file>]`,
    `  ${TEST_PROG} --target claude | all [--url <MCP URL>] [--as <profile>] [--events-as <a>,<b>] [--json] [--no-codex] [--no-claude] [--no-install] [--baseline <file>]`,
    `  ${TEST_PROG} --target registry [--json] [--baseline <file>]`,
    "",
    "Steps (openai):",
    ...table([
      ["1. artifacts", "build the bundle in memory (plugin.json · mcp.json · skills/) and check it (nothing is written)"],
      ["2. server checks", "tools/list as an MCP Apps client, feature checks per tool (UI resource included)"],
      ["3. mock host", "host actions through the real server path (entrypoints with {} · file with FileInput · settings round trip), audit by trace ID"],
      ["4. codex", "codex plugin marketplace add · plugin add in a temporary CODEX_HOME (skip without codex)"],
      ["5. events", "events.mcp: this project's server in process + a virtual callback host: two profiles subscribe, the first runs a command example that emits the event, it is received (signed) and the other profile does not get it (skip without events.mcp, with --url · MEXT_URL or without two tokens)"],
      ["6. manual checklist", "what only ChatGPT shows (install, sidebar, Desktop file entrypoints, onboarding)"],
    ]).map((l) => `  ${l}`),
    "",
    "Steps (claude):",
    ...table([
      ["1. artifacts", "build the Claude bundle in memory (.claude-plugin/plugin.json · .mcp.json · skills/) and check it"],
      ["2. server checks", "tools/list: view resources, Claude directory rules per tool (title · readOnlyHint or destructiveHint · name length)"],
      ["3. claude plugin validate", "claude plugin validate --json on a temporary copy (skip without claude or with --no-claude; no settings change)"],
      ["4. CI install", "claude plugin marketplace add · install (claude-code-action order) and gh skill install --from-local (gh-aw, gh >= 2.90) in a temporary HOME (skip without them or with --no-install)"],
      ["5. manual checklist", "what only Claude shows (Claude Code --plugin-dir, Chat upload and Connectors tab, Cowork, CI pinning)"],
    ]).map((l) => `  ${l}`),
    "",
    "Steps (registry):",
    ...table([
      ["1. artifacts", "build server.json in memory and check it against the official MCP Registry schema rules (nothing is written, no server needed)"],
      ["2. manual checklist", "publishing is yours: mcp-publisher login · publish (mext does not run it)"],
    ]).map((l) => `  ${l}`),
    "",
    "--target all runs the openai steps, then the claude steps, in one report (each step has a target). registry is not part of all.",
    "",
    "Server: --url > MEXT_URL > this project's mext dev. Profiles: inspect/profiles.json (--as; events subjects --events-as, default = --as and the next profile with a token).",
    "Plugin-only project (no commands/): without --url or MEXT_URL the server and mock-host steps are skipped.",
    "Baseline: --baseline <file> compares with a saved --json report (save: --json > <file>). Any difference fails, improvements included",
    "  (a step the baseline does not have and that is skipped now is not a difference).",
    "  The url and trace IDs are not compared. Save the baseline in the same environment (--no-codex in CI).",
    "Exit: 0 = no fail · 1 = a step failed · 2 = usage. Rejections (PERMISSION_DENIED · APPROVAL_REQUIRED …) and warnings are not failures.",
  ]
  return `${lines.join("\n")}\n`
}
