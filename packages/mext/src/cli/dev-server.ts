/**
 * mext dev 의 서버 자식 프로세스 엔트리 (cli/dev.ts 가 fork). 직접 실행하지 않는다.
 * cwd 의 mext.config.ts · commands/ 를 로드해 127.0.0.1 임의 포트에서 MCP HTTP 처리기를 띄우고 IPC 로 보고한다.
 * 요청은 감독 프로세스 (부모) 가 받아 이 포트로 중계한다. 부모 IPC 가 끊기면 종료.
 */
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { relative, resolve } from "node:path"
import type { AuditEvent } from "../audit.ts"
import type { EventObservation } from "../events/observe.ts"
import { httpServerOptions, isPluginOnlyProject, loadConfig, PLUGIN_ONLY_MESSAGE, mcpDeclarations, projectVersion, resolveCommandsDir, resolvePromptsDir, resolveResourcesDir, resolveRoutesDir, startApp } from "../config.ts"
import { loadProjectInstrumentation } from "../instrumentation.ts"
import { createMcpHttpHandler } from "../mcp/http.ts"
import { loadPromptSet, withPrompts } from "../prompt.ts"
import { loadResourceSet, withResources } from "../resource.ts"
import { resolveApi } from "../http/config.ts"
import { metaWarning } from "../http/meta.ts"
import { openApiTitle } from "../http/openapi.ts"
import { sourceMeta } from "../http/release.ts"
import { assertHttpPaths } from "../http/paths.ts"
import { loadVersionFiles } from "../http/version.ts"
import { configReservedPaths } from "../oauth-metadata.ts"
import { loadRoutes } from "../route.ts"
import { loadRegistry } from "../scan.ts"
import { generateTypeFiles, projectTypeSources, resolveTypesPath, type TypesConfig } from "../typegen.ts"
import { requireRolldown } from "../build.ts"
import { assertFeatureProject } from "../features.ts"
import { assertUiProject, uiProjectOptions, withViews } from "../ui.ts"
import { sourceUiViews } from "../ui-bundle.ts"
import { tapAudit } from "./dev-tap.ts"
import { devFeedback, feedbackViewCapture } from "../feedback.ts"

/** 자식 → 부모 */
export type DevChildMessage =
  /** pluginOnly = plugin 전용 프로젝트 (specs/extensions.md §5.3): 첫 자식이면 mext dev 가 시작하지 않고 끝난다 */
  | { type: "error"; message: string; pluginOnly?: true }
  /** 감사 tap (spec §10): 호출 1건의 감사 이벤트 */
  | { type: "audit"; event: AuditEvent }
  /** 이벤트 tap (spec §10): 구독 · 전달 관측 레코드 1건 (§11.3 '관측') */
  | { type: "events"; record: EventObservation }
  /** 화면 번들 입력 파일 (절대 경로, specs/apps.md §9). 감시 대상 추가 */
  | { type: "watch"; files: string[] }
| {
      type: "config"
      commandsDir: string
      routesDir: string
      /** 감시 대상 (§10). resources/ · prompts/ */
      resourcesDir: string
      promptsDir: string
      /** api.versionsDir (변환 파일, specs/http.md §7). api 없음 = 기본 versions/ */
      versionsDir: string
      server: { host?: string; port?: number }
    }
  | { type: "ready"; port: number; commands: number }

/** 부모 → 자식. retire = 새 자식으로 교체됨 (listen 스트림을 닫고 진행 중 요청은 끝까지), shutdown = 종료 */
export type DevParentMessage = { type: "shutdown" } | { type: "retire" }

const send = (message: DevChildMessage): Promise<void> =>
  new Promise((resolve) => {
    if (!process.connected) return resolve()
    process.send!(message, undefined, {}, () => resolve())
  })

// 터미널 Ctrl-C 는 프로세스 그룹 전체에 간다. 종료는 부모가 정한다 (shutdown · IPC 끊김)
process.on("SIGINT", () => {})
process.on("disconnect", () => process.exit(0))

async function main(): Promise<void> {
  const cwd = process.cwd()
  // register() = 명령어 · config import 전
  const instrumentation = await loadProjectInstrumentation(cwd)
  const config = await loadConfig(cwd)
  if (isPluginOnlyProject(cwd, config)) {
    await send({ type: "error", message: PLUGIN_ONLY_MESSAGE, pluginOnly: true })
    process.exit(1)
  }
  const commandsDir = resolveCommandsDir(cwd, config)
  const routesDir = resolveRoutesDir(cwd, config)
  const resourcesDir = resolveResourcesDir(cwd, config)
  const promptsDir = resolvePromptsDir(cwd, config)
  await send({
    type: "config",
    commandsDir,
    routesDir,
    resourcesDir,
    promptsDir,
    versionsDir: resolve(cwd, resolveApi(config.api)?.versionsDir ?? "versions"),
    server: {
      ...(config.server?.host !== undefined ? { host: config.server.host } : {}),
      ...(config.server?.port !== undefined ? { port: config.server.port } : {}),
    },
  })
  const registry = withPrompts(
    withResources(await loadRegistry(commandsDir, devFeedback(config, cwd)), await loadResourceSet(resourcesDir)),
    await loadPromptSet(promptsDir),
  )
  const routes = await loadRoutes(routesDir, configReservedPaths(config.oauth))
  // HTTP API 검사 (specs/http.md §3.1 · §6.2). 빌드 오류와 같은 issue = 로드 오류
  const versionFiles = await loadVersionFiles(resolve(cwd, resolveApi(config.api)?.versionsDir ?? "versions"), registry, resolveApi(config.api))
  assertHttpPaths(registry, config.api, routes, versionFiles)
  // MCP Apps 화면 검사 (specs/apps.md §3 ~ §5). 빌드 오류와 같은 issue = 로드 오류
  const uiOptions = uiProjectOptions(cwd, commandsDir, config, registry)
  assertUiProject(registry, uiOptions)
  assertFeatureProject(registry, config, (line) => void process.stderr.write(`mext dev: warning: ${line}\n`))
  // 화면 번들 (§9): 첫 요청에서 번들 · 보관 (자식 교체 = 무효). 입력 파일 = 감독 프로세스 감시 대상
  const views = await sourceUiViews(registry, {
    ...uiOptions,
    mode: "lazy",
    capture: feedbackViewCapture(config.feedback),
    importRolldown: () => requireRolldown(cwd, "mext dev"),
    warn: (line) => void process.stderr.write(`mext dev: ${line}\n`),
    onInputs: (files) => void send({ type: "watch", files: [...files] }),
  })
  generateTypes(cwd, config.types, commandsDir, () => projectTypeSources({ cwd, config, registry, routes, versionFiles }))
  // 감사 tap: 모든 호출의 이벤트를 감독 프로세스로 (전달을 기다리지 않는다). 프로젝트 audit 설정의 동작은 그대로
  const tapped = tapAudit(withViews(registry, views), config.audit, (event) => {
    if (process.connected) process.send!({ type: "audit", event } satisfies DevChildMessage, undefined, {}, () => {})
  })
  const meta = sourceMeta(cwd, config, process.env, true)
  const metaWarned = metaWarning(config.meta, config.auth !== undefined || resolveApi(config.api)?.auth !== undefined)
  if (metaWarned) process.stderr.write(metaWarned)
  // onStart (§10) = ready 전 (실패 = 로드 오류). onClose = shutdown 의 서버 정리 후
  const started = await startApp(config, "http", (error) => void process.stderr.write(`mext dev: ${error instanceof Error ? error.message : String(error)}\n`))
  const listener = createMcpHttpHandler({
    registry: tapped.registry,
    instrumentation,
    ...(started.app ? { app: started.app } : {}),
    ...(config.auth ? { auth: config.auth } : {}),
    ...(config.tools ? { tools: config.tools } : {}),
    ...(config.oauth ? { oauth: config.oauth } : {}),
    ...(config.routes ? { routeDefaults: config.routes } : {}),
    ...(routes.length > 0 ? { routes } : {}),
    ...(config.api !== undefined
      ? { api: config.api, apiTitle: openApiTitle(cwd, resolveApi(config.api)!, config.mcp?.name), apiVersionFiles: versionFiles }
      : {}),
    ...(meta ? { meta } : {}),
    ...mcpDeclarations(config, process.env, projectVersion(cwd)),
    audit: tapped.audit,
    // 이벤트 tap: events.mcp 가 있을 때만 worker · 어댑터가 부른다. 전달을 기다리지 않는다
    eventsRuntime: {
      observe: (record) => {
        if (process.connected) process.send!({ type: "events", record } satisfies DevChildMessage, undefined, {}, () => {})
      },
    },
    server: httpServerOptions(config),
    onerror: (error) => process.stderr.write(`mcp: ${error.message}\n`),
  })
  const server = createServer(listener)
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject)
        resolve()
      })
    })
  } catch (error) {
    await started.close()
    throw error
  }
  process.on("message", (message: DevParentMessage) => {
    if (message?.type === "retire") void listener.closeSubscriptions()
    if (message?.type !== "shutdown") return
    void (async () => {
      await listener.close().catch(() => {})
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
      await started.close()
      process.exit(0)
    })()
  })
  await send({ type: "ready", port: (server.address() as AddressInfo).port, commands: registry.commands.size })
}

main().catch(async (error: unknown) => {
  await send({ type: "error", message: describeLoadError(error) })
  process.exit(1)
})

/** 명령어 타입 · 스키마 생성 (config.types, specs/client.md §4 · specs/http.md §10). 실패 = stderr 1줄 (서버는 계속) */
function generateTypes(cwd: string, types: TypesConfig | undefined, commandsDir: string, sources: () => ReturnType<typeof projectTypeSources>): void {
  if (resolveTypesPath(cwd, types) === undefined) return
  try {
    for (const result of generateTypeFiles(cwd, types, commandsDir, sources())) {
      if (result.changed) process.stderr.write(`mext dev: wrote ${relative(cwd, result.path) || result.path}
`)
    }
  } catch (error) {
    process.stderr.write(`mext dev: cannot write command types (${error instanceof Error ? error.message : String(error)})
`)
  }
}

/** SyntaxError 는 stack 첫 줄들에 파일 위치가 있다 (ESM 파싱 오류). 그 외는 message (MextBuildError = issue 목록) */
function describeLoadError(error: unknown): string {
  if (error instanceof SyntaxError && error.stack) {
    const at = error.stack.indexOf("\n    at ")
    return (at < 0 ? error.stack : error.stack.slice(0, at)).trim()
  }
  return error instanceof Error ? error.message : String(error)
}
