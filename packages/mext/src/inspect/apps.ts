import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { createRequire } from "node:module"
import type { AddressInfo } from "node:net"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { stripVTControlCharacters } from "node:util"
import { BUILD_DIR, requireRolldown, RolldownUnavailableError, type RolldownModule } from "../build.ts"
import { isRecord } from "../remote/client.ts"
import { cspProblems, type UiCsp } from "../ui.ts"
import { isViewTool } from "./app.ts"
import { permissionsAllow, sandboxDocument } from "./apps-sandbox.ts"
import type { Inspector } from "./inspector.ts"

/**
 * 웹 UI 의 Apps 패널 (specs/apps.md §10.1 ~ 10.2): 패널 스크립트 번들 · sandbox 서버 · 화면 CSP.
 * 패널 스크립트 = apps-panel.js (브라우저 원본, ui.html 처럼 빌드 단계 없음) + 도입 프로젝트에 설치된
 * @modelcontextprotocol/ext-apps/app-bridge 를 mext inspect ui 시작 때 rolldown 으로 묶는다 (mext 의존성 추가 없음, P10)
 */

/** 번들 결과를 남기는 곳 (프로젝트 기준) */
export const APPS_SCRIPT_FILE = `${BUILD_DIR}/inspect/apps.js`
export const APP_BRIDGE = "@modelcontextprotocol/ext-apps/app-bridge"
const EXT_APPS = "@modelcontextprotocol/ext-apps"

/** Apps 패널 상태. 대상에 화면 명령어가 없으면 패널 자체가 없다 (undefined) */
export type UiApps = { available: true; script: string; extAppsVersion?: string } | { available: false; reason: string }

/** ext-apps · rolldown 이 없거나 번들 실패 = 패널 비활성 이유 */
export class AppsUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "AppsUnavailableError"
  }
}

export interface PrepareAppsOptions {
  inspector: Inspector
  /** 도입 프로젝트 루트 (ext-apps · rolldown 해석 기준, .mext/inspect/apps.js) */
  cwd: string
  importRolldown?: () => Promise<RolldownModule>
}

/**
 * 대상에 화면 명령어 (_meta.ui) 가 있으면 패널 스크립트를 번들한다. 프로필마다 tools/list (MCP Apps 선언) 를 보고 하나라도 있으면 대상.
 * 없음 = undefined (페이지 · 포트 · 스크립트가 지금과 같다)
 */
export async function prepareApps(options: PrepareAppsOptions): Promise<UiApps | undefined> {
  if (!(await hasViews(options.inspector))) return undefined
  try {
    const rolldown = await requireRolldown(options.cwd, "The Apps panel of mext inspect ui", options.importRolldown)
    const { script, extAppsVersion } = await bundleAppsScript({ cwd: options.cwd, rolldown })
    const file = join(resolve(options.cwd), APPS_SCRIPT_FILE)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, script)
    return { available: true, script, ...(extAppsVersion !== undefined ? { extAppsVersion } : {}) }
  } catch (error) {
    if (error instanceof AppsUnavailableError || error instanceof RolldownUnavailableError) return { available: false, reason: error.message }
    throw error
  }
}

async function hasViews(inspector: Inspector): Promise<boolean> {
  for (const profile of inspector.profiles()) {
    if (!profile.available) continue
    try {
      if ((await inspector.apps(profile.name).tools()).some((tool) => isViewTool(tool) && (tool._meta!.ui as Record<string, unknown>).resourceUri !== undefined)) return true
    } catch {
      // 이 프로필로는 목록을 못 읽음 (401 · 연결) = 다음 프로필
    }
  }
  return false
}

/**
 * 패널 스크립트 번들 (결정적: 같은 입력 = 같은 바이트). ext-apps 해석 = 도입 프로젝트 기준, 그 안의 import (peer 포함) 는 ext-apps 기준.
 * ext-apps 없음 · 해석 못 한 import = AppsUnavailableError (설치 안내)
 */
export async function bundleAppsScript(options: { cwd: string; rolldown: RolldownModule }): Promise<{ script: string; extAppsVersion?: string }> {
  const cwd = resolve(options.cwd)
  const require = createRequire(join(cwd, "package.json"))
  let bridge: string
  try {
    bridge = require.resolve(APP_BRIDGE)
  } catch (error) {
    throw new AppsUnavailableError(`${EXT_APPS} is not installed in this project. Install it to preview views: npm install -D ${EXT_APPS}`, { cause: error })
  }
  const panel = fileURLToPath(new URL("./apps-panel.js", import.meta.url))
  const unresolved: string[] = []
  let output: Awaited<ReturnType<RolldownModule["build"]>>["output"]
  try {
    ;({ output } = await options.rolldown.build({
      cwd,
      input: { apps: panel },
      platform: "browser",
      write: false,
      logLevel: "warn",
      onLog: (_level: string, log: { code?: string; message: string }) => {
        if (log.code === "UNRESOLVED_IMPORT") unresolved.push(stripVTControlCharacters(log.message).split("\n")[0]!.trim())
      },
      plugins: [{ name: "mext-apps-bridge", resolveId: (source: string) => (source === APP_BRIDGE ? bridge : null) }],
      transform: { define: { "process.env.NODE_ENV": JSON.stringify("production") } },
      experimental: { attachDebugInfo: "none" },
      output: { format: "esm", codeSplitting: false, sourcemap: false, minify: true, comments: { legal: true, annotation: false, jsdoc: false } },
    }))
  } catch (error) {
    throw new AppsUnavailableError(`cannot bundle the Apps panel with ${EXT_APPS}: ${stripVTControlCharacters(error instanceof Error ? error.message : String(error))}`, { cause: error })
  }
  if (unresolved.length > 0) {
    throw new AppsUnavailableError(`cannot bundle the Apps panel: ${unresolved.join("; ")} (install ${EXT_APPS} and its peer dependencies in the project)`)
  }
  const chunk = output.find((o) => o.type === "chunk")
  if (!chunk || output.length !== 1) throw new AppsUnavailableError(`the Apps panel bundle emitted ${output.length} files (expected one script)`)
  return { script: chunk.code ?? "", ...versionOf(bridge) }
}

/** app-bridge 파일에서 올라가며 ext-apps 의 package.json version (exports 에 package.json 이 없다) */
function versionOf(file: string): { extAppsVersion?: string } {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown; version?: unknown }
      if (pkg.name === EXT_APPS) return typeof pkg.version === "string" ? { extAppsVersion: pkg.version } : {}
    } catch {
      // package.json 없음 = 위로
    }
  }
  return {}
}

/* ---------------------------------------------------------------- 화면 CSP (§10.5) */

const CSP_KEYS = ["connectDomains", "resourceDomains", "frameDomains", "baseUriDomains"] as const

/**
 * 화면 iframe 의 CSP = 자원 _meta.ui.csp 로 만든 값. 없음 = 사양 기본 (외부 자원 없음 · connect-src 'none').
 * 선언보다 넓히지 않는다: 형식이 틀린 origin 은 버린다 (cspProblems 와 같은 규칙)
 */
export function viewCsp(csp: unknown): string {
  const list = (key: (typeof CSP_KEYS)[number]): string[] => {
    const values = isRecord(csp) && Array.isArray(csp[key]) ? csp[key] : []
    return values.filter((v): v is string => typeof v === "string" && cspProblems({ [key]: [v] } satisfies UiCsp).length === 0)
  }
  const words = (...parts: (string | string[])[]): string => parts.flat().join(" ")
  const resources = list("resourceDomains")
  const or = (values: string[]): string => (values.length > 0 ? values.join(" ") : "'none'")
  return [
    "default-src 'none'",
    `script-src ${words("'unsafe-inline'", resources)}`,
    `style-src ${words("'unsafe-inline'", resources)}`,
    `img-src ${words("data:", "blob:", resources)}`,
    `font-src ${words("data:", resources)}`,
    `media-src ${words("data:", "blob:", resources)}`,
    `connect-src ${or(list("connectDomains"))}`,
    `frame-src ${or(list("frameDomains"))}`,
    `base-uri ${or(list("baseUriDomains"))}`,
    "object-src 'none'",
  ].join("; ")
}

/* ---------------------------------------------------------------- sandbox 서버 (§10.2) */

export interface SandboxServer {
  /** http://127.0.0.1:<port> (출처, 끝 / 없음) */
  origin: string
  port: number
  close(): Promise<void>
}

/**
 * sandbox 출처: GET / = proxy 문서 (CSP = ?csp= 의 화면 csp, frame-ancestors = 페이지 출처). 그 외 = 404.
 * 세션 토큰 · /api 없음 (화면 = 신뢰하지 않는 코드). Host 검사 = 페이지와 같다 (127.0.0.1 · localhost 의 이 포트만)
 */
export async function startSandboxServer(options: { port: number; pagePort: number; host: string }): Promise<SandboxServer> {
  const pages = [`http://${options.host}:${options.pagePort}`, `http://localhost:${options.pagePort}`]
  let port = 0
  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("cache-control", "no-store")
    res.setHeader("x-content-type-options", "nosniff")
    if (![`${options.host}:${port}`, `localhost:${port}`].includes(req.headers.host ?? "")) return text(res, 403, "Forbidden.")
    const url = new URL(req.url ?? "/", `http://${options.host}:${port}`)
    if (url.pathname !== "/" || (req.method !== "GET" && req.method !== "HEAD")) return text(res, 404, "Not found.")
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `${viewCsp(parseParam(url.searchParams.get("csp")))}; frame-ancestors ${pages.join(" ")}`,
      "referrer-policy": "no-referrer",
    })
    res.end(req.method === "HEAD" ? undefined : sandboxDocument(pages, permissionsAllow(parseParam(url.searchParams.get("permissions")))))
  }
  const server: Server = createServer(handle)
  await new Promise<void>((done, reject) => {
    server.once("error", reject)
    server.listen(options.port, options.host, () => {
      server.off("error", reject)
      done()
    })
  })
  port = (server.address() as AddressInfo).port
  return {
    origin: `http://${options.host}:${port}`,
    port,
    async close() {
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
    },
  }
}

/** ?csp= · ?permissions= = base64url JSON (페이지가 자원 _meta.ui.csp · permissions 를 그대로 싣는다). 읽을 수 없음 = 없음 (기본 CSP · allow 없음) */
function parseParam(value: string | null): unknown {
  if (!value) return undefined
  try {
    return JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown
  } catch {
    return undefined
  }
}

function text(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" })
  res.end(body)
}
