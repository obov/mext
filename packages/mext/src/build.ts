import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { buildCustomerCli, CLI_DIR, customerCliIssues, type CustomerCliBuild } from "./build-cli.ts"
import { cliBuildIssues } from "./cli/args.ts"
import { cliVersion, CONFIG_FILE, isPluginOnlyProject, loadConfig, mcpVersion, pluginWithVersion, projectVersion, resolveCommandsDir, resolvePromptsDir, resolveResourcesDir, resolveRoutesDir } from "./config.ts"
import { MextBuildError } from "./errors.ts"
import { exposedRegistry } from "./expose.ts"
import { manifestApi, resolveApi } from "./http/config.ts"
import { openApiContext, openApiDocuments } from "./http/openapi.ts"
import { httpPaths } from "./http/paths.ts"
import { buildRelease } from "./http/release.ts"
import { collectVersionFiles, type VersionFileEntry } from "./http/version.ts"
import { buildManifest, manifestHash, MANIFEST_SCHEMA_VERSION, type BuildManifest } from "./manifest.ts"
import { collectPrompts, collectPromptSet, describePrompt } from "./prompt.ts"
import { collectRegistry } from "./registry.ts"
import { collectResources, collectResourceSet, describeResource, resourceEntries } from "./resource.ts"
import { MAX_BODY_BYTES } from "./mcp/constants.ts"
import { configReservedPaths } from "./oauth-metadata.ts"
import { collectRoutes, resolveRouteOptions } from "./route.ts"
import { collectCommands, withPolicies } from "./scan.ts"
import { FEEDBACK_MODULE, feedbackViewCapture, isFeedbackEntry, withFeedback } from "./feedback.ts"
import { generateTypeFiles, projectTypeSources, resolveTypesPath } from "./typegen.ts"
import { featureAliasWarnings, featureProjectIssues } from "./features.ts"
import { entrypointLabelWarnings } from "./entrypoint-labels.ts"
import { featureCatalog } from "./catalog.ts"
import { assertBundle, assertTarget, targetDirName, TargetUsageError, TARGETS_DIR, type BundleKind, type TargetBundle } from "./targets/common.ts"
import { targetBundles } from "./targets/index.ts"
import { manifestUi, uiApprovalWarnings, uiProjectIssues, uiUri, uiViewFile } from "./ui.ts"
import { bundleUiViews } from "./ui-bundle.ts"
import { mextVersion } from "./version.ts"

/** mext build 산출 폴더 (도입 프로젝트 루트 기준) */
export const BUILD_DIR = ".mext"
export const BUILD_MANIFEST_FILE = "manifest.json"
export const INSTRUMENTATION_FILE = "instrumentation.ts"
/** 생성 파일 (server.js · handler.js) 이 import 하는 런타임 엔트리 */
export const START_ENTRY = "@obov/mext/start"
/** 로컬 bin (cli.local) 실행 파일 · cli.errors 번들 */
export const LOCAL_BIN_FILE = "bin.js"
export const LOCAL_BIN_ERRORS = "cli-errors"
/** 빌드가 지우지 않는 .mext/ 하위 (mext dev 산출 · 잠금) */
const PRESERVED_ENTRIES = new Set(["dev"])

/** rolldown 모듈 중 mext build 가 쓰는 부분 */
export interface RolldownModule {
  build(options: Record<string, unknown>): Promise<{ output: readonly RolldownOutputItem[] }>
}

export interface RolldownOutputItem {
  type: "chunk" | "asset"
  fileName: string
  /** chunk 코드 */
  code?: string
  isEntry?: boolean
  name?: string
  /** chunk 에 든 모듈 (실행 순서). 화면 번들의 CSS 순서 · 감시 대상 */
  moduleIds?: readonly string[]
}

export interface BuildOptions {
  /** 도입 프로젝트 루트 (mext.config.ts · package.json · instrumentation.ts 위치). 기본 process.cwd() */
  cwd?: string
  /** 산출 폴더. 기본 <cwd>/.mext. 기존 내용은 dev/ 외 삭제 */
  outDir?: string
  /** rolldown 로더 (테스트 주입). 기본 import("rolldown") (선택 peer dependency) */
  importRolldown?: () => Promise<RolldownModule>
  /** manifest.release 의 MEXT_RELEASE_ID · SOURCE_DATE_EPOCH (meta 설정이 있을 때, specs/http.md §9). 기본 process.env */
  env?: Record<string, string | undefined>
  /** 클라이언트 plugin 묶음 (specs/extensions.md §5 · §5.2): openai · claude · all → .mext/targets/<이름>/. 모르는 이름 · plugin 설정 없음 = TargetUsageError */
  target?: string
  /** 묶음 종류 (upload · local · portal) → .mext/targets/openai-<종류>/. target openai 아님 · 모르는 값 = TargetUsageError */
  bundle?: string
  /** ZIP (.mext/targets/openai-<upload | portal>.zip). bundle upload · portal 만 */
  archive?: boolean
}

export interface BuildWarning {
  /**
   * UNDECLARED_DEPENDENCY = 외부로 남긴 패키지가 package.json dependencies · peerDependencies · optionalDependencies 에 없음.
   * LOCAL_BIN_UNDECLARED = cli.local 인데 package.json bin["<bin>"] 이 .mext/bin.js 가 아님.
   * RETIRED_VERSION_FILES = retired 버전의 변환 파일 폴더 (쓰지 않는다, specs/http.md §7).
   * UI_APPROVAL = 화면에서 부를 수 있는 ui 명령어에 승인 (specs/apps.md §8).
   * UI_EXTERNAL_URL = 화면 HTML 의 외부 URL origin 이 ui.csp.resourceDomains 에 없음 (specs/apps.md §9).
   * EXTENSION_ALIAS = 확장 기능의 deprecated 별칭 선언 (specs/extensions.md §2.1).
   * PLUGIN_TARGET · SKILL_FORMAT · SKILL_COMMAND_REF · SKILL_EXCLUDED_REF = --target 묶음 (specs/extensions.md §5 · §5.1).
   * PLUGIN_PASSTHROUGH = 검사 없이 내보낸 통로 키 (specs/extensions.md §3.5).
   * ENTRYPOINT_LABEL = entrypoint 명령어의 title · icons 누락 · 형식 (target 없는 빌드, --target openai = 오류. specs/extensions.md §3.3)
   */
  code:
    | "UNDECLARED_DEPENDENCY"
    | "BUNDLER_WARNING"
    | "LOCAL_BIN_UNDECLARED"
    | "RETIRED_VERSION_FILES"
    | "UI_APPROVAL"
    | "UI_EXTERNAL_URL"
    | "EXTENSION_ALIAS"
    | "PLUGIN_TARGET"
    | "PLUGIN_PASSTHROUGH"
    | "ENTRYPOINT_LABEL"
    | "SKILL_FORMAT"
    | "SKILL_COMMAND_REF"
    | "SKILL_EXCLUDED_REF"
  message: string
}

export interface BuildResult {
  /** 산출 폴더 절대 경로 */
  outDir: string
  manifest: BuildManifest
  /** outDir 기준 생성 파일 (posix, 정렬) */
  files: string[]
  warnings: BuildWarning[]
  /** 고객 CLI (.mext/cli/). config.cli 가 있고 local 이 아닐 때 */
  cli?: CustomerCliBuild
  /** 로컬 bin (.mext/bin.js). config.cli.local 일 때 */
  localBin?: { bin: string; version: string }
  /** MCP serverInfo (name · version, spec §10 버전). version 없음 = mext 버전 */
  server: { name: string; version: string }
  /** 명령어 타입 생성 파일 (config.types 가 있을 때, specs/client.md §4). 절대 경로 */
  types?: string
  /** --target 묶음 (target 하나일 때). dir = 절대 경로 (.mext/targets/<이름>) */
  target?: TargetBundle & { dir: string }
  /** --target 묶음 전부 (all = openai · claude 순) */
  targets?: Array<TargetBundle & { dir: string }>
}

/** plugin 전용 빌드 결과 (specs/extensions.md §5.3): 서버 산출물 없음 · .mext/targets/** 만 */
export interface PluginBuildResult {
  /** 산출 폴더 절대 경로 */
  outDir: string
  /** outDir 기준 생성 파일 (posix, 정렬) */
  files: string[]
  warnings: BuildWarning[]
  /** 묶음 하나일 때 */
  target?: TargetBundle & { dir: string }
  /** 묶음 전부 (all = openai · claude 순) */
  targets: Array<TargetBundle & { dir: string }>
}

/** rolldown 을 찾을 수 없음. message 에 설치 명령 */
export class RolldownUnavailableError extends Error {
  readonly installCommand: string

  /** requirer = 메시지 주어 (기본 mext build. mext dev · mext serve = ui.entry 화면 번들, specs/apps.md §9) */
  constructor(installCommand: string, cause?: unknown, requirer = "mext build") {
    super(`${requirer} requires rolldown (optional peer dependency of @obov/mext). Install it: ${installCommand}`, { cause })
    this.name = "RolldownUnavailableError"
    this.installCommand = installCommand
  }
}

/**
 * mext build: commands/ → .mext/ (§10).
 * 1. rolldown 확인 (없으면 RolldownUnavailableError)
 * 2. 검증: 파일 규칙 · import · Registry (ID · 별칭 · 스키마) · CLI 변환 issue 를 모두 모아 MextBuildError 한 번
 * 3. rolldown 다중 엔트리 번들: commands/**\/*.js (명령어별) · config.js · instrumentation.js · chunks/. 패키지 import 는 외부
 * 4. server.js · handler.js (얇은 생성 파일, 런타임 = @obov/mext/start) · package.json (type module) · manifest.json (마지막)
 */
export async function buildProject(options: BuildOptions = {}): Promise<BuildResult> {
  const { cwd, outDir } = buildPaths(options)
  const rolldown = await requireRolldown(cwd, "mext build", options.importRolldown)

  const config = await loadConfig(cwd)
  // 버전 (spec §10 버전): package.json version = 빌드 시점 값 (manifest projectVersion)
  const project = projectVersion(cwd)
  assertBundle(options.target, options.bundle, options.archive)
  if (options.target !== undefined) assertTarget(options.target, config.plugin, { all: true })
  const commandsDir = resolveCommandsDir(cwd, config)
  const collected = await collectCommands(commandsDir)
  // 내장 명령어 (specs/feedback.md). 모듈 파일 없음 → manifest module = FEEDBACK_MODULE (mext start 가 config 로 만든다)
  const builtin = withFeedback(collected.commands, config)
  const scanned = { ...collected, commands: withPolicies(builtin.commands, collected.policies), namespaces: [...collected.namespaces, ...builtin.namespaces], issues: [...collected.issues, ...builtin.issues] }
  const { registry, issues: registryIssues } = collectRegistry({ ...scanned, root: commandsDir, ...(config.features ? { features: config.features } : {}) })
  const routesDir = resolveRoutesDir(cwd, config)
  const routes = await collectRoutes(routesDir, configReservedPaths(config.oauth))
  const resourcesDir = resolveResourcesDir(cwd, config)
  const scannedResources = await collectResources(resourcesDir)
  const { resources, issues: resourceIssues } = collectResourceSet(scannedResources.inputs, basename(resourcesDir))
  const promptsDir = resolvePromptsDir(cwd, config)
  const scannedPrompts = await collectPrompts(promptsDir)
  const { prompts, issues: promptIssues } = collectPromptSet(scannedPrompts.inputs, basename(promptsDir))
  // HTTP API (specs/http.md §3.1 · §6.2): deprecated.replacement · http 검사 · 경로 충돌 · routes 충돌
  const api = resolveApi(config.api)
  const versionsDir = api ? resolve(cwd, api.versionsDir) : undefined
  const versionScan = api ? await collectVersionFiles(versionsDir!, registry, api) : undefined
  const http = httpPaths(registry, api, routes.routes, versionScan?.entries ?? [])
  const uiOptions = {
    commandsDir,
    cwd,
    tools: config.tools,
    serverName: config.mcp?.name,
    resourceUris: resourceEntries(resources).map((r) => r.uri),
  }
  // 화면 번들 (specs/apps.md §9): 검사 단계에서. 번들 실패 = INVALID_UI (다른 issue 와 함께 한 번에)
  const views = await bundleUiViews(registry, { ...uiOptions, rolldown, capture: feedbackViewCapture(config.feedback) })
  // plugin 묶음 (specs/extensions.md §5): 메모리에서 만들고 검사 (INVALID_PLUGIN · INVALID_SKILL 도 한 번에)
  const targets =
    options.target !== undefined
      ? targetBundles(options.target, { cwd, plugin: pluginWithVersion(config, project), serverName: config.mcp?.name, catalog: featureCatalog(config.features ?? []), registry, serverIcons: config.mcp?.icons, bundle: options.bundle as BundleKind | undefined, archive: options.archive, skills: config.skills })
      : []
  const issues = [
    ...scanned.issues,
    ...registryIssues,
    ...cliBuildIssues(registry),
    ...customerCliIssues(config.cli, registry),
    ...scannedResources.issues,
    ...resourceIssues,
    ...scannedPrompts.issues,
    ...promptIssues,
    ...routes.issues,
    ...(versionScan?.issues ?? []),
    ...http.issues,
    // MCP Apps 화면 (specs/apps.md §3 · §4 · §5 · §9): entry 파일 · 예약 접두 · dispatcher 이름 · 번들
    ...uiProjectIssues(registry, uiOptions),
    // 확장 기능 (specs/extensions.md §4): 도구 _meta 출력 기능 = 자기 도구 필요
    ...featureProjectIssues(registry, { tools: config.tools }),
    ...views.issues,
    // all = 두 묶음이 같은 Skill 검사를 한다: 같은 항목은 한 번
    ...unique(targets.flatMap((t) => t.issues)),
  ]
  if (issues.length > 0) throw new MextBuildError(issues)

  // 엔트리 이름 = 출력 경로 (확장자 제외). 명령어 = commands/ 아래 소스 경로 그대로
  const input: Record<string, string> = {}
  const moduleOf = new Map<string, string>()
  for (const entry of registry.commands.values()) {
    if (isFeedbackEntry(entry)) {
      moduleOf.set(entry.id, FEEDBACK_MODULE)
      continue
    }
    const file = entry.file!
    const name = `commands/${file.replace(/\.ts$/, "")}`
    input[name] = join(commandsDir, file)
    moduleOf.set(entry.id, `${name}.js`)
  }
  // 폴더 정책 (spec §4) = commands/<폴더>/_policy.js. 명령어 모듈과 함께 import 해 합친다
  const policyModuleOf = new Map<string, string>()
  for (const file of collected.policies.map((p) => p.file)) {
    const name = `commands/${file.replace(/\.ts$/, "")}`
    input[name] = join(commandsDir, file)
    policyModuleOf.set(file, `${name}.js`)
  }
  // 자원 = resources/ 아래 소스 경로 그대로 (§12.3)
  const resourceList = resourceEntries(resources).sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0))
  const resourceModuleOf = new Map<string, string>()
  for (const entry of resourceList) {
    const name = `resources/${entry.file!.replace(/\.ts$/, "")}`
    input[name] = join(resourcesDir, entry.file!)
    resourceModuleOf.set(entry.uri, `${name}.js`)
  }
  // 프롬프트 = prompts/ 아래 소스 경로 그대로 (§12.3)
  const promptList = [...prompts.values()]
  const promptModuleOf = new Map<string, string>()
  for (const entry of promptList) {
    const name = `prompts/${entry.file!.replace(/\.ts$/, "")}`
    input[name] = join(promptsDir, entry.file!)
    promptModuleOf.set(entry.name, `${name}.js`)
  }
  for (const route of routes.routes) input[routeModuleName(route.file)] = join(routesDir, route.file)
  // 변환 파일 = versions/<ver>/<경로> (specs/http.md §7)
  const versionModuleOf = new Map<VersionFileEntry, string>()
  for (const { entry, path } of versionScan?.sources ?? []) {
    const name = `versions/${entry.file!.replace(/\.ts$/, "")}`
    input[name] = path
    versionModuleOf.set(entry, `${name}.js`)
  }
  const hasConfig = existsSync(join(cwd, CONFIG_FILE))
  if (hasConfig) input.config = join(cwd, CONFIG_FILE)
  const hasInstrumentation = existsSync(join(cwd, INSTRUMENTATION_FILE))
  if (hasInstrumentation) input.instrumentation = join(cwd, INSTRUMENTATION_FILE)
  const local = config.cli?.local === true ? config.cli : undefined
  if (local?.errors !== undefined) {
    const errorsFile = resolve(cwd, local.errors)
    if (!existsSync(errorsFile)) throw new MextBuildError([{ code: "INVALID_CONFIG", message: `cli.errors file not found: ${local.errors}` }])
    input[LOCAL_BIN_ERRORS] = errorsFile
  }

  cleanOutDir(outDir)

  const warnings: BuildWarning[] = [
    ...(versionScan?.warnings ?? []).map((message) => ({ code: "RETIRED_VERSION_FILES" as const, message })),
    ...uiApprovalWarnings(registry).map((message) => ({ code: "UI_APPROVAL" as const, message })),
    ...featureAliasWarnings(registry).map((message) => ({ code: "EXTENSION_ALIAS" as const, message })),
    ...views.warnings.map((message) => ({ code: "UI_EXTERNAL_URL" as const, message })),
    ...unique(targets.flatMap((t) => t.warnings)),
    // entrypoint 표시 (specs/extensions.md §3.3): openai 묶음이 없는 빌드 = 묶음 오류 항목만 경고 (--target openai = 오류)
    ...(!targets.some((t) => t.target === "openai") ? entrypointLabelWarnings(registry).map((message) => ({ code: "ENTRYPOINT_LABEL" as const, message })) : []),
  ]
  /** 외부 패키지 이름 → 처음 import 한 파일 */
  const externals = new Map<string, string | undefined>()
  let output: readonly RolldownOutputItem[]
  try {
    ;({ output } = await rolldown.build({
      cwd,
      input,
      platform: "node",
      // 상대 · 절대 경로 · # (package.json imports) = 번들. 그 외 bare import = 외부 (도입 프로젝트 node_modules 에서 해석)
      external: (id: string, importer: string | undefined): boolean => {
        if (id.startsWith(".") || id.startsWith("#") || id.startsWith("\0") || isAbsolute(id)) return false
        if (id.startsWith("node:") || isBuiltin(id)) return true
        const pkg = packageName(id)
        if (!externals.has(pkg) && importer !== undefined && !importer.startsWith("\0")) externals.set(pkg, importer)
        return true
      },
      transform: { target: "node22" },
      logLevel: "warn",
      onLog: (_level: string, log: { message: string }) => warnings.push({ code: "BUNDLER_WARNING", message: log.message }),
      output: {
        dir: outDir,
        format: "esm",
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
        sourcemap: true,
      },
    }))
  } catch (error) {
    throw new MextBuildError([{ code: "BUNDLE_FAILED", message: error instanceof Error ? error.message : String(error) }])
  }

  const declared = declaredDependencies(cwd)
  for (const [pkg, importer] of externals) {
    if (declared.has(pkg)) continue
    const from = importer === undefined ? "" : ` (imported by ${toPosix(relative(cwd, importer))})`
    warnings.push({
      code: "UNDECLARED_DEPENDENCY",
      message: `"${pkg}" is not in package.json dependencies${from}. It stays external and must be installed where .mext/ runs`,
    })
  }

  const emitted = new Set(output.map((o) => o.fileName))
  for (const name of Object.keys(input)) {
    if (!emitted.has(`${name}.js`)) throw new Error(`mext build: rolldown did not emit ${name}.js`)
  }

  const base = buildManifest(registry)
  const hash = manifestHash(base.commands, {
    resources: resourceList.map((r) => r.uri),
    prompts: promptList.map((p) => ({ name: p.name, argsSchema: p.argsSchema })),
  })
  const version = mextVersion()
  const manifest: BuildManifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    mextVersion: version,
    buildId: buildIdOf(version, hash, output),
    manifestHash: hash,
    tools: config.tools ?? "execute",
    ...(hasConfig ? { config: "config.js" } : {}),
    ...(hasInstrumentation ? { instrumentation: "instrumentation.js" } : {}),
    ...(base.description !== undefined ? { description: base.description } : {}),
    namespaces: base.namespaces,
    commands: base.commands.map((c) => {
      const registered = registry.commands.get(c.id)
      const command = registered?.command
      const expose = command?.expose
      const httpMeta = command?.http
      const ui = registered?.ui
      return {
        ...c,
        module: moduleOf.get(c.id)!,
        ...(registered?.policies !== undefined ? { policies: registered.policies.map((f) => policyModuleOf.get(f)!) } : {}),
        ...(expose ? { expose: { ...expose } as Record<string, boolean> } : {}),
        ...(httpMeta !== undefined ? { http: httpMeta === false ? false : structuredClone(httpMeta) } : {}),
        ...(ui !== undefined
          ? { ui: manifestUi(ui, uiUri(config.mcp?.name, c.id), views.bundles.has(c.id) ? uiViewFile(registered!.file!) : undefined) }
          : {}),
        ...(registered?.extensions !== undefined ? { extensions: structuredClone(registered.extensions) } : {}),
        ...(registered?.featureMeta !== undefined ? { featureMeta: structuredClone([...registered.featureMeta]) } : {}),
        ...(registered?.icons !== undefined ? { icons: structuredClone([...registered.icons]) } : {}),
      }
    }),
    ...(resourceList.length > 0
      ? { resources: resourceList.map((r) => ({ ...describeResource(r), module: resourceModuleOf.get(r.uri)! })) }
      : {}),
    ...(promptList.length > 0
      ? { prompts: promptList.map((p) => ({ ...describePrompt(p), module: promptModuleOf.get(p.name)! })) }
      : {}),
    ...(routes.routes.length > 0
      ? {
          routes: routes.routes
            .map((r) => {
              // 적용 값 (§12.4 표시). true = server.maxBodyBytes 값
              const applied = resolveRouteOptions(r.module, config.routes)
              const max = applied.maxBodyBytes ?? false
              return {
                path: r.path,
                file: r.file,
                methods: r.methods,
                module: `${routeModuleName(r.file)}.js`,
                auth: applied.auth ?? false,
                origin: applied.origin ?? false,
                maxBodyBytes: max === true ? (config.server?.maxBodyBytes ?? MAX_BODY_BYTES) : max,
              }
            })
            .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
        }
      : {}),
    ...(api ? { api: manifestApi(api) } : {}),
    // 루트 메타 (specs/http.md §9). buildId 계산 뒤 (같은 코드 = 같은 buildId)
    ...(config.meta === "public" || config.meta === "auth" ? { release: buildRelease(cwd, options.env ?? process.env) } : {}),
    // mcp.icons = loadConfig 가 인라인한 값 (spec §4 아이콘). mext start 는 번들 설정의 상대 경로 대신 이 값
    ...(config.mcp?.icons !== undefined ? { mcpIcons: structuredClone([...config.mcp.icons]) } : {}),
    ...(project !== undefined ? { projectVersion: project } : {}),
    ...(versionScan && versionScan.entries.length > 0
      ? {
          versions: versionScan.entries.map((f) => ({
            version: f.version,
            command: f.command,
            file: f.file!,
            module: versionModuleOf.get(f)!,
            ...(f.http ? { http: structuredClone(f.http) as Record<string, never> } : {}),
            ...(f.inputSchema ? { inputSchema: f.inputSchema } : {}),
            ...(f.outputSchema ? { outputSchema: f.outputSchema } : {}),
          })),
        }
      : {}),
  }

  const generated: Record<string, string> = {
    "package.json": `${JSON.stringify({ type: "module" }, null, 2)}\n`,
    "server.js": SERVER_JS,
  }
  // 화면 (specs/apps.md §9): .mext/ui/<명령어 경로>.html. mext start 가 manifest ui.file 로 읽는다
  // feedback view (specs/feedback.md §9.2): 소스맵 = .html.map (화면 HTML 에 sourceMappingURL 없음, 서버만 읽는다)
  for (const [id, bundle] of views.bundles) {
    const file = uiViewFile(registry.commands.get(id)!.file!)
    generated[file] = bundle.html
    if (bundle.map !== undefined) generated[`${file}.map`] = `${bundle.map}\n`
  }
  // handler.js 모듈 표 (specs/mext.md §10.1): .html · .html.map 내용을 default export 하는 JS 모듈 (<파일>.js).
  // import attributes { type: "text" } 는 Node 가 지원하지 않는다 → 모든 런타임 · 번들러가 읽는 문자열 모듈
  for (const file of Object.keys(generated).filter(isUiTextFile)) generated[`${file}.js`] = textModule(generated[file]!)
  // OpenAPI (specs/http.md §5): 활성 버전마다 .mext/openapi/<ver>.json. mext start 가 그대로 제공
  if (api) {
    for (const doc of openApiDocuments(registry, api, http.table!, openApiContext(cwd, config, api)).values()) {
      generated[`${OPENAPI_DIR}/${doc.version}.json`] = doc.json
    }
  }
  generated["handler.js"] = handlerJs(manifest, Object.keys(generated))
  const localBin = local ? { bin: local.bin, version: cliVersion(config, project) } : undefined
  if (localBin) {
    generated[LOCAL_BIN_FILE] = localBinJs({ ...localBin, ...(local?.errors !== undefined ? { errors: `${LOCAL_BIN_ERRORS}.js` } : {}) })
    const declaredBin = packageBin(cwd, localBin.bin)
    const expected = `${toPosix(relative(cwd, outDir))}/${LOCAL_BIN_FILE}`
    if (declaredBin === undefined || declaredBin.replace(/^\.\//, "") !== expected) {
      warnings.push({
        code: "LOCAL_BIN_UNDECLARED",
        message: `cli.local: add "bin": { "${localBin.bin}": "${expected}" } to package.json (and include ${toPosix(relative(cwd, outDir))} in "files")`,
      })
    }
  }
  for (const [file, content] of Object.entries(generated)) {
    mkdirSync(dirname(join(outDir, file)), { recursive: true })
    writeFileSync(join(outDir, file), content)
  }
  if (localBin) chmodSync(join(outDir, LOCAL_BIN_FILE), 0o755)
  const written = writeTargets(outDir, targets)

  // 고객 CLI (.mext/cli/, §5): manifest · buildId 확정 후, manifest.json 쓰기 전. 로컬 bin 이면 만들지 않는다
  // 고객 CLI = 원격 실행의 기본 표면 (mcp) 에서 보이는 명령어 · 그 manifestHash (§4 expose). 숨긴 명령어가 없으면 manifest 그대로
  const mcpView = exposedRegistry(registry, "mcp")
  const cliManifest: BuildManifest =
    mcpView === registry
      ? manifest
      : {
          ...manifest,
          namespaces: buildManifest(mcpView).namespaces,
          commands: manifest.commands.filter((c) => mcpView.commands.has(c.id)),
          manifestHash: manifestHash(
            base.commands.filter((c) => mcpView.commands.has(c.id)),
            { resources: resourceList.map((r) => r.uri), prompts: promptList.map((p) => ({ name: p.name, argsSchema: p.argsSchema })) },
          ),
        }
  const cli = config.cli && !local ? await buildCustomerCli({ rolldown, cwd, outDir, cli: config.cli, version: cliVersion(config, project), manifest: cliManifest }) : undefined

  // manifest.json 은 마지막: 중간 실패한 빌드는 manifest 가 없어 mext start 가 "mext build 먼저" 로 거부
  writeFileSync(join(outDir, BUILD_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`)

  // 명령어 타입 (specs/client.md §4): config.types 가 있을 때만. 산출 폴더 밖 (프로젝트 소스 옆) 에 쓴다
  const typesPath = resolveTypesPath(cwd, config.types)
  if (typesPath !== undefined) {
    const sources = projectTypeSources({ cwd, config, registry, routes: routes.routes, versionFiles: versionScan?.entries ?? [], manifestHash: hash })
    generateTypeFiles(cwd, config.types, commandsDir, sources)
  }

  const files = [
    ...emitted,
    ...Object.keys(generated),
    BUILD_MANIFEST_FILE,
    ...(cli?.files.map((f) => `${CLI_DIR}/${f}`) ?? []),
    ...writtenFiles(written),
  ].sort()
  return {
    outDir,
    manifest,
    files,
    warnings,
    ...(cli ? { cli } : {}),
    ...(localBin ? { localBin } : {}),
    server: { name: config.mcp?.name ?? "mext", version: mcpVersion(config, project) ?? version },
    ...(typesPath !== undefined ? { types: typesPath } : {}),
    ...(written.length === 1 ? { target: { ...written[0]!.target, dir: join(outDir, written[0]!.targetDir) } } : {}),
    ...(written.length > 0 ? { targets: written.map(({ target, targetDir }) => ({ ...target, dir: join(outDir, targetDir) })) } : {}),
  }
}

/**
 * plugin 전용 빌드 (specs/extensions.md §5.3): commands/ 없이 skills/ · plugin 설정만 있는 프로젝트의 --target 묶음.
 * rolldown · 스캔 · 번들 · 서버 산출물 없음. target 없음 = TargetUsageError. plugin 전용 프로젝트가 아님 = Error (buildProject 를 쓴다)
 */
export async function buildPlugin(options: BuildOptions = {}): Promise<PluginBuildResult> {
  const { cwd, outDir } = buildPaths(options)
  const config = await loadConfig(cwd)
  if (!isPluginOnlyProject(cwd, config)) throw new Error("mext build: buildPlugin needs a plugin-only project (plugin settings, no commands/ · resources/ · prompts/ · routes/ · cli · api). Use buildProject")
  assertBundle(options.target, options.bundle, options.archive)
  if (options.target === undefined) throw new TargetUsageError(PLUGIN_ONLY_NO_TARGET)
  assertTarget(options.target, config.plugin, { all: true })
  const targets = targetBundles(options.target, {
    cwd,
    plugin: pluginWithVersion(config, projectVersion(cwd)),
    serverName: config.mcp?.name,
    catalog: featureCatalog(config.features ?? []),
    serverIcons: config.mcp?.icons,
    bundle: options.bundle as BundleKind | undefined,
    archive: options.archive,
    skills: config.skills,
  })
  const issues = unique(targets.flatMap((t) => t.issues))
  if (issues.length > 0) throw new MextBuildError(issues)
  cleanOutDir(outDir)
  const written = writeTargets(outDir, targets)
  const all = written.map(({ target, targetDir }) => ({ ...target, dir: join(outDir, targetDir) }))
  return {
    outDir,
    files: writtenFiles(written).sort(),
    warnings: unique(targets.flatMap((t) => t.warnings)),
    ...(all.length === 1 ? { target: all[0]! } : {}),
    targets: all,
  }
}

/** plugin 전용 프로젝트의 target 없는 mext build (사용법 오류) */
export const PLUGIN_ONLY_NO_TARGET = "no commands/: this project only builds plugin bundles. Use --target openai, claude or all"

/** cwd · outDir 절대 경로. 빌드 전 outDir 을 비우므로 프로젝트 폴더 자체 · 상위는 거부 */
function buildPaths(options: BuildOptions): { cwd: string; outDir: string } {
  const cwd = resolve(options.cwd ?? process.cwd())
  const outDir = resolve(cwd, options.outDir ?? BUILD_DIR)
  const up = relative(outDir, cwd)
  if (up === "" || (!up.startsWith("..") && !isAbsolute(up))) {
    throw new Error(`mext build: outDir must not be the project directory or its parent (${outDir})`)
  }
  return { cwd, outDir }
}

interface WrittenTarget {
  target: TargetBundle
  targetDir: string
  extras: Array<[string, Uint8Array]>
}

/** 묶음 폴더 + 옆 파일 (ZIP · 개인 marketplace) 쓰기 */
function writeTargets(outDir: string, targets: readonly TargetBundle[]): WrittenTarget[] {
  return targets.map((target) => {
    const targetDir = `${TARGETS_DIR}/${targetDirName(target)}`
    const extras: Array<[string, Uint8Array]> = [
      ...(target.archive ? [[`${targetDir}.zip`, target.archive] as [string, Uint8Array]] : []),
      ...(target.marketplace ? [[`${targetDir}.marketplace.json`, target.marketplace] as [string, Uint8Array]] : []),
    ]
    for (const [file, content] of target.files) {
      mkdirSync(dirname(join(outDir, targetDir, file)), { recursive: true })
      writeFileSync(join(outDir, targetDir, file), content)
    }
    for (const [file, content] of extras) writeFileSync(join(outDir, file), content)
    return { target, targetDir, extras }
  })
}

/** outDir 기준 묶음 파일 (정렬 전) */
function writtenFiles(written: readonly WrittenTarget[]): string[] {
  return written.flatMap(({ target, targetDir, extras }) => [...[...target.files.keys()].map((f) => `${targetDir}/${f}`), ...extras.map(([f]) => f)])
}

/**
 * .mext/bin.js (로컬 bin, cli.local). 계약: mainLocalBin(.mext 폴더 URL, { bin, version, errors? }).
 * 도입 프로젝트 package.json bin 이 이 파일을 가리킨다 (npm 이 symlink 해도 import.meta.url = 실제 경로)
 */
export function localBinJs(options: { bin: string; version: string; errors?: string }): string {
  return `#!/usr/bin/env node
// Generated by mext build. Do not edit.
// Local bin (cli.local): ${options.bin} help · ${options.bin} <namespace> <command> · ${options.bin} mcp serve
import { mainLocalBin } from "${START_ENTRY}"

await mainLocalBin(new URL(".", import.meta.url), ${JSON.stringify(options)})
`
}

/** package.json bin[name] (문자열 bin = 패키지 이름이 name 일 때) */
function packageBin(cwd: string, name: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { name?: unknown; bin?: unknown }
    if (typeof pkg.bin === "string") return pkg.name === name ? pkg.bin : undefined
    if (typeof pkg.bin === "object" && pkg.bin !== null) {
      const v = (pkg.bin as Record<string, unknown>)[name]
      return typeof v === "string" ? v : undefined
    }
  } catch {
    // package.json 없음 · 형식 오류 = 미선언
  }
  return undefined
}

/**
 * .mext/server.js. 계약: startFromBuild(.mext 폴더 URL, { argv, env }) → exit code.
 * argv = server.js 뒤 인자 (--stdio), env = PORT · HOST
 */
export const SERVER_JS = `// Generated by mext build. Do not edit.
// node .mext/server.js [--stdio]  (= mext start). Environment: PORT · HOST
import { startFromBuild } from "${START_ENTRY}"

process.exitCode = await startFromBuild(new URL(".", import.meta.url), { argv: process.argv.slice(2), env: process.env })
`

/**
 * 예전 handler.js (파일 시스템에서 manifest · 모듈을 읽는다). 새 빌드는 handlerJs (정적 import 표).
 * @deprecated mext build 는 handlerJs(manifest) 를 쓴다
 */
export const HANDLER_JS = `// Generated by mext build. Do not edit.
// Web fetch handler (Request → Response) for other runtimes and platforms
import { createFetchHandler } from "${START_ENTRY}"

export default createFetchHandler(new URL(".", import.meta.url))
`

/**
 * .mext/handler.js. 계약: export default createFetchHandler(.mext 폴더 URL | undefined, { manifest, modules }) → { fetch } (동기 반환).
 * manifest = manifest.json 정적 import, modules = manifest 가 가리키는 모듈마다 () => import("./<경로>") (정적 specifier: 번들러가 묶고
 * 실행은 처음 부를 때). openapi/<ver>.json = JSON import. ui/<경로>.html · .html.map = 짝 텍스트 모듈 (<파일>.js, files 에 있을 때).
 * import.meta.url 없는 런타임 (Workers 번들) = 폴더 URL undefined
 */
/** 줄 첫머리 import 문자열을 소스에 두지 않는다 (dist 정적 import 그래프 검사 · tests/package.test.ts) */
const MANIFEST_IMPORT = `import manifest from "./${BUILD_MANIFEST_FILE}" with { type: "json" }`

export function handlerJs(manifest: BuildManifest, files: readonly string[] = []): string {
  const modules = new Set<string>()
  if (manifest.instrumentation !== undefined) modules.add(manifest.instrumentation)
  if (manifest.config !== undefined) modules.add(manifest.config)
  for (const c of manifest.commands) {
    for (const p of c.policies ?? []) modules.add(p)
    if (c.module !== FEEDBACK_MODULE) modules.add(c.module)
  }
  for (const m of [...(manifest.resources ?? []), ...(manifest.prompts ?? []), ...(manifest.routes ?? []), ...(manifest.versions ?? [])]) modules.add(m.module)
  const entries = [...modules].map((m) => `    ${JSON.stringify(m)}: () => import(${JSON.stringify(`./${m}`)}),`)
  for (const f of files.filter((f) => f.startsWith(`${OPENAPI_DIR}/`) && f.endsWith(".json")).sort()) {
    entries.push(`    ${JSON.stringify(f)}: () => import(${JSON.stringify(`./${f}`)}, { with: { type: "json" } }),`)
  }
  // 화면 HTML · 소스맵 = 짝 텍스트 모듈 (<파일>.js) 이 있을 때만 (없으면 폴더 URL 기준 파일 읽기)
  const present = new Set(files)
  for (const f of files.filter((f) => isUiTextFile(f) && present.has(`${f}.js`)).sort()) {
    entries.push(`    ${JSON.stringify(f)}: () => import(${JSON.stringify(`./${f}.js`)}),`)
  }
  return `// Generated by mext build. Do not edit.
// Web fetch handler (Request → Response) for other runtimes and platforms
import { createFetchHandler } from "${START_ENTRY}"
${MANIFEST_IMPORT}

export default createFetchHandler(typeof import.meta.url === "string" ? new URL(".", import.meta.url) : undefined, {
  manifest,
  modules: {
${entries.join("\n")}
  },
})
`
}

/** .mext/ui/ 의 화면 HTML · 소스맵 (handler.js 모듈 표 대상) */
function isUiTextFile(file: string): boolean {
  return file.startsWith("ui/") && (file.endsWith(".html") || file.endsWith(".html.map"))
}

/** 텍스트 모듈: export default "<내용>" (JSON 문자열 = JS 문자열 리터럴) */
function textModule(text: string): string {
  return `// Generated by mext build. Do not edit.\nexport default ${JSON.stringify(text)}\n`
}

/** rolldown (선택 peer) 로드. 없음 = RolldownUnavailableError (프로젝트 패키지 관리자의 설치 명령) */
export async function requireRolldown(cwd: string, requirer = "mext build", load: () => Promise<RolldownModule> = importRolldown): Promise<RolldownModule> {
  return load().catch((error: unknown) => {
    if (isModuleNotFound(error, "rolldown")) throw new RolldownUnavailableError(installCommand(cwd), error, requirer)
    throw error
  })
}

async function importRolldown(): Promise<RolldownModule> {
  // 문자열 변수: 타입 검사 · 번들러가 선택 peer 를 정적 의존으로 취급하지 않게
  const specifier = "rolldown"
  return (await import(specifier)) as RolldownModule
}

function isModuleNotFound(error: unknown, pkg: string): boolean {
  const e = error as { code?: unknown; message?: unknown } | null
  if (typeof e !== "object" || e === null) return false
  if (e.code !== "ERR_MODULE_NOT_FOUND" && e.code !== "MODULE_NOT_FOUND") return false
  return typeof e.message !== "string" || e.message.includes(`'${pkg}'`) || e.message.includes(`"${pkg}"`)
}

/** 도입 프로젝트의 lock 파일로 패키지 관리자 추정 */
function installCommand(cwd: string): string {
  for (let dir = cwd; ; dir = resolve(dir, "..")) {
    if (existsSync(join(dir, "pnpm-lock.yaml"))) return "pnpm add -D rolldown"
    if (existsSync(join(dir, "yarn.lock"))) return "yarn add -D rolldown"
    if (existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"))) return "bun add -d rolldown"
    if (existsSync(join(dir, "package-lock.json")) || resolve(dir, "..") === dir) return "npm install --save-dev rolldown"
  }
}

function cleanOutDir(outDir: string): void {
  mkdirSync(outDir, { recursive: true })
  for (const name of readdirSync(outDir)) {
    if (!PRESERVED_ENTRIES.has(name)) rmSync(join(outDir, name), { recursive: true, force: true })
  }
}

/**
 * route 엔트리 이름 = routes/ 아래 소스 경로, [name] → _name_ (rolldown 이 [ ] 를 바꾸므로 직접 정한다).
 * `_` 접두 파일 · 폴더는 route 가 아니라 충돌 없음. routes/items/[id].ts → routes/items/_id_
 */
function routeModuleName(file: string): string {
  return `routes/${file.replace(/\.ts$/, "").replace(/\[([^\]/]+)\]/g, "_$1_")}`
}

/** "@scope/pkg/sub" → "@scope/pkg" · "pkg/sub" → "pkg" */
function packageName(specifier: string): string {
  const parts = specifier.split("/")
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!
}

function declaredDependencies(cwd: string): Set<string> {
  let pkg: Record<string, unknown>
  try {
    pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as Record<string, unknown>
  } catch {
    return new Set()
  }
  const names = new Set<string>()
  if (typeof pkg.name === "string") names.add(pkg.name)
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    const deps = pkg[field]
    if (typeof deps === "object" && deps !== null) for (const name of Object.keys(deps)) names.add(name)
  }
  return names
}

/** D3: mextVersion · manifestHash · 번들 chunk (파일 이름 · 코드) 의 sha256 앞 16자. 같은 입력 = 같은 buildId */
function buildIdOf(version: string, hash: string, output: readonly RolldownOutputItem[]): string {
  const h = createHash("sha256").update(`${version}\n${hash}\n`)
  for (const item of [...output].sort((a, b) => (a.fileName < b.fileName ? -1 : 1))) {
    if (item.type !== "chunk") continue
    h.update(`${item.fileName}\0${item.code ?? ""}\0`)
  }
  return h.digest("hex").slice(0, 16)
}

/** 같은 code · message 항목은 한 번 (순서 유지) */
function unique<T extends { code: string; message: string }>(items: readonly T[]): T[] {
  const seen = new Set<string>()
  return items.filter((i) => {
    const key = `${i.code}\n${i.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function toPosix(path: string): string {
  return path.split(sep).join("/")
}

/** .mext/ 안의 OpenAPI 문서 폴더 (specs/http.md §5) */
export const OPENAPI_DIR = "openapi"
