import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { MextApp } from "./command.ts"
import { isSegment } from "./ids.ts"
import type { OAuthResourceOptions } from "./mcp/http.ts"
import { localPrincipal, type Principal } from "./principal.ts"

/** mext.config.ts 의 default export */
export interface MextConfig {
  /** 명령어 폴더. 설정 파일 위치 (cwd) 기준. 기본 "commands" */
  commandsDir?: string
  /** ctx.app 팩토리. 실행 프로세스당 1회 */
  app?: () => MextApp | Promise<MextApp>
  /** HTTP 전용. 요청마다 Authorization 헤더로 주체 생성. 잘못된 토큰 = unauthenticated() throw */
  auth?: (req: { authorization: string | undefined }) => Principal | Promise<Principal>
  /** MCP 노출 방식. 기본 "execute" */
  tools?: "execute" | "split"
  server?: { host?: string; port?: number; allowedOrigins?: string[] }
  /** HTTP 전용. OAuth 보호 자원 메타데이터 (인가 서버 위치). mext login · MCP 클라이언트의 discovery */
  oauth?: OAuthResourceOptions
  /** 로컬 실행 (mext run · stdio) 주체. 기본 localPrincipal() */
  localPrincipal?: Principal | (() => Principal | Promise<Principal>)
  /** 고객 CLI (mext build → .mext/cli/). 없으면 고객 CLI 를 만들지 않는다 */
  cli?: CliConfig
}

/** mext.config.ts 의 cli (§5 고객 CLI 설정) */
export interface CliConfig {
  /** 실행 파일 이름 (kebab-case). 환경변수 접두 (MYAPP_TOKEN · MYAPP_URL) · 설정 폴더 (~/.config/<bin>) */
  bin: string
  /** 서버 MCP 엔드포인트 (http(s)). 실행 시 <BIN>_URL 환경변수가 있으면 그 값 */
  url: string
  /** npm 패키지 이름. 기본 = bin */
  packageName?: string
  /** 고객 CLI 버전 (--version · clientInfo). 기본 = 도입 프로젝트 package.json version */
  version?: string
  /** true = 번들 형태 (내장 manifest, 기본), false = 범용 형태 (help · 스키마를 서버에서 조회) */
  manifest?: boolean
}

export const CONFIG_FILE = "mext.config.ts"

const CONFIG_KEYS: readonly string[] = ["commandsDir", "app", "auth", "tools", "server", "oauth", "localPrincipal", "cli"]
const CLI_KEYS: readonly string[] = ["bin", "url", "packageName", "version", "manifest"]
/** 고객 CLI 의 내장 명령 (루트 세그먼트로 쓸 수 없음) */
export const CLI_BUILTIN_COMMANDS: readonly string[] = ["help", "login", "logout", "mcp"]

/** 타입 도우미. 값은 그대로 반환 */
export function defineConfig(config: MextConfig): MextConfig {
  return config
}

/** cwd 의 mext.config.ts 를 import. 없으면 {}. 형식이 틀리면 TypeError (모르는 키 포함) */
export async function loadConfig(cwd: string = process.cwd()): Promise<MextConfig> {
  const file = join(resolve(cwd), CONFIG_FILE)
  if (!existsSync(file)) return {}
  const mod = (await import(pathToFileURL(file).href)) as { default?: unknown }
  return validateConfig(mod.default)
}

/** commands/ 절대 경로 */
export function resolveCommandsDir(cwd: string, config: MextConfig): string {
  return resolve(cwd, config.commandsDir ?? "commands")
}

/** 로컬 실행 주체: config.localPrincipal (값 · 함수) 또는 localPrincipal() */
export async function resolveLocalPrincipal(config: MextConfig): Promise<Principal> {
  const p = config.localPrincipal
  if (p === undefined) return localPrincipal()
  return typeof p === "function" ? await p() : p
}

/** ctx.app: config.app() 또는 {} */
export async function createApp(config: MextConfig): Promise<MextApp> {
  return config.app ? await config.app() : ({} as MextApp)
}

function validateConfig(value: unknown): MextConfig {
  const fail = (message: string): never => {
    throw new TypeError(`${CONFIG_FILE}: ${message}`)
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail("default export must be an object (export default defineConfig({ ... }))")
  }
  const c = value as Record<string, unknown>
  const unknown = Object.keys(c).filter((k) => !CONFIG_KEYS.includes(k))
  if (unknown.length > 0) fail(`unknown key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`)
  if (c.commandsDir !== undefined && typeof c.commandsDir !== "string") fail("commandsDir must be a string")
  if (c.app !== undefined && typeof c.app !== "function") fail("app must be a function")
  if (c.auth !== undefined && typeof c.auth !== "function") fail("auth must be a function")
  if (c.tools !== undefined && c.tools !== "execute" && c.tools !== "split") fail('tools must be "execute" or "split"')
  if (c.server !== undefined && (typeof c.server !== "object" || c.server === null)) fail("server must be an object")
  if (c.oauth !== undefined) {
    const o = c.oauth as { authorizationServers?: unknown } | null
    if (typeof o !== "object" || o === null || !Array.isArray(o.authorizationServers) || o.authorizationServers.length === 0) {
      fail("oauth.authorizationServers must be a non-empty array of URLs")
    }
  }
  const lp = c.localPrincipal
  if (lp !== undefined && typeof lp !== "function" && !isPrincipal(lp)) {
    fail("localPrincipal must be a Principal ({ id, kind, scopes }) or a function")
  }
  if (c.cli !== undefined) validateCli(c.cli, fail)
  return c as MextConfig
}

function validateCli(value: unknown, fail: (message: string) => never): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("cli must be an object ({ bin, url })")
  const cli = value as Record<string, unknown>
  const unknown = Object.keys(cli).filter((k) => !CLI_KEYS.includes(k))
  if (unknown.length > 0) fail(`unknown cli key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`)
  if (typeof cli.bin !== "string" || !isSegment(cli.bin)) fail('cli.bin must be a kebab-case name (e.g. "myapp")')
  if (typeof cli.url !== "string" || !isHttpUrl(cli.url)) fail("cli.url must be an http(s) URL of the MCP endpoint")
  if (cli.packageName !== undefined && (typeof cli.packageName !== "string" || !NPM_NAME.test(cli.packageName))) {
    fail('cli.packageName must be an npm package name (e.g. "@example/myapp-cli")')
  }
  if (cli.version !== undefined && (typeof cli.version !== "string" || cli.version.trim() === "")) {
    fail("cli.version must be a non-empty string")
  }
  if (cli.manifest !== undefined && typeof cli.manifest !== "boolean") fail("cli.manifest must be a boolean")
}

/** npm 패키지 이름 (소문자 · scope 선택) */
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/

function isHttpUrl(value: string): boolean {
  if (!/^https?:\/\//i.test(value)) return false
  try {
    new URL(value)
    return true
  } catch {
    return false
  }
}

function isPrincipal(value: unknown): value is Principal {
  const p = value as Partial<Principal> | null
  return (
    typeof p === "object" &&
    p !== null &&
    typeof p.id === "string" &&
    (p.kind === "local" || p.kind === "token" || p.kind === "anonymous") &&
    Array.isArray(p.scopes)
  )
}
