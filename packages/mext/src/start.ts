import { readFileSync } from "node:fs"
import { resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { resolveLocalPrincipal, type MextConfig } from "./config.ts"
import { MANIFEST_SCHEMA_VERSION, type BuildManifest } from "./manifest.ts"
import { startMcpHttpServer } from "./mcp/http.ts"
import { redirectStdout, serveMcpStdio } from "./mcp/stdio.ts"
import { createRegistry, type Registry } from "./registry.ts"
import { mextVersion } from "./version.ts"

/**
 * @obov/mext/start: .mext/ (mext build 산출) 실행 런타임.
 * 생성 파일 계약 (mext build 가 쓰는 server.js · handler.js, 바꾸면 기존 빌드가 깨진다):
 *   server.js   process.exitCode = await startFromBuild(new URL(".", import.meta.url), { argv: process.argv.slice(2), env: process.env })
 *   handler.js  export default createFetchHandler(new URL(".", import.meta.url))
 *
 * 현재 구현 (3단계) = 최소: 시작 시 명령어 모듈 전부 import. manifest 기반 lazy Registry · fetch handler 는 4단계 (mext start)
 */

export interface StartOptions {
  /** server.js 뒤 인자. "--stdio" = stdio, 없음 = Streamable HTTP */
  argv?: readonly string[]
  /** PORT · HOST. 기본 process.env */
  env?: Record<string, string | undefined>
  /** abort = 종료. 기본 SIGINT · SIGTERM */
  signal?: AbortSignal
  /** 기본 process.stderr */
  stderr?: { write(chunk: string): unknown }
}

export interface FetchHandler {
  fetch(request: Request): Promise<Response>
}

/** .mext/ 실행 (node .mext/server.js [--stdio]). 반환 = exit code */
export async function startFromBuild(dir: string | URL, options: StartOptions = {}): Promise<number> {
  const stderr = options.stderr ?? process.stderr
  const argv = options.argv ?? []
  const env = options.env ?? process.env
  const unexpected = argv.find((a) => a !== "--stdio")
  if (unexpected !== undefined) {
    stderr.write(`error: unexpected argument "${unexpected}"\nUsage: node .mext/server.js [--stdio]  (PORT · HOST environment variables)\n`)
    return 2
  }
  const stdio = argv.includes("--stdio")
  // stdio: 명령어 import 전부터 그 외 stdout 쓰기를 stderr 로 (mext dev --stdio 와 같음)
  const redirect = stdio ? redirectStdout() : undefined
  const { signal, dispose } = options.signal ? { signal: options.signal, dispose: () => {} } : processSignal()
  try {
    const { config, registry } = await loadBuild(dir)
    const onerror = (error: Error): void => void stderr.write(`mcp: ${error.message}\n`)
    if (stdio) {
      const server = serveMcpStdio({
        registry,
        principal: await resolveLocalPrincipal(config),
        ...(config.app ? { app: config.app } : {}),
        ...(config.tools ? { tools: config.tools } : {}),
        stdout: redirect!.wire,
        onerror,
      })
      const onAbort = (): void => void server.close()
      if (signal.aborted) onAbort()
      signal.addEventListener("abort", onAbort, { once: true })
      await server.closed
      return 0
    }
    const port = env.PORT === undefined || env.PORT === "" ? config.server?.port : Number(env.PORT)
    if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65_535)) {
      throw new Error(`PORT must be an integer between 0 and 65535 (got "${env.PORT}")`)
    }
    const host = env.HOST === undefined || env.HOST === "" ? config.server?.host : env.HOST
    const server = await startMcpHttpServer({
      registry,
      ...(config.app ? { app: config.app } : {}),
      ...(config.auth ? { auth: config.auth } : {}),
      ...(config.tools ? { tools: config.tools } : {}),
      ...(config.oauth ? { oauth: config.oauth } : {}),
      server: { ...config.server, ...(host !== undefined ? { host } : {}), ...(port !== undefined ? { port } : {}) },
      onerror,
    })
    stderr.write(`MCP server (Streamable HTTP) listening on ${server.url}\n`)
    await new Promise<void>((done) => {
      if (signal.aborted) return done()
      signal.addEventListener("abort", () => done(), { once: true })
    })
    await server.close()
    return 0
  } catch (error) {
    stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  } finally {
    dispose()
  }
}

/**
 * handler.js 의 Web fetch handler. 동기 반환, 초기화 시점은 런타임 몫 (D7, 4단계).
 * 3단계 = 자리만: 모든 요청에 501
 */
export function createFetchHandler(dir: string | URL): FetchHandler {
  const base = dirUrl(dir)
  return {
    async fetch(): Promise<Response> {
      const body = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32_603, message: `handler.js is not implemented yet (${fileURLToPath(base)}). Use node .mext/server.js` },
      }
      return new Response(JSON.stringify(body), { status: 501, headers: { "content-type": "application/json" } })
    },
  }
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
  const manifest = JSON.parse(text) as BuildManifest
  if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    throw new Error(
      `${fileURLToPath(base)} was built with manifest schemaVersion ${String(manifest.schemaVersion)} (expected ${MANIFEST_SCHEMA_VERSION}). Run "mext build" again`,
    )
  }
  if (manifest.mextVersion !== mextVersion()) {
    throw new Error(
      `${fileURLToPath(base)} was built with @obov/mext ${manifest.mextVersion}, but ${mextVersion()} is installed. Run "mext build" again`,
    )
  }
  return manifest
}

/** manifest + config.js + 명령어 모듈 전부 (3단계 최소 구현. 4단계 = lazy) */
async function loadBuild(dir: string | URL): Promise<{ manifest: BuildManifest; config: MextConfig; registry: Registry }> {
  const base = dirUrl(dir)
  const manifest = readBuildManifest(base)
  const config =
    manifest.config === undefined
      ? {}
      : ((await import(new URL(manifest.config, base).href)) as { default: MextConfig }).default
  const commands = await Promise.all(
    manifest.commands.map(async (c) => ({
      id: c.id,
      ...(c.file !== undefined ? { file: c.file } : {}),
      command: ((await import(new URL(c.module, base).href)) as { default: never }).default,
    })),
  )
  const registry = createRegistry({
    commands,
    namespaces: [
      ...(manifest.description !== undefined ? [{ id: "", description: manifest.description }] : []),
      ...manifest.namespaces,
    ],
  })
  return { manifest, config, registry }
}

function dirUrl(dir: string | URL): URL {
  if (typeof dir !== "string") return dir.href.endsWith("/") ? dir : new URL(`${dir.href}/`)
  const abs = resolve(dir)
  return pathToFileURL(abs.endsWith(sep) ? abs : `${abs}${sep}`)
}

function processSignal(): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController()
  const abort = (): void => controller.abort()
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
