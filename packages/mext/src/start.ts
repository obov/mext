import { AbortReason } from "./errors.ts"
import { applyPolicies, isPolicy } from "./policy.ts"
import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { COMMAND, isCommand, type Command } from "./command.ts"
import { httpServerOptions, mcpDeclarations, mcpStdioDeclarations, resolveLocalPrincipal, resolveSecret, SECRET_ENV, startApp, type MextConfig, type StartedApp } from "./config.ts"
import { loadInstrumentation, type Instrumentation, type InstrumentationModule } from "./instrumentation.ts"
import { MANIFEST_SCHEMA_VERSION, type BuildManifest, type BuildManifestCommand } from "./manifest.ts"
import { DEFAULT_HOST, DEFAULT_PORT } from "./mcp/constants.ts"
import { createMcpFetchHandler, startMcpHttpServer, type McpFetchHandler, type McpHttpOptions } from "./mcp/http.ts"
import { redirectStdout, serveMcpStdio } from "./mcp/stdio.ts"
import { createLazyRegistry, type Registry } from "./registry.ts"
import { createLazyPromptSet, isPrompt, type PromptSet } from "./prompt.ts"
import { createLazyResourceSet, isResource, type ResourceSet } from "./resource.ts"
import type { RouteEntry, RouteModule } from "./route.ts"
import { uiFromManifest, type UiViews } from "./ui.ts"
import { mextVersion } from "./version.ts"
import { metaWarning, serverMeta, type MetaOptions } from "./http/meta.ts"
import { FEEDBACK_MODULE, feedbackRuntimeFor, linkFeedbackRuntime, withFeedback, type FeedbackRuntime } from "./feedback.ts"
import type { OpenApiDocument, OpenApiDocuments } from "./http/openapi.ts"
import { isVersionDefinition, type VersionDefinition, type VersionFileEntry } from "./http/version.ts"
import { viewHashOf } from "./feedback-view.ts"

/**
 * @obov/mext/start: .mext/ (mext build 산출) 실행 런타임. 소스 스캔 · TypeScript 없음.
 * 생성 파일 계약 (mext build 가 쓰는 server.js · handler.js, 바꾸면 기존 빌드가 깨진다):
 *   server.js   process.exitCode = await startFromBuild(new URL(".", import.meta.url), { argv: process.argv.slice(2), env: process.env })
 *   handler.js  export default createFetchHandler(.mext 폴더 URL | undefined, { manifest, modules })
 *               manifest = manifest.json 정적 import, modules = { "<manifest 모듈 경로>": () => import("./<경로>") }.
 *               번들러 (wrangler · esbuild 등) 가 정적 specifier 를 보고 함께 묶는다 (lazy 유지). import.meta.url 없는 런타임 = undefined
 *               (예전 형식 createFetchHandler(new URL(".", import.meta.url)) 도 그대로 동작 = 파일 시스템에서 읽기)
 *
 * 로드 순서 = manifest.json (검증) → instrumentation.js (register) → config.js → manifest 기반 lazy Registry.
 * 명령어 모듈은 그 명령어를 실행할 때 import (help · tools/list · UNKNOWN_COMMAND · 권한 거부는 import 없음)
 */

export { mainLocalBin, runLocalBin } from "./local-bin.ts"
export type { LocalBinOptions } from "./local-bin.ts"

export interface StartOptions {
  /** server.js · mext start 뒤 인자. --stdio · --port <n> · --host <h> */
  argv?: readonly string[]
  /** PORT · HOST. 기본 process.env */
  env?: Record<string, string | undefined>
  /** abort = 종료. 기본 SIGINT · SIGTERM */
  signal?: AbortSignal
  /** 기본 process.stderr */
  stderr?: { write(chunk: string): unknown }
}

export interface FetchHandler {
  /**
   * 거부하지 않는다. 초기화 실패 · 내부 오류 = 500 JSON-RPC 오류.
   * rest 중 waitUntil 함수를 가진 객체 (Cloudflare ctx · Vercel 등) = 응답 후 task 실행 유지. 없으면 tasks 확장 미선언 (§10 · §12.6)
   */
  fetch(request: Request, ...rest: unknown[]): Promise<Response>
}

/** .mext/ 로드 결과 */
export interface LoadedBuild {
  manifest: BuildManifest
  config: MextConfig
  registry: Registry
  instrumentation: Instrumentation
  /** manifest.routes → lazy RouteEntry (모듈은 처음 요청에서 import) */
  routes: RouteEntry[]
  /** .mext/openapi/<ver>.json (manifest.api 가 있을 때, specs/http.md §5) */
  apiDocuments?: OpenApiDocuments
  /** manifest.versions → 변환 파일 (모듈은 처음 부를 때 import, §7) */
  apiVersionFiles?: VersionFileEntry[]
}

export interface LoadBuildOptions {
  /** 명령어 모듈 import (테스트 계측). 기본 = 동적 import */
  importModule?: (href: string) => Promise<unknown>
  /** manifest.json 내용 (handler.js 의 정적 import). 있으면 파일을 읽지 않는다 (검증은 같다) */
  manifest?: BuildManifest
  /** manifest 의 모듈 경로 (.mext/ 기준, 예 "commands/greet.js") → import. 있는 경로는 importModule 대신 이것 */
  modules?: Readonly<Record<string, () => Promise<unknown>>>
}

const USAGE = "Usage: mext start [--stdio] [--port <n>] [--host <h>]  (node .mext/server.js, PORT · HOST environment variables)"

/** .mext/ 실행 (mext start · node .mext/server.js). 반환 = exit code */
export async function startFromBuild(dir: string | URL, options: StartOptions = {}): Promise<number> {
  const stderr = options.stderr ?? process.stderr
  const env = options.env ?? process.env
  const args = parseStartArgs(options.argv ?? [])
  if (typeof args === "string") {
    stderr.write(`error: ${args}\n${USAGE}\n`)
    return 2
  }
  // stdio: 사용자 코드 import 전부터 그 외 stdout 쓰기를 stderr 로 (mext dev --stdio 와 같음)
  const redirect = args.stdio ? redirectStdout() : undefined
  const { signal, dispose } = options.signal ? { signal: options.signal, dispose: () => {} } : processSignal()
  let started: StartedApp | undefined
  const report = (error: unknown): void => void stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`)
  try {
    const build = await loadBuild(dir)
    const onerror = (error: Error): void => void stderr.write(`mcp: ${error.message}\n`)
    if (args.stdio) {
      const principal = await resolveLocalPrincipal(build.config, "stdio")
      // onStart (§10) = stdin 읽기 전. onClose = 연결 cleanup 후
      started = await startApp(build.config, "stdio", report)
      const server = serveMcpStdio({
        registry: build.registry,
        instrumentation: build.instrumentation,
        manifestHash: build.manifest.manifestHash,
        principal,
        ...(started.app ? { app: started.app } : {}),
        ...(build.config.tools ? { tools: build.config.tools } : {}),
        ...mcpStdioDeclarations(build.config, env, build.manifest.projectVersion),
        stdout: redirect!.wire,
        onerror,
      })
      const onAbort = (): void => void server.close()
      if (signal.aborted) onAbort()
      signal.addEventListener("abort", onAbort, { once: true })
      await server.closed
      await started.close()
      // stdin EOF 뒤 상한 안에 끝나지 않은 요청 = exit 1 (spec §6 종료)
      return server.abortedOnEof > 0 ? 1 : 0
    }
    const port = args.port ?? envPort(env.PORT) ?? build.config.server?.port ?? DEFAULT_PORT
    const host = args.host ?? (env.HOST === undefined || env.HOST === "" ? undefined : env.HOST) ?? build.config.server?.host ?? DEFAULT_HOST
    const http = httpOptions(build, onerror, env)
    if (resolveSecret(build.config, env) === undefined) {
      stderr.write(
        `warning: no secret (mext.config.ts secret or ${SECRET_ENV}). ctx.ask retries after the first answer fail across instances and restarts\n`,
      )
    }
    const metaWarned = metaWarning(build.config.meta, http.auth !== undefined || (typeof build.config.api === "object" && build.config.api.auth !== undefined))
    if (metaWarned) stderr.write(metaWarned)
    // onStart (§10) = listen 전
    started = await startApp(build.config, "http", report)
    const server = await startMcpHttpServer({ ...withApp(http, started), server: { ...http.server, host, port } })
    stderr.write(`MCP server (Streamable HTTP) listening on ${server.url} (buildId ${build.manifest.buildId})\n`)
    await new Promise<void>((done) => {
      if (signal.aborted) return done()
      signal.addEventListener("abort", () => done(), { once: true })
    })
    await server.close()
    await started.close()
    return 0
  } catch (error) {
    await started?.close()
    // 시작 실패 = stdout 원복 (stdio 서버를 띄우기 전)
    redirect?.restore()
    stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  } finally {
    dispose()
  }
}

/**
 * handler.js 의 Web fetch handler ({ fetch(request) → Response }). 동기 반환.
 * D7: 초기화 (manifest 검증 · instrumentation register · config · Registry) = 첫 요청에서 1회 (memoized promise).
 * 초기화 실패 = 그 요청 500 + JSON-RPC 오류 (data.loadError), 다음 요청에서 재시도.
 * MCP 처리 (Origin · auth · 헤더 검증 · SSE progress · MRTR) = node 서버와 같은 createMcpFetchHandler
 */
export function createFetchHandler(dir: string | URL | undefined, options: LoadBuildOptions = {}): FetchHandler {
  const base = dir === undefined ? undefined : dirUrl(dir)
  const onerror = (error: Error): void => console.error(`mcp: ${error.message}`)
  let pending: Promise<McpFetchHandler> | undefined
  const init = (): Promise<McpFetchHandler> =>
    (pending ??= loadBuild(base, options)
      .then(async (build) => {
        // onStart (§10) = 초기화 안 (실패 = 이 요청 500, 다음 요청에서 재시도). onClose 없음 (플랫폼 종료 신호 없음)
        const started = await startApp(build.config, "http", (error) => onerror(error instanceof Error ? error : new Error(String(error))))
        return createMcpFetchHandler({ ...withApp(httpOptions(build, onerror), started), taskExecution: "waitUntil" })
      })
      .catch((error: unknown) => {
        pending = undefined
        throw error
      }))
  return {
    async fetch(request, ...rest) {
      let handler: McpFetchHandler
      try {
        handler = await init()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        onerror(error instanceof Error ? error : new Error(message))
        const body = { jsonrpc: "2.0", id: null, error: { code: -32_603, message: "Server failed to start", data: { loadError: message } } }
        return new Response(JSON.stringify(body), { status: 500, headers: { "Content-Type": "application/json" } })
      }
      const waitUntil = findWaitUntil(rest)
      return handler.fetch(request, waitUntil ? { waitUntil } : undefined)
    },
  }
}

/** fetch(request, ...rest) 의 rest 에서 waitUntil 함수를 가진 객체 (this 유지) */
function findWaitUntil(rest: readonly unknown[]): ((promise: Promise<unknown>) => void) | undefined {
  for (const value of rest) {
    const holder = value as { waitUntil?: unknown } | null
    if (typeof holder === "object" && holder !== null && typeof holder.waitUntil === "function") {
      const fn = holder.waitUntil as (promise: Promise<unknown>) => void
      return (promise) => fn.call(holder, promise)
    }
  }
  return undefined
}

/** .mext/manifest.json 읽기 + 검증 (없음 · schemaVersion · mextVersion 불일치 = 오류) */
export function readBuildManifest(dir: string | URL): BuildManifest {
  const base = dirUrl(dir)
  let text: string
  try {
    text = readFileSync(new URL("manifest.json", base), "utf8")
  } catch {
    throw new Error(`no build found in ${fileURLToPath(base)} (manifest.json missing). Run "mext build" first`)
  }
  return checkBuildManifest(JSON.parse(text) as BuildManifest, base)
}

/** schemaVersion · mextVersion 검증 (readBuildManifest · handler.js 의 정적 manifest 공통) */
function checkBuildManifest(manifest: BuildManifest, base: URL | undefined): BuildManifest {
  const where = base === undefined ? ".mext" : fileURLToPath(base)
  if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    throw new Error(
      `${where} was built with manifest schemaVersion ${String(manifest.schemaVersion)} (expected ${String(MANIFEST_SCHEMA_VERSION)}). Run "mext build" again`,
    )
  }
  if (manifest.mextVersion !== mextVersion()) {
    throw new Error(
      `${where} was built with @obov/mext ${manifest.mextVersion}, but ${mextVersion()} is installed. Run "mext build" again`,
    )
  }
  return manifest
}

/** manifest 검증 → instrumentation.js (register, 사용자 코드보다 먼저) → config.js → lazy Registry */
export async function loadBuild(dir: string | URL | undefined, options: LoadBuildOptions = {}): Promise<LoadedBuild> {
  const base = dir === undefined ? undefined : dirUrl(dir)
  const manifest = options.manifest ? checkBuildManifest(options.manifest, base) : readBuildManifest(requireBase(base))
  const load = moduleLoader(base, options)
  const instrumentation = await loadInstrumentation(
    manifest.instrumentation === undefined
      ? undefined
      : options.modules?.[manifest.instrumentation]
        ? ((await load(manifest.instrumentation)) as InstrumentationModule)
        : new URL(manifest.instrumentation, requireBase(base)),
  )
  const bundled =
    manifest.config === undefined
      ? {}
      : ((await load(manifest.config)) as { default: MextConfig }).default
  // mcp.icons = 빌드 때 인라인한 값 (번들 설정의 상대 경로는 .mext/ 에서 읽을 수 없다)
  const config: MextConfig = manifest.mcpIcons !== undefined ? { ...bundled, mcp: { ...bundled.mcp, icons: manifest.mcpIcons } } : bundled
  const registry = registryFromManifest(manifest, base, { ...options, config })
  const apiDocuments = manifest.api ? await readOpenApiDocuments(manifest, base, options) : undefined
  const apiVersionFiles = versionFilesFromManifest(manifest, load)
  return {
    manifest,
    config,
    registry,
    instrumentation,
    routes: routesFromManifest(manifest, base, options),
    ...(apiDocuments ? { apiDocuments } : {}),
    ...(apiVersionFiles.length > 0 ? { apiVersionFiles } : {}),
  }
}

/** manifest.versions → 변환 파일. 모듈 = load() 에서 1회 import (실패는 다음 호출에서 재시도) */
function versionFilesFromManifest(manifest: BuildManifest, load: ModuleLoader): VersionFileEntry[] {
  return (manifest.versions ?? []).map((f) => {
    let pending: Promise<VersionDefinition> | undefined
    const loadVersion = (): Promise<VersionDefinition> =>
      (pending ??= (async () => {
        const mod = (await load(f.module)) as { default?: unknown }
        if (!isVersionDefinition(mod.default)) throw new Error(`${f.module}: default export is not a defineVersion result`)
        return mod.default
      })().catch((error: unknown) => {
        pending = undefined
        throw error
      }))
    return {
      version: f.version,
      command: f.command,
      file: f.file,
      ...(f.http ? { http: Object.freeze({ ...f.http }) as VersionFileEntry["http"] } : {}),
      ...(f.inputSchema ? { inputSchema: f.inputSchema } : {}),
      ...(f.outputSchema ? { outputSchema: f.outputSchema } : {}),
      load: loadVersion,
    }
  })
}

/** 빌드한 OpenAPI 문서 (활성 버전). 계약 해시 = 문서의 x-mext.contract */
async function readOpenApiDocuments(manifest: BuildManifest, base: URL | undefined, options: LoadBuildOptions): Promise<OpenApiDocuments> {
  const out = new Map<string, OpenApiDocument>()
  for (const v of manifest.api!.versions) {
    if (v.status === "retired") continue
    const file = `${OPENAPI_DIR}/${v.version}.json`
    const injected = options.modules?.[file]
    // handler.js = JSON import (build 가 JSON.stringify(doc, null, 2) + 개행으로 쓴 파일 = 같은 바이트)
    const json = injected
      ? `${JSON.stringify(((await injected()) as { default: unknown }).default, null, 2)}\n`
      : readFileSync(new URL(file, requireBase(base)), "utf8")
    const contract = (JSON.parse(json) as { "x-mext"?: { contract?: string } })["x-mext"]?.contract ?? ""
    out.set(v.version, { version: v.version, json, contract })
  }
  return out
}

/** manifest.routes → RouteEntry. 405 = manifest 의 methods 만, 모듈 (routes[].module) 은 load() 에서 import */
export function routesFromManifest(manifest: BuildManifest, dir: string | URL | undefined, options: LoadBuildOptions = {}): RouteEntry[] {
  const load = moduleLoader(dir === undefined ? undefined : dirUrl(dir), options)
  return (manifest.routes ?? []).map((r) => ({
    path: r.path,
    file: r.file,
    methods: r.methods,
    load: async () => (await load(r.module)) as RouteModule,
  }))
}

/**
 * manifest → lazy Registry. 명령어 모듈 (manifest.commands[].module) · 자원 모듈 (resources[].module) ·
 * 프롬프트 모듈 (prompts[].module) 은 load() 에서 import
 */
export function registryFromManifest(
  manifest: BuildManifest,
  dir: string | URL | undefined,
  options: LoadBuildOptions & { config?: Pick<MextConfig, "feedback" | "mcp" | "cli" | "secret" | "state"> } = {},
): Registry {
  const base = dir === undefined ? undefined : dirUrl(dir)
  const load = moduleLoader(base, options)
  const resources = resourcesFromManifest(manifest, load)
  const prompts = promptsFromManifest(manifest, load)
  const feedback = options.config?.feedback
  const registry = createLazyRegistry({
    commands: manifest.commands.map((c) => ({
      id: c.id,
      command: c.module === FEEDBACK_MODULE && feedback && feedback !== true ? linked(metadataCommand(c), feedbackRuntimeFor(feedback, options.config?.secret ?? process.env.MEXT_SECRET)) : metadataCommand(c),
      aliases: c.aliases,
      ...(c.file !== undefined ? { file: c.file } : {}),
      inputSchema: c.inputSchema,
      ...(c.outputSchema !== undefined ? { outputSchema: c.outputSchema } : {}),
      ...(c.events !== undefined ? { eventSchemas: Object.freeze(c.events) } : {}),
      ...(c.ui !== undefined ? { ui: uiFromManifest(c.ui)! } : {}),
      ...(c.extensions !== undefined ? { extensions: c.extensions } : {}),
      ...(c.featureMeta !== undefined ? { featureMeta: c.featureMeta } : {}),
      ...(c.icons !== undefined ? { icons: Object.freeze(c.icons) } : {}),
      async load() {
        // 폴더 정책 (spec §4): 명령어 모듈과 함께 import 해 mext dev 와 같은 규칙으로 합친다
        const policies = await Promise.all(
          (c.policies ?? []).map(async (module) => {
            const mod = (await load(module)) as { default?: unknown } | undefined
            if (!isPolicy(mod?.default)) throw new Error(`${module}: default export is not a definePolicy result (command ${c.id})`)
            return mod.default
          }),
        )
        // 내장 명령어 (specs/feedback.md): 번들한 config 로 만든다 (모듈 파일 없음)
        if (c.module === FEEDBACK_MODULE) {
          const builtin = withFeedback([], options.config ?? {}).commands.find((b) => b.id === c.id)
          if (!builtin) throw new Error(`${c.id}: built-in feedback command needs mext.config.ts feedback (rebuild with the same config)`)
          return applyPolicies(builtin.command, policies)
        }
        const mod = (await load(c.module)) as { default?: unknown } | undefined
        if (!isCommand(mod?.default)) throw new Error(`${c.module}: default export is not a defineCommand result (command ${c.id})`)
        return applyPolicies(mod.default, policies)
      },
    })),
    namespaces: [
      ...(manifest.description !== undefined ? [{ id: "", description: manifest.description }] : []),
      ...manifest.namespaces,
    ],
  })
  const views = viewsFromManifest(manifest, base, options)
  return { ...registry, ...(resources ? { resources } : {}), ...(prompts ? { prompts } : {}), ...(views ? { views } : {}) }
}

/** 메타데이터 명령어에 feedback 영수증 · 힌트 연결 (specs/feedback.md §4) */
function linked(command: Command, runtime: FeedbackRuntime): Command {
  linkFeedbackRuntime(command, runtime)
  return command
}

/**
 * manifest commands[].ui.file → 화면 HTML (.mext/ui/ 파일, 첫 요청에서 읽고 보관). mext start · server.js · handler.js 는 화면을 번들하지 않는다 (specs/apps.md §9).
 * handler.js 모듈 표 (options.modules 의 "ui/<경로>.html" · ".html.map" = 문자열 default export) 우선, 없으면 폴더 URL 기준 파일 읽기.
 * 화면 제공 = 폴더 URL 이 있거나 모든 화면이 표에 있을 때 (specs/mext.md §10.1)
 */
function viewsFromManifest(manifest: BuildManifest, base: URL | undefined, options: LoadBuildOptions): UiViews | undefined {
  const files = new Map(manifest.commands.flatMap((c) => (c.ui?.file !== undefined ? [[c.id, c.ui.file] as const] : [])))
  if (files.size === 0) return undefined
  const modules = options.modules
  if (base === undefined && ![...files.values()].every((file) => modules?.[file] !== undefined)) return undefined
  /** 표의 텍스트 모듈 또는 폴더 URL 기준 파일. 둘 다 없음 = undefined */
  const readText = async (file: string): Promise<string | undefined> => {
    const injected = modules?.[file]
    if (injected) return ((await injected()) as { default: string }).default
    return base === undefined ? undefined : readFile(new URL(file, base), "utf8")
  }
  const cache = new Map<string, string>()
  const maps = new Map<string, string>()
  return {
    async html(id) {
      const file = files.get(id)
      if (file === undefined) return undefined
      let html = cache.get(id)
      if (html === undefined) cache.set(id, (html = (await readText(file))!))
      return html
    },
    // feedback view (specs/feedback.md §9.2): 포착기의 viewHash + .html.map (없음 = 해석 없음)
    async source(id) {
      const file = files.get(id)
      if (file === undefined) return undefined
      const viewHash = viewHashOf(await this.html(id) ?? "")
      if (viewHash === undefined) return undefined
      let map = maps.get(id)
      if (map === undefined) maps.set(id, (map = (await readText(`${file}.map`).catch(() => undefined)) ?? ""))
      return { viewHash, ...(map !== "" ? { map } : {}) }
    },
  }
}

/** manifest.prompts → lazy PromptSet. 없거나 비면 undefined (프롬프트 기능 없음) */
function promptsFromManifest(manifest: BuildManifest, load: ModuleLoader): PromptSet | undefined {
  if (!manifest.prompts || manifest.prompts.length === 0) return undefined
  return createLazyPromptSet(
    manifest.prompts.map(({ module, ...p }) => ({
      ...p,
      async load() {
        const mod = (await load(module)) as { default?: unknown } | undefined
        if (!isPrompt(mod?.default)) throw new Error(`${module}: default export is not a definePrompt result (prompt ${p.name})`)
        return mod.default
      },
    })),
  )
}

/** manifest.resources → lazy ResourceSet. 없거나 비면 undefined (자원 기능 없음) */
function resourcesFromManifest(manifest: BuildManifest, load: ModuleLoader): ResourceSet | undefined {
  if (!manifest.resources || manifest.resources.length === 0) return undefined
  return createLazyResourceSet(
    manifest.resources.map(({ module, ...r }) => ({
      ...r,
      async load() {
        const mod = (await load(module)) as { default?: unknown } | undefined
        if (!isResource(mod?.default) || mod.default.uri !== r.uri) {
          throw new Error(`${module}: default export is not the defineResource result for ${r.uri}`)
        }
        return mod.default
      },
    })),
  )
}

/**
 * manifest 메타데이터만 있는 Command (RegisteredCommand.command). input · execute 는 모듈 로드 전이라 접근 = 오류
 * (invoke 는 loadCommand 결과를 쓴다)
 */
function metadataCommand(c: BuildManifestCommand): Command {
  const parent = c.id.includes(".") ? c.id.slice(0, c.id.lastIndexOf(".") + 1) : ""
  const notLoaded = (): never => {
    throw new Error(`${c.id}: command module is not loaded (use loadCommand)`)
  }
  return Object.freeze({
    [COMMAND]: true as const,
    description: c.description,
    ...(c.title !== undefined ? { title: c.title } : {}),
    get input(): never {
      return notLoaded()
    },
    output: undefined,
    readOnly: c.readOnly,
    destructive: c.destructive,
    requiresConfirmation: c.requiresConfirmation,
    // 조건식 = 메타데이터 표시만 (describeCommand 가 "conditional" 로 싣는다). 판정은 로드한 모듈의 함수로
    ...(c.needsApproval === "conditional" ? { needsApproval: notLoaded } : {}),
    scopes: Object.freeze([...c.scopes]),
    examples: Object.freeze([...c.examples]) as Command["examples"],
    positional: Object.freeze([...c.positional]),
    aliases: Object.freeze(c.aliases.map((a) => (a.startsWith(parent) ? a.slice(parent.length) : a))),
    ...(c.task !== undefined ? { task: Object.freeze({ ttlMs: c.task.ttlMs }) } : {}),
    // expose 판정 = 모듈 import 전 (목록 · UNKNOWN_COMMAND 는 manifest 만으로)
    ...(c.expose !== undefined ? { expose: Object.freeze({ ...c.expose }) } : {}),
    // 별도 도구 (§12.2) = 도구 목록 · dispatcher 거부가 모듈 import 전 (manifest 만으로)
    ...(c.standalone === true ? { tool: "standalone" as const } : {}),
    // HTTP API 경로 표 · deprecated 표시 = 모듈 import 전 (manifest 만으로)
    ...(c.http !== undefined ? { http: c.http === false ? false : Object.freeze({ ...c.http, ...(c.http.errors ? { errors: Object.freeze({ ...c.http.errors }) } : {}) }) } : {}),
    ...(c.deprecated !== undefined ? { deprecated: Object.freeze({ ...c.deprecated }) } : {}),
    execute: notLoaded,
  })
}

/** startApp 결과의 app 으로 교체 (hook 없음 = config.app 그대로) */
function withApp(options: McpHttpOptions, started: StartedApp): McpHttpOptions {
  const { app: _app, ...rest } = options
  return started.app ? { ...rest, app: started.app } : rest
}

function httpOptions(
  build: LoadedBuild,
  onerror: (error: Error) => void,
  env: Record<string, string | undefined> = process.env,
): McpHttpOptions {
  const { config } = build
  return {
    registry: build.registry,
    instrumentation: build.instrumentation,
    manifestHash: build.manifest.manifestHash,
    ...(config.app ? { app: config.app } : {}),
    ...(config.auth ? { auth: config.auth } : {}),
    ...(config.tools ? { tools: config.tools } : {}),
    ...(config.oauth ? { oauth: config.oauth } : {}),
    ...(config.routes ? { routeDefaults: config.routes } : {}),
    ...(build.routes.length > 0 ? { routes: build.routes } : {}),
    ...(config.api !== undefined ? { api: config.api } : {}),
    ...(build.apiDocuments ? { apiDocuments: build.apiDocuments, apiTitle: openApiDocTitle(build.apiDocuments, build.manifest) } : {}),
    ...(build.apiVersionFiles ? { apiVersionFiles: build.apiVersionFiles } : {}),
    ...buildMeta(build, env),
    ...mcpDeclarations(config, env, build.manifest.projectVersion),
    server: httpServerOptions(config),
    onerror,
  }
}

/**
 * 루트 메타 (specs/http.md §9) = manifest.release (mext build 가 쓴 값) + 실행 환경 (MEXT_ENV · NODE_ENV).
 * release 없는 빌드 (meta 를 나중에 켬) = builtAt 없이 시작 시각
 */
function buildMeta(build: LoadedBuild, env: Record<string, string | undefined>): { meta?: MetaOptions } {
  const access = build.config.meta
  if (access !== "public" && access !== "auth") return {}
  const release = build.manifest.release ?? { builtAt: `${new Date().toISOString().slice(0, 19)}Z` }
  return { meta: { access, info: serverMeta(release, build.config.mcp?.name, env, false) } }
}

interface StartArgs {
  stdio: boolean
  port?: number
  host?: string
}

/** 반환 문자열 = 사용법 오류 */
export function parseStartArgs(argv: readonly string[]): StartArgs | string {
  const args: StartArgs = { stdio: false }
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!
    if (tok === "--stdio") {
      args.stdio = true
      continue
    }
    if (!tok.startsWith("--")) return `unexpected argument "${tok}"`
    const eq = tok.indexOf("=")
    const name = eq < 0 ? tok.slice(2) : tok.slice(2, eq)
    if (name !== "port" && name !== "host") return `unknown flag --${name}`
    const value = eq < 0 ? argv[++i] : tok.slice(eq + 1)
    if (value === undefined || value === "") return `--${name} requires a value`
    if (name === "port") {
      const port = Number(value)
      if (!isPort(port)) return "--port must be an integer between 0 and 65535"
      args.port = port
    } else args.host = value
  }
  if (args.stdio && (args.port !== undefined || args.host !== undefined)) return "--port and --host do not apply to --stdio"
  return args
}

function envPort(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined
  const port = Number(value)
  if (!isPort(port)) throw new Error(`PORT must be an integer between 0 and 65535 (got "${value}")`)
  return port
}

function isPort(n: number): boolean {
  return Number.isInteger(n) && n >= 0 && n <= 65_535
}

type ModuleLoader = (module: string) => Promise<unknown>

/** manifest 모듈 경로 (.mext/ 기준) → 모듈. options.modules (handler.js 정적 import 표) 우선, 없으면 base 기준 동적 import */
function moduleLoader(base: URL | undefined, options: LoadBuildOptions): ModuleLoader {
  const importModule = options.importModule ?? ((href: string) => import(href))
  return (module) => {
    const injected = options.modules?.[module]
    if (injected) return injected()
    return importModule(new URL(module, requireBase(base)).href)
  }
}

function requireBase(base: URL | undefined): URL {
  if (base === undefined) throw new Error(`no .mext folder URL (import.meta.url unavailable) and the file is not in the handler.js module map. Run "mext build" again`)
  return base
}

function dirUrl(dir: string | URL): URL {
  if (typeof dir !== "string") return dir.href.endsWith("/") ? dir : new URL(`${dir.href}/`)
  const abs = resolve(dir)
  return pathToFileURL(abs.endsWith(sep) ? abs : `${abs}${sep}`)
}

function processSignal(): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController()
  const abort = (): void => controller.abort(new AbortReason("shutdown"))
  process.once("SIGINT", abort)
  process.once("SIGTERM", abort)
  return {
    signal: controller.signal,
    dispose() {
      process.off("SIGINT", abort)
      process.off("SIGTERM", abort)
    },
  }
}

/** .mext/openapi/ 의 경로 (build.ts OPENAPI_DIR 과 같은 값. start 는 빌드 코드를 import 하지 않는다) */
const OPENAPI_DIR = "openapi"

/** docs 화면 제목 = current 문서의 info.title (빌드 시 정한 값) */
function openApiDocTitle(documents: OpenApiDocuments, manifest: BuildManifest): string {
  const doc = documents.get(manifest.api!.current)
  const title = doc ? (JSON.parse(doc.json) as { info?: { title?: unknown } }).info?.title : undefined
  return typeof title === "string" ? title : "mext"
}
