import { resolve } from "node:path"
import { AbortReason } from "../errors.ts"
import {
  httpServerOptions,
  isPluginOnlyProject,
  loadConfig,
  PLUGIN_ONLY_MESSAGE,
  mcpDeclarations,
  resolveCommandsDir,
  resolvePromptsDir,
  resolveResourcesDir,
  resolveRoutesDir,
  projectVersion,
  resolveSecret,
  SECRET_ENV,
  startApp,
  type StartedApp,
} from "../config.ts"
import { loadProjectInstrumentation } from "../instrumentation.ts"
import { DEFAULT_HOST, DEFAULT_PORT } from "../mcp/constants.ts"
import { startMcpHttpServer, type McpHttpServer } from "../mcp/http.ts"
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
import { parseStartArgs } from "../start.ts"
import { requireRolldown } from "../build.ts"
import { assertFeatureProject } from "../features.ts"
import { assertUiProject, uiProjectOptions, withViews } from "../ui.ts"
import { sourceUiViews } from "../ui-bundle.ts"
import { sourceStdio } from "./dev.ts"
import { table } from "./help.ts"
import type { CliIo } from "./io.ts"
import { EXIT, exitCodeOf, formatError } from "./output.ts"
import { feedbackViewCapture } from "../feedback.ts"

export const SERVE_PROG = "mext serve"

/**
 * mext serve [--stdio] [--port <n>] [--host <h>] (spec §10): 빌드 없이 소스로 운영 서버.
 * 시작 시 1회 = instrumentation register → mext.config.ts → commands/ · resources/ · prompts/ · routes/ (mext dev 의 서버 자식과 같은 로드).
 * 감시 · 재시작 · 감독 프로세스 · 잠금 · 감사 tap · 타입 생성 없음. 포트 · 호스트 · secret 경고 = mext start 와 같다.
 * stdio = mext dev --stdio 와 같은 코드. 종료 = io.signal (SIGINT) · SIGTERM → 서버 정리 후 exit 0
 */
export async function serveCommand(argv: readonly string[], io: CliIo): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.stdout.write(serveHelp())
    return EXIT.ok
  }
  const args = parseStartArgs(argv)
  if (typeof args === "string") {
    io.stderr.write(`error: ${args}\nRun "${SERVE_PROG} --help" for usage.\n`)
    return EXIT.usage
  }
  if (args.stdio) return sourceStdio(io, SERVE_PROG)

  const controller = new AbortController()
  const stop = (): void => controller.abort(new AbortReason("shutdown"))
  if (io.signal?.aborted) stop()
  io.signal?.addEventListener("abort", stop, { once: true })
  process.once("SIGTERM", stop)
  let server: McpHttpServer | undefined
  let started: StartedApp | undefined
  const report = (error: unknown): void => void io.stderr.write(`${SERVE_PROG}: ${error instanceof Error ? error.message : String(error)}\n`)
  try {
    // register() = 설정 · 명령어 import 전
    const instrumentation = await loadProjectInstrumentation(io.cwd)
    const config = await loadConfig(io.cwd)
    if (isPluginOnlyProject(io.cwd, config)) throw new Error(PLUGIN_ONLY_MESSAGE)
    const registry = withPrompts(
      withResources(await loadRegistry(resolveCommandsDir(io.cwd, config), config), await loadResourceSet(resolveResourcesDir(io.cwd, config))),
      await loadPromptSet(resolvePromptsDir(io.cwd, config)),
    )
    const routes = await loadRoutes(resolveRoutesDir(io.cwd, config), configReservedPaths(config.oauth))
    // HTTP API 검사 (specs/http.md §3.1 · §6.2). 빌드 오류와 같은 issue = 로드 오류
    const versionFiles = await loadVersionFiles(resolve(io.cwd, resolveApi(config.api)?.versionsDir ?? "versions"), registry, resolveApi(config.api))
    assertHttpPaths(registry, config.api, routes, versionFiles)
    // MCP Apps 화면 검사 (specs/apps.md §3 ~ §5) · 번들 (§9, 시작 시 1회). 빌드 오류와 같은 issue = 시작 실패
    const uiOptions = uiProjectOptions(io.cwd, resolveCommandsDir(io.cwd, config), config, registry)
    assertUiProject(registry, uiOptions)
    assertFeatureProject(registry, config, (line) => void io.stderr.write(`warning: ${line}\n`))
    const views = await sourceUiViews(registry, {
      ...uiOptions,
      mode: "eager",
      capture: feedbackViewCapture(config.feedback),
      importRolldown: () => requireRolldown(io.cwd, SERVE_PROG),
      warn: (line) => void io.stderr.write(`warning: ${line}\n`),
    })
    const port = args.port ?? envPort(io.env.PORT) ?? config.server?.port ?? DEFAULT_PORT
    const host = args.host ?? (io.env.HOST === undefined || io.env.HOST === "" ? undefined : io.env.HOST) ?? config.server?.host ?? DEFAULT_HOST
    if (resolveSecret(config, io.env) === undefined) {
      io.stderr.write(
        `warning: no secret (mext.config.ts secret or ${SECRET_ENV}). ctx.ask retries after the first answer fail across instances and restarts\n`,
      )
    }
    const meta = sourceMeta(io.cwd, config, io.env, false)
    const metaWarned = metaWarning(config.meta, config.auth !== undefined || resolveApi(config.api)?.auth !== undefined)
    if (metaWarned) io.stderr.write(metaWarned)
    // onStart (§10) = listen 전. hook 없음 = config.app 그대로 (첫 요청에서)
    started = await startApp(config, "http", report)
    server = await startMcpHttpServer({
      registry: withViews(registry, views),
      instrumentation,
      ...(started.app ? { app: started.app } : {}),
      ...(config.auth ? { auth: config.auth } : {}),
      ...(config.tools ? { tools: config.tools } : {}),
      ...(config.oauth ? { oauth: config.oauth } : {}),
      ...(config.routes ? { routeDefaults: config.routes } : {}),
      ...(routes.length > 0 ? { routes } : {}),
      ...(config.api !== undefined
        ? { api: config.api, apiTitle: openApiTitle(io.cwd, resolveApi(config.api)!, config.mcp?.name), apiVersionFiles: versionFiles }
        : {}),
      ...(meta ? { meta } : {}),
      ...mcpDeclarations(config, io.env, projectVersion(io.cwd)),
      server: { ...httpServerOptions(config), host, port },
      onerror: (error) => void io.stderr.write(`mcp: ${error.message}\n`),
    })
    io.stderr.write(`MCP server (Streamable HTTP) listening on ${server.url} (source, no file watching)\n`)
    await new Promise<void>((done) => {
      if (controller.signal.aborted) return done()
      controller.signal.addEventListener("abort", () => done(), { once: true })
    })
    await server.close()
    await started.close()
    return EXIT.ok
  } catch (error) {
    await server?.close().catch(() => {})
    await started?.close()
    io.stderr.write(formatError(error, SERVE_PROG))
    return exitCodeOf(error)
  } finally {
    io.signal?.removeEventListener("abort", stop)
    process.off("SIGTERM", stop)
  }
}

function envPort(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined
  const port = Number(value)
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error(`PORT must be an integer between 0 and 65535 (got "${value}")`)
  return port
}

export function serveHelp(): string {
  const lines = [
    "Production MCP server from source, without mext build. Loads commands/ once at start; no file watching.",
    "",
    "Usage:",
    `  ${SERVE_PROG} [--port <n>] [--host <h>]   Streamable HTTP (POST /mcp) · routes/`,
    `  ${SERVE_PROG} --stdio                     stdio`,
    "",
    "Flags:",
    ...table([
      ["--stdio", "Serve MCP over stdin/stdout"],
      ["--port <n>", "HTTP port (default: PORT, then mext.config.ts server.port, then 3100)"],
      ["--host <h>", "HTTP host (default: HOST, then mext.config.ts server.host, then 127.0.0.1)"],
    ]).map((l) => `  ${l}`),
    "",
    "Compared with:",
    ...table([
      ["mext dev", "source, file watching + restart, dev lock, audit tap, type generation"],
      ["mext serve", "source, loaded once (TypeScript run directly by Node.js / Bun), single process"],
      ["mext start", "build output (.mext/) only, commands imported on first call, no TypeScript"],
    ]).map((l) => `  ${l}`),
  ]
  return `${lines.join("\n")}\n`
}
