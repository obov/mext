import { approvalConfigProblem, usesUrlApproval, type ApprovalConfig } from "./approval.ts"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { auditConfigProblem, type AuditConfig } from "./audit.ts"
import { eventsConfigProblem, type EventsConfig } from "./events.ts"
import { feedbackCommandId, feedbackConfigProblem, feedbackHint, feedbackSettings, type FeedbackConfig } from "./feedback.ts"
import type { CliErrorFormatter } from "./cli/output.ts"
import { featureCatalog } from "./catalog.ts"
import { serverFeatures, type Feature } from "./features.ts"
import type { SettingsDeclaration, SettingsInput } from "./settings.ts"
import { pluginConfigProblem, type PluginConfig } from "./plugin.ts"
import type { MextApp } from "./command.ts"
import { apiConfigProblem, metaProblem, type ApiConfig, type MetaAccess } from "./http/config.ts"
import { isSegment } from "./ids.ts"
import { iconsProblem, inlineIcons, type Icon } from "./icons.ts"
import type { TypesConfig } from "./typegen.ts"
import type { Transport } from "./instrumentation.ts"
import { allowedHostProblem, type AllowedHosts, type AllowedOrigins } from "./mcp/host.ts"
import { authorizationServerMetadataProblem } from "./oauth-metadata.ts"
import { normalizePublicUrl, publicUrlProblem } from "./public-url.ts"
import type { McpAuthContext, McpAuthRequest, OAuthResourceOptions } from "./mcp/http.ts"
import { assertCallerFields, callerFieldsProblem, localPrincipal, type Principal } from "./principal.ts"
import { routeOptionsProblem, type RouteOptions } from "./route.ts"
import { stateProblem, type MextState } from "./state.ts"
import { skillsConfigProblem, type SkillsConfig } from "./skills.ts"

/** mext.config.ts 의 default export */
export interface MextConfig {
  /**
   * 프로젝트 버전 (specs/mext.md §10 버전). 선택. cli.version · mcp.version · plugin.version 이 없을 때의 공통 기본값.
   * 없음 = 도입 프로젝트 package.json version
   */
  version?: string
  /** 명령어 폴더. 설정 파일 위치 (cwd) 기준. 기본 "commands" */
  commandsDir?: string
  /** MCP 자원 폴더 (§12.3). 설정 파일 위치 (cwd) 기준. 기본 "resources". 폴더 없음 = 자원 없음 */
  resourcesDir?: string
  /** MCP 프롬프트 폴더 (§12.3). 설정 파일 위치 (cwd) 기준. 기본 "prompts". 폴더 없음 = 프롬프트 없음 */
  promptsDir?: string
  /**
   * 명령어 타입 생성 파일 (specs/client.md §4). true = ./mext.gen.ts, 문자열 = 그 경로 (프로젝트 루트 기준).
   * 있으면 mext dev · mext build 가 생성한다. 없음 · false = 만들지 않는다 (mext types 는 설정 없이도 동작).
   * 객체 = { file, schemas }: schemas = 클라이언트 검사용 JSON Schema 파일 (specs/http.md §10)
   */
  types?: TypesConfig
  /** ctx.app 팩토리. 실행 프로세스당 1회 (onStart · onClose 없음 = 첫 요청에서, 있음 = 시작 시) */
  app?: () => MextApp | Promise<MextApp>
  /**
   * app 시작 hook (§10). 있으면 app 을 시작 시 만들고 요청을 받기 전 호출. 예외 = 시작 실패 (onClose 없음).
   * CLI 실행 (transport local) = 명령어 실행마다 핸들러 전
   */
  onStart?: (app: MextApp, info: AppLifecycleInfo) => void | Promise<void>
  /** app 종료 hook (§10). onStart 가 끝난 뒤 종료 전 1회, 서버 정리 후. 상한 5초 · 예외 = stderr 보고. handler.js = 호출 없음 */
  onClose?: (app: MextApp, info: AppLifecycleInfo) => void | Promise<void>
  /**
   * HTTP 전용. 요청마다 주체 생성. 잘못된 토큰 = unauthenticated() throw.
   * req = { authorization, headers, surface, client } (McpAuthRequest). client 는 자가 신고 값 (판정 근거 아님).
   * 두 번째 인자 { app } (McpAuthContext, 선택). app() = ctx.app 과 같은 인스턴스 (onStart 로 만든 DB 등) 를 돌려준다. 불투명 토큰 · 철회 목록 조회용.
   * 호출할 때만 app 을 만든다 (부르지 않으면 onStart 에 영향받지 않음). app · onStart 미설정 = undefined 로 resolve. api.auth · route export auth · 루트 메타도 같은 인자. 1인자 auth (req) => … 는 그대로 동작.
   * 반환 Principal 의 actor · surface 가 ctx.caller 의 행위자 · 논리 표면을 정한다 (spec §4)
   */
  auth?: (req: McpAuthRequest, ctx: McpAuthContext) => Principal | Promise<Principal>
  /** MCP 노출 방식. 기본 "execute". command = 명령어별 도구 (§12.2) */
  tools?: "execute" | "split" | "command"
  /**
   * HTTP 서버. maxBodyBytes = POST /mcp 본문 상한 (기본 4 MiB). routes/ 는 상한 없음 (route 의 export maxBodyBytes = true 가 이 값을 쓴다).
   * allowedOrigins · allowedHosts = 목록 또는 요청마다 부르는 판정 함수 (true 만 통과, §6 보안).
   * publicUrl = 이 서버의 공개 origin (https, loopback 만 http, path · query · fragment · userinfo 금지). OAuth resource · resource_metadata 가 쓴다. Host · Origin 판정에는 쓰지 않는다
   */
  server?: { host?: string; port?: number; allowedOrigins?: AllowedOrigins; allowedHosts?: AllowedHosts; maxBodyBytes?: number; publicUrl?: string }
  /** HTTP 전용. OAuth 보호 자원 메타데이터 (인가 서버 위치). mext login · MCP 클라이언트의 discovery */
  oauth?: OAuthResourceOptions
  /**
   * 로컬 실행 (mext run · 로컬 bin · stdio) 주체. 기본 localPrincipal().
   * 함수 인자 surface = 어댑터 기본 표면 (mext run · 로컬 bin = "cli", stdio = "stdio"): 표면별로 actor 를 다르게 정할 수 있다
   */
  localPrincipal?: Principal | ((req: LocalPrincipalRequest) => Principal | Promise<Principal>)
  /** 고객 CLI (mext build → .mext/cli/). 없으면 고객 CLI 를 만들지 않는다 */
  cli?: CliConfig
  /** MCP 서버 선언 (serverInfo.name · instructions · capabilities) · stdio 서버 발신 알림 (§6) */
  mcp?: McpConfig
  /**
   * 서버 비밀 (32바이트 이상). MRTR requestState 서명 키 (§12.1). 미지정 = MEXT_SECRET 환경변수, 둘 다 없으면 프로세스별 임의 키.
   * 다중 인스턴스 · 재시작을 넘는 ctx.ask 재시도에 필요
   */
  secret?: string
  /**
   * 도입 프로젝트가 주입하는 저장소 · 메시지 버스 (§12.1). 없으면 stateless.
   * 단일 프로세스 = memoryState(), 다중 인스턴스 = 도입 프로젝트가 구현한 { store, bus }
   */
  state?: MextState
  /** HTTP 경로 폴더 (§12.4). 설정 파일 위치 (cwd) 기준. 기본 "routes". 폴더 없음 = route 없음 */
  routesDir?: string
  /**
   * 모든 route 의 auth · origin · maxBodyBytes 기본값 (§12.4). route 모듈의 export 가 있으면 그 값 (false 포함).
   * 없음 = route 마다 export 로 켠다 (기본 = 인증 · Origin 검사 · 본문 상한 없음)
   */
  routes?: RouteOptions
  /**
   * 감사 (§11.1). sink = 변경 명령어 호출 1건마다 AuditEvent 1건 (모든 어댑터). 없으면 감사 없음.
   * mext 는 저장소에 의존하지 않는다: 저장 · 조회는 sink 가 한다
   */
  audit?: AuditConfig
  /**
   * 이벤트 (§11.2). sink = 명령어가 ctx.emit 으로 낸 이벤트 1건마다 (성공한 호출만, 모든 어댑터). 1회 전달.
   * webhookSink({ url, secret }) = Standard Webhooks 서명 POST. mcp = MCP Events 노출 (§11.3: store · 재시도 · 전달 worker)
   */
  events?: EventsConfig
  /**
   * 에이전트 개선 요청 (specs/feedback.md). 있으면 내장 명령어 <namespace>.send (기본 feedback.send) 를 만든다.
   * sink = 보고 1건 전달 (메일 · issue · DB · 전화 …). 없으면 기능 없음 (지금과 같은 동작)
   */
  feedback?: FeedbackConfig | true
  /**
   * 승인의 표면별 확인 방식 (§4 승인). 없으면 모든 표면 ask (ctx.ask 확인 = requiresConfirmation 의 기존 동작).
   * surfaces: { web: "client" } = web 표면은 클라이언트가 확인받고 요청에 확인 표시를 싣는다
   */
  approval?: ApprovalConfig
  /**
   * 버전 있는 HTTP API (specs/http.md). 없음 = HTTP API 없음 (기본). true = { versions: { v1: { status: "current" } } }.
   * /mcp · stdio · CLI 는 그대로
   */
  api?: ApiConfig
  /** 루트 메타 (GET / · /.well-known/mext) · /health 공개 범위 (specs/http.md §9). 기본 false = 없음 */
  meta?: MetaAccess
  /** 클라이언트 plugin 묶음 (mext build --target, specs/extensions.md §2.2). 없음 = target 없음 */
  plugin?: PluginConfig
  /** 프로젝트 기능 (defineFeature 결과, specs/extensions.md §2.3). 내장 카탈로그에 더한다 */
  features?: readonly Feature[]
  /** skills/ 묶음 규칙 (specs/extensions.md §2.5). exclude = 기본 제외 목록에 더하는 패턴 */
  skills?: SkillsConfig
}

/** onStart · onClose 의 두 번째 인자 */
export interface AppLifecycleInfo {
  /** http = dev · serve · start · server.js · handler.js, stdio = --stdio · <bin> mcp serve, local = mext run · 로컬 bin · 코드로 조립한 CLI */
  transport: Transport
}

/** localPrincipal 함수의 인자 */
export interface LocalPrincipalRequest {
  /** 어댑터 기본 표면. mext run · 로컬 bin = "cli", stdio (mext dev --stdio · mext start --stdio · <bin> mcp serve) = "stdio" */
  surface: "cli" | "stdio"
}

/** mext.config.ts 의 mcp (§6 서버 선언 · 서버 발신 알림) */
export interface McpConfig {
  /** serverInfo.name. 기본 "mext" */
  name?: string
  /** serverInfo.version. 기본 = 최상위 version > 도입 프로젝트 package.json version > mext 버전 (specs/mext.md §10 버전) */
  version?: string
  /** initialize · server/discover 결과 instructions */
  instructions?: string
  /** serverInfo.icons (MCP Icon, spec §4 아이콘). 상대 경로 = 프로젝트 루트 기준, loadConfig 가 data: URI 로 인라인 */
  icons?: readonly Icon[]
  /** 서버 capabilities 에 병합. experimental 만 (예: { experimental: { "claude/channel": {} } }) */
  capabilities?: McpCapabilities
  /** 서버가 처리하는 기능 (scope server, specs/extensions.md §2.4). 예 { "com.openai": { settings } } */
  extensions?: McpExtensions
  /**
   * stdio 전용. 연결 하나에 1회 (2025 = notifications/initialized 후, 2026-07-28 = 연결 직후).
   * 반환 함수 = 연결 종료 시 cleanup. HTTP 는 stateless 라 호출하지 않는다
   */
  onConnect?: McpConnectHandler
  /**
   * stdio 프로토콜. auto = 2026-07-28 · 2025 모두, legacy = 2025 만 (server/discover 거부).
   * Claude Code channel 은 2025 연결에서만 알림을 전달. 기본 = experimental["claude/channel"] 선언 시 legacy, 그 외 auto
   */
  stdioEra?: "auto" | "legacy"
}

export interface McpCapabilities {
  experimental?: Record<string, object>
}

/** mcp.extensions: namespace → key → 값 (scope server 기능). 내장 기능 = 값 타입 */
export interface McpExtensions {
  "com.openai"?: { settings?: SettingsInput; [key: string]: unknown }
  [namespace: string]: Record<string, unknown> | undefined
}

/** mcp.extensions 정규형의 서버 출력 (mcpDeclarations → 서버). capabilities = capabilities.extensions 에 병합 */
export interface McpServerExtensions {
  capabilities: Record<string, Record<string, unknown>>
  settings?: SettingsDeclaration
}

/** stdio 연결. notify = 요청과 무관한 서버 발신 알림 */
export interface McpConnection {
  /** 협상된 프로토콜 era */
  readonly era: "legacy" | "modern"
  /** 연결 종료 후 호출 = reject */
  notify(method: string, params?: Record<string, unknown>): Promise<void>
  /**
   * 클라이언트 발신 알림 수신 (예: notifications/claude/channel/permission_request).
   * SDK 가 처리하는 사양 알림 (initialized · cancelled 등) 은 대상 아님. 같은 method 재등록 = 교체. 반환 = 해제
   */
  onNotification(method: string, handler: (params: Record<string, unknown>) => void | Promise<void>): () => void
}

export type McpConnectHandler = (
  conn: McpConnection,
) => void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>

/** mext.config.ts 의 cli (§5 고객 CLI 설정) */
export interface CliConfig {
  /** 실행 파일 이름 (kebab-case). 환경변수 접두 (MYAPP_TOKEN · MYAPP_URL) · 설정 폴더 (~/.config/<bin>) */
  bin: string
  /** 서버 MCP 엔드포인트 (http(s)). 실행 시 <BIN>_URL 환경변수가 있으면 그 값. local 이면 없음 */
  url?: string
  /** npm 패키지 이름. 기본 = bin */
  packageName?: string
  /** 고객 CLI 버전 (--version · clientInfo). 기본 = 도입 프로젝트 package.json version */
  version?: string
  /** true = 번들 형태 (내장 manifest, 기본), false = 범용 형태 (help · 스키마를 서버에서 조회) */
  manifest?: boolean
  /**
   * 오류 출력 · exit code 커스텀 모듈 (도입 프로젝트 루트 기준 경로). default export = CliErrorFormatter.
   * 고객 CLI bin.js 에 번들, mext run (로컬) 이 import. @obov/mext 는 타입만 import (값 import = 번들 포함)
   */
  errors?: string
  /**
   * true = 로컬 bin (§5). mext build → .mext/bin.js (핸들러를 사용자 PC 에서 실행, .mext/cli/ 없음).
   * 도입 프로젝트 package.json bin { "<bin>": ".mext/bin.js" }. url · packageName · manifest 와 함께 쓸 수 없음
   */
  local?: boolean
}

export const CONFIG_FILE = "mext.config.ts"

const CONFIG_KEYS: readonly string[] = ["version", "commandsDir", "app", "onStart", "onClose", "auth", "tools", "server", "oauth", "localPrincipal", "cli", "mcp", "secret", "state", "resourcesDir", "routesDir", "routes", "promptsDir", "audit", "events", "feedback", "approval", "types", "api", "meta", "plugin", "features", "skills"]

/** secret 최소 길이 (바이트, HMAC-SHA256 키) */
export const SECRET_MIN_BYTES = 32
/** secret 환경변수 */
export const SECRET_ENV = "MEXT_SECRET"
const MCP_KEYS: readonly string[] = ["name", "version", "instructions", "capabilities", "extensions", "icons", "onConnect", "stdioEra"]
const CLI_KEYS: readonly string[] = ["bin", "url", "packageName", "version", "manifest", "errors", "local"]
/** 고객 CLI 의 내장 명령 (루트 세그먼트로 쓸 수 없음) */
export const CLI_BUILTIN_COMMANDS: readonly string[] = ["help", "login", "logout", "mcp"]
/** 로컬 bin (cli.local) 의 내장 명령 */
export const LOCAL_BIN_BUILTIN_COMMANDS: readonly string[] = ["help", "mcp"]

/** 타입 도우미. 값은 그대로 반환 */
export function defineConfig(config: MextConfig): MextConfig {
  return config
}

/** cwd 의 mext.config.ts 를 import. 없으면 {}. 형식이 틀리면 TypeError (모르는 키 포함) */
export async function loadConfig(cwd: string = process.cwd()): Promise<MextConfig> {
  const file = join(resolve(cwd), CONFIG_FILE)
  if (!existsSync(file)) return {}
  const mod = (await import(pathToFileURL(file).href)) as { default?: unknown }
  const config = validateConfig(mod.default)
  if (config.mcp?.icons === undefined) return config
  // mcp.icons 상대 경로 = 프로젝트 루트 기준 인라인 (spec §4 아이콘). 파일 없음 · 상한 = 설정 오류
  const { icons, problems } = inlineIcons(config.mcp.icons, resolve(cwd), "mcp.icons")
  if (problems.length > 0) throw new TypeError(`${CONFIG_FILE}: ${problems[0]}`)
  return { ...config, mcp: { ...config.mcp, icons } }
}

/** commands/ 절대 경로 */
export function resolveCommandsDir(cwd: string, config: MextConfig): string {
  return resolve(cwd, config.commandsDir ?? "commands")
}

/**
 * plugin 전용 프로젝트 (specs/extensions.md §5.3): plugin 설정 있음 · commandsDir · resourcesDir · promptsDir · routesDir 폴더 없음 ·
 * cli · api 설정 없음. 서버 산출물 · 서버 실행이 없는 프로젝트
 */
export function isPluginOnlyProject(cwd: string, config: MextConfig): boolean {
  if (config.plugin === undefined || config.cli !== undefined || config.api !== undefined) return false
  return [resolveCommandsDir, resolveResourcesDir, resolvePromptsDir, resolveRoutesDir].every((dir) => !existsSync(dir(cwd, config)))
}

/** plugin 전용 프로젝트에서 서버 명령 (mext dev · serve) 이 내는 안내 (specs/extensions.md §5.3) */
export const PLUGIN_ONLY_MESSAGE = "no commands/: this project only builds plugin bundles (mext build --target all · mext test --target all)"

/** resources/ 절대 경로 */
export function resolveResourcesDir(cwd: string, config: MextConfig): string {
  return resolve(cwd, config.resourcesDir ?? "resources")
}

/** prompts/ 절대 경로 */
export function resolvePromptsDir(cwd: string, config: MextConfig): string {
  return resolve(cwd, config.promptsDir ?? "prompts")
}

/** routes/ 절대 경로 */
export function resolveRoutesDir(cwd: string, config: MextConfig): string {
  return resolve(cwd, config.routesDir ?? "routes")
}

/**
 * 로컬 실행 주체: config.localPrincipal (값 · 함수) 또는 localPrincipal().
 * surface = 어댑터 기본 표면 (함수 인자). 함수 결과의 actor · surface 형식 오류 = TypeError
 */
export async function resolveLocalPrincipal(config: MextConfig, surface: LocalPrincipalRequest["surface"] = "cli"): Promise<Principal> {
  const p = config.localPrincipal
  if (p === undefined) return localPrincipal()
  if (typeof p !== "function") return p
  const principal = await p({ surface })
  assertCallerFields(principal, "localPrincipal")
  return principal
}

/**
 * 서버 비밀: config.secret > MEXT_SECRET > undefined (프로세스별 임의 키).
 * 환경변수 값이 짧으면 TypeError (config.secret 은 설정 로드 시 검사)
 */
export function resolveSecret(config: MextConfig, env: Record<string, string | undefined> = process.env): string | undefined {
  if (config.secret !== undefined) return config.secret
  const value = env[SECRET_ENV]
  if (value === undefined || value === "") return undefined
  if (Buffer.byteLength(value) < SECRET_MIN_BYTES) throw new TypeError(`${SECRET_ENV} must be at least ${SECRET_MIN_BYTES} bytes`)
  return value
}

/** instructions + feedback 안내 1줄 (specs/feedback.md §4 hints.instructions). 둘 다 없음 = {} */
function withFeedbackInstructions(instructions: string | undefined, value: FeedbackConfig | true | undefined): { instructions?: string } {
  const feedback = value === undefined ? undefined : feedbackSettings(value)
  const hint = feedback !== undefined && feedback.hints?.instructions !== false ? feedbackHint(feedbackCommandId(feedback)) : undefined
  if (hint === undefined) return instructions !== undefined ? { instructions } : {}
  return { instructions: instructions !== undefined && instructions !== "" ? `${instructions}\n\n${hint}` : hint }
}

/** 서버 선언 (모든 transport): config.mcp 의 name · instructions · capabilities + secret (requestStateKey) + state + audit. onConnect 는 stdio 만 따로 */
export function mcpDeclarations(
  config: MextConfig,
  env: Record<string, string | undefined> = process.env,
  project?: string,
): {
  name?: string
  version?: string
  instructions?: string
  capabilities?: McpCapabilities
  extensions?: McpServerExtensions
  icons?: readonly Icon[]
  requestStateKey?: string
  state?: MextState
  audit?: AuditConfig
  events?: EventsConfig
  approval?: ApprovalConfig
} {
  const mcp = config.mcp
  const secret = resolveSecret(config, env)
  const extensions = mcpServerExtensions(config)
  return {
    ...(extensions !== undefined ? { extensions } : {}),
    ...(mcp?.name !== undefined ? { name: mcp.name } : {}),
    ...withVersion(mcpVersion(config, project)),
    ...withFeedbackInstructions(mcp?.instructions, config.feedback),
    ...(mcp?.capabilities !== undefined ? { capabilities: mcp.capabilities } : {}),
    ...(mcp?.icons !== undefined ? { icons: mcp.icons } : {}),
    ...(secret !== undefined ? { requestStateKey: secret } : {}),
    ...(config.state !== undefined ? { state: config.state } : {}),
    ...(config.audit !== undefined ? { audit: config.audit } : {}),
    ...(config.events !== undefined ? { events: config.events } : {}),
    ...(config.approval !== undefined ? { approval: config.approval } : {}),
  }
}

/**
 * mcp.extensions → 서버 출력 (specs/extensions.md §2.4). 없음 = undefined.
 * 문제 = TypeError (loadConfig 가 먼저 검사한다. mext start 의 묶인 config 는 여기서)
 */
export function mcpServerExtensions(config: MextConfig): McpServerExtensions | undefined {
  if (config.mcp?.extensions === undefined) return undefined
  const { problems, values, capabilities } = serverFeatures(config.mcp.extensions, featureCatalog(config.features ?? []))
  if (problems.length > 0) throw new TypeError(`${CONFIG_FILE}: ${problems.join("; ")}`)
  const settings = values["com.openai"]?.settings as SettingsDeclaration | undefined
  if (Object.keys(capabilities).length === 0 && settings === undefined) return undefined
  return { capabilities, ...(settings !== undefined ? { settings } : {}) }
}

/** HTTP 처리기의 server 옵션 (host · port 제외): allowedOrigins · allowedHosts · maxBodyBytes · publicUrl (정규화된 origin) */
export function httpServerOptions(config: MextConfig): { allowedOrigins?: AllowedOrigins; allowedHosts?: AllowedHosts; maxBodyBytes?: number; publicUrl?: string } {
  const server = config.server
  return {
    ...(server?.allowedOrigins ? { allowedOrigins: server.allowedOrigins } : {}),
    ...(server?.allowedHosts ? { allowedHosts: server.allowedHosts } : {}),
    ...(server?.maxBodyBytes !== undefined ? { maxBodyBytes: server.maxBodyBytes } : {}),
    ...(server?.publicUrl !== undefined ? { publicUrl: normalizePublicUrl(server.publicUrl) } : {}),
  }
}

/** 요청 없는 실행 (stdio · 로컬 CLI) 의 ctx.publicUrl = server.publicUrl (정규화된 origin). 설정 없음 = 생략 */
export function localPublicUrl(config: MextConfig): { publicUrl?: string } {
  const publicUrl = config.server?.publicUrl
  return publicUrl !== undefined ? { publicUrl: normalizePublicUrl(publicUrl) } : {}
}

/** stdio 옵션 = 선언 + onConnect */
export function mcpStdioDeclarations(
  config: MextConfig,
  env: Record<string, string | undefined> = process.env,
  project?: string,
): ReturnType<typeof mcpDeclarations> & { onConnect?: McpConnectHandler; era?: "auto" | "legacy"; publicUrl?: string } {
  return {
    ...mcpDeclarations(config, env, project),
    ...localPublicUrl(config),
    ...(config.mcp?.onConnect ? { onConnect: config.mcp.onConnect } : {}),
    ...(config.mcp?.stdioEra ? { era: config.mcp.stdioEra } : {}),
  }
}

/* 버전 (specs/mext.md §10 버전): 산출물별 값 > 최상위 version > 도입 프로젝트 package.json version (project) */

/** 도입 프로젝트 package.json version. 없음 · 빈 문자열 · 읽기 실패 = undefined */
export function projectVersion(cwd: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { version?: unknown }
    return typeof pkg.version === "string" && pkg.version !== "" ? pkg.version : undefined
  } catch {
    return undefined
  }
}

/** 고객 CLI · 로컬 bin 버전. 모두 없음 = "0.0.0" */
export function cliVersion(config: MextConfig, project: string | undefined): string {
  return config.cli?.version ?? config.version ?? project ?? "0.0.0"
}

/** serverInfo.version. 없음 = undefined (서버 기본 = mext 버전) */
export function mcpVersion(config: MextConfig, project: string | undefined): string | undefined {
  return config.mcp?.version ?? config.version ?? project
}

/** plugin 설정에 버전을 채운 값 (plugin.version > version > project). plugin 없음 = undefined */
export function pluginWithVersion(config: MextConfig, project: string | undefined): PluginConfig | undefined {
  const plugin = config.plugin
  if (plugin === undefined) return undefined
  const version = plugin.version ?? config.version ?? project
  return version === undefined || version === plugin.version ? plugin : { ...plugin, version }
}

function withVersion(version: string | undefined): { version?: string } {
  return version !== undefined ? { version } : {}
}

/** cli.errors 절대 경로 (없으면 undefined) */
export function resolveCliErrorsPath(cwd: string, config: MextConfig): string | undefined {
  return config.cli?.errors === undefined ? undefined : resolve(cwd, config.cli.errors)
}

/** cli.errors 모듈의 default export (함수). 파일 없음 · default 가 함수 아님 = TypeError */
export async function loadCliErrorFormatter(cwd: string, config: MextConfig): Promise<CliErrorFormatter | undefined> {
  const file = resolveCliErrorsPath(cwd, config)
  if (file === undefined) return undefined
  if (!existsSync(file)) throw new TypeError(`${CONFIG_FILE}: cli.errors file not found: ${config.cli!.errors}`)
  const mod = (await import(pathToFileURL(file).href)) as { default?: unknown }
  if (typeof mod.default !== "function") throw new TypeError(`${config.cli!.errors}: default export must be a function (CliErrorFormatter)`)
  return mod.default as CliErrorFormatter
}

/** ctx.app: config.app() 또는 {} */
export async function createApp(config: MextConfig): Promise<MextApp> {
  return config.app ? await config.app() : ({} as MextApp)
}

/** onClose 대기 상한 (ms). 넘으면 보고 후 종료 진행 */
export const APP_CLOSE_TIMEOUT_MS = 5_000

/** startApp 결과. app = 어댑터의 app 옵션 (없음 = ctx.app {}), close = onClose 1회 (거부하지 않는다) */
export interface StartedApp {
  app?: () => MextApp | Promise<MextApp>
  close(): Promise<void>
}

/**
 * app 시작 (§10). onStart · onClose 없음 = config.app 그대로 (첫 요청에서 1회) · close no-op.
 * 있음 = app() → onStart(app, info) 후 그 인스턴스 고정. app() · onStart 예외 = reject (onClose 없음).
 * close = onClose(app, info) 1회, 상한 APP_CLOSE_TIMEOUT_MS, 예외 · 시간 초과 = report
 */
export async function startApp(config: MextConfig, transport: Transport, report: (error: unknown) => void): Promise<StartedApp> {
  if (!config.onStart && !config.onClose) return { ...(config.app ? { app: config.app } : {}), close: async () => {} }
  const info: AppLifecycleInfo = { transport }
  const app = await createApp(config)
  await config.onStart?.(app, info)
  let closing: Promise<void> | undefined
  return {
    app: () => app,
    close: () => (closing ??= closeApp(config, app, info, report)),
  }
}

async function closeApp(config: MextConfig, app: MextApp, info: AppLifecycleInfo, report: (error: unknown) => void): Promise<void> {
  if (!config.onClose) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<"timeout">((resolve) => {
    // unref 하지 않는다: 끝나지 않는 onClose (대기 핸들 없음) 에서도 상한까지 기다린 뒤 종료 경로로 돌아온다
    timer = setTimeout(() => resolve("timeout"), APP_CLOSE_TIMEOUT_MS)
  })
  try {
    const result = await Promise.race([Promise.resolve().then(() => config.onClose!(app, info)), timeout])
    if (result === "timeout") report(new Error(`onClose did not finish within ${APP_CLOSE_TIMEOUT_MS}ms`))
  } catch (error) {
    report(error)
  } finally {
    clearTimeout(timer)
  }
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
  if (c.version !== undefined && (typeof c.version !== "string" || c.version.trim() === "")) fail("version must be a non-empty string")
  if (c.commandsDir !== undefined && typeof c.commandsDir !== "string") fail("commandsDir must be a string")
  if (c.resourcesDir !== undefined && typeof c.resourcesDir !== "string") fail("resourcesDir must be a string")
  if (c.routesDir !== undefined && typeof c.routesDir !== "string") fail("routesDir must be a string")
  if (c.routes !== undefined) {
    if (typeof c.routes !== "object" || c.routes === null || Array.isArray(c.routes)) fail("routes must be an object ({ auth, origin, maxBodyBytes })")
    const extra = Object.keys(c.routes as object).filter((k) => k !== "auth" && k !== "origin" && k !== "maxBodyBytes")
    if (extra.length > 0) fail(`routes: unknown key${extra.length === 1 ? "" : "s"}: ${extra.join(", ")} (auth · origin · maxBodyBytes)`)
    const problem = routeOptionsProblem(c.routes as Record<string, unknown>)
    if (problem !== undefined) fail(problem.replace(/^export /, "routes."))
  }
  if (c.promptsDir !== undefined && typeof c.promptsDir !== "string") fail("promptsDir must be a string")
  if (c.types !== undefined && typesProblem(c.types) !== undefined) fail(typesProblem(c.types)!)
  if (c.app !== undefined && typeof c.app !== "function") fail("app must be a function")
  if (c.onStart !== undefined && typeof c.onStart !== "function") fail("onStart must be a function")
  if (c.onClose !== undefined && typeof c.onClose !== "function") fail("onClose must be a function")
  if (c.auth !== undefined && typeof c.auth !== "function") fail("auth must be a function")
  if (c.tools !== undefined && c.tools !== "execute" && c.tools !== "split" && c.tools !== "command") {
    fail('tools must be "execute", "split" or "command"')
  }
  if (c.server !== undefined && (typeof c.server !== "object" || c.server === null)) fail("server must be an object")
  if (c.api !== undefined) {
    const problem = apiConfigProblem(c.api)
    if (problem !== undefined) fail(problem)
  }
  if (c.meta !== undefined) {
    const problem = metaProblem(c.meta)
    if (problem !== undefined) fail(problem)
  }
  const maxBodyBytes = (c.server as { maxBodyBytes?: unknown } | undefined)?.maxBodyBytes
  if (maxBodyBytes !== undefined && !isPositiveInteger(maxBodyBytes)) fail("server.maxBodyBytes must be a positive integer (bytes)")
  const publicUrl = (c.server as { publicUrl?: unknown } | undefined)?.publicUrl
  if (publicUrl !== undefined) {
    const problem = publicUrlProblem(publicUrl)
    if (problem !== undefined) fail(problem)
  }
  const allowedOrigins = (c.server as { allowedOrigins?: unknown } | undefined)?.allowedOrigins
  if (allowedOrigins !== undefined && typeof allowedOrigins !== "function") {
    if (!Array.isArray(allowedOrigins) || !allowedOrigins.every((o) => typeof o === "string")) {
      fail('server.allowedOrigins must be an array of origins ("https://app.example.com", "chrome-extension://<id>", "loopback", "*") or a function (origin) => boolean')
    }
  }
  const allowedHosts = (c.server as { allowedHosts?: unknown } | undefined)?.allowedHosts
  if (allowedHosts !== undefined && typeof allowedHosts !== "function") {
    if (!Array.isArray(allowedHosts)) fail('server.allowedHosts must be an array ("api.example.com", "api.example.com:8443", "loopback", "*") or a function (host) => boolean')
    const problem = (allowedHosts as unknown[]).map(allowedHostProblem).find((p) => p !== undefined)
    if (problem !== undefined) fail(`server.allowedHosts: ${problem} (use a host name, host:port, "loopback" or "*")`)
  }
  if (c.oauth !== undefined) {
    const o = c.oauth as { authorizationServers?: unknown; authorizationServerMetadata?: unknown } | null
    if (typeof o !== "object" || o === null || !Array.isArray(o.authorizationServers) || o.authorizationServers.length === 0) {
      fail("oauth.authorizationServers must be a non-empty array of URLs")
    }
    const metadataProblem = authorizationServerMetadataProblem({ ...(o as object), authorizationServers: (o as { authorizationServers: string[] }).authorizationServers })
    if (metadataProblem !== undefined) fail(metadataProblem)
  }
  const lp = c.localPrincipal
  if (lp !== undefined && typeof lp !== "function" && !isPrincipal(lp)) {
    fail("localPrincipal must be a Principal ({ id, kind, scopes }) or a function")
  }
  if (c.secret !== undefined && (typeof c.secret !== "string" || Buffer.byteLength(c.secret) < SECRET_MIN_BYTES)) {
    fail(`secret must be a string of at least ${SECRET_MIN_BYTES} bytes`)
  }
  if (c.state !== undefined) {
    const problem = stateProblem(c.state)
    if (problem !== undefined) fail(problem)
  }
  if (c.audit !== undefined) {
    const problem = auditConfigProblem(c.audit)
    if (problem !== undefined) fail(problem)
  }
  if (c.events !== undefined) {
    const problem = eventsConfigProblem(c.events)
    if (problem !== undefined) fail(problem)
  }
  if (c.feedback !== undefined) {
    const problem = feedbackConfigProblem(c.feedback)
    if (problem !== undefined) fail(problem)
    if (typeof c.feedback === "object" && c.feedback !== null && (c.feedback as FeedbackConfig).dedupe !== undefined && c.state === undefined) {
      fail("feedback.dedupe needs state (a shared store, e.g. memoryState() for a single instance)")
    }
  }
  if (c.approval !== undefined) {
    const problem = approvalConfigProblem(c.approval)
    if (problem !== undefined) fail(problem)
    else if (usesUrlApproval(c.approval as ApprovalConfig)) {
      // URL 승인 (§4): 요청 · grant 저장 + 일회성 소비 (store.take)
      const store = (c.state as MextState | undefined)?.store
      if (store === undefined) fail('approval.surfaces uses "url", so state is required (e.g. state: memoryState())')
      else if (typeof store.take !== "function") fail('approval.surfaces uses "url", so state.store.take (atomic get + delete) is required')
    }
  }
  if (c.cli !== undefined) validateCli(c.cli, fail)
  if (c.skills !== undefined) {
    const problem = skillsConfigProblem(c.skills)
    if (problem !== undefined) fail(problem)
  }
  if (c.mcp !== undefined) validateMcp(c.mcp, fail)
  // 확장 기능 (specs/extensions.md §2.2 · §2.3): features = defineFeature 배열 (내장 · 서로 중복 없음) → plugin.extensions 검사 카탈로그
  if (c.features !== undefined && !Array.isArray(c.features)) fail("features must be an array of defineFeature results")
  let catalog: ReadonlyMap<string, Feature>
  try {
    catalog = featureCatalog((c.features as Feature[] | undefined) ?? [])
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
  if (c.plugin !== undefined) {
    const problem = pluginConfigProblem(c.plugin, catalog)
    if (problem !== undefined) fail(problem)
  }
  const mcpExtensions = (c.mcp as { extensions?: unknown } | undefined)?.extensions
  if (mcpExtensions !== undefined) {
    const { problems, values, capabilities } = serverFeatures(mcpExtensions, catalog)
    if (problems.length > 0) fail(problems.join("; "))
    // settings = 서버 저장 (specs/extensions.md §3.3). 재시작에 사라지는 조용한 기본 저장을 두지 않는다
    if (values["com.openai"]?.settings !== undefined && c.state === undefined) fail("com.openai/settings needs state (state: memoryState() for one process)")
    const experimental = (c.mcp as McpConfig).capabilities?.experimental ?? {}
    const clash = Object.keys(capabilities).filter((k) => k in experimental)
    if (clash.length > 0) fail(`mcp.capabilities.experimental["${clash[0]}"] is also written by mcp.extensions`)
  }
  return c as MextConfig
}

function validateMcp(value: unknown, fail: (message: string) => never): void {
  if (!isPlainObject(value)) fail("mcp must be an object")
  const mcp = value as Record<string, unknown>
  const unknown = Object.keys(mcp).filter((k) => !MCP_KEYS.includes(k))
  if (unknown.length > 0) fail(`unknown mcp key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`)
  if (mcp.name !== undefined && (typeof mcp.name !== "string" || mcp.name.trim() === "")) fail("mcp.name must be a non-empty string")
  if (mcp.version !== undefined && (typeof mcp.version !== "string" || mcp.version.trim() === "")) fail("mcp.version must be a non-empty string")
  if (mcp.instructions !== undefined && typeof mcp.instructions !== "string") fail("mcp.instructions must be a string")
  if (mcp.icons !== undefined) {
    const problem = iconsProblem(mcp.icons, "mcp.icons")
    if (problem !== undefined) fail(problem)
  }
  if (mcp.onConnect !== undefined && typeof mcp.onConnect !== "function") fail("mcp.onConnect must be a function")
  if (mcp.stdioEra !== undefined && mcp.stdioEra !== "auto" && mcp.stdioEra !== "legacy") fail('mcp.stdioEra must be "auto" or "legacy"')
  if (mcp.capabilities !== undefined) {
    if (!isPlainObject(mcp.capabilities)) fail("mcp.capabilities must be an object ({ experimental })")
    const caps = mcp.capabilities as Record<string, unknown>
    const other = Object.keys(caps).filter((k) => k !== "experimental")
    if (other.length > 0) fail(`mcp.capabilities supports only experimental (got ${other.join(", ")})`)
    const exp = caps.experimental
    if (exp !== undefined) {
      if (!isPlainObject(exp)) fail("mcp.capabilities.experimental must be an object")
      for (const [key, v] of Object.entries(exp as Record<string, unknown>)) {
        if (!isPlainObject(v)) fail(`mcp.capabilities.experimental["${key}"] must be an object`)
      }
    }
  }
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

function isPlainObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validateCli(value: unknown, fail: (message: string) => never): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("cli must be an object ({ bin, url })")
  const cli = value as Record<string, unknown>
  const unknown = Object.keys(cli).filter((k) => !CLI_KEYS.includes(k))
  if (unknown.length > 0) fail(`unknown cli key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`)
  if (typeof cli.bin !== "string" || !isSegment(cli.bin)) fail('cli.bin must be a kebab-case name (e.g. "myapp")')
  if (cli.local !== undefined && typeof cli.local !== "boolean") fail("cli.local must be a boolean")
  if (cli.local === true) {
    const remoteOnly = ["url", "packageName", "manifest"].filter((k) => cli[k] !== undefined)
    if (remoteOnly.length > 0) fail(`cli.local cannot be combined with ${remoteOnly.map((k) => `cli.${k}`).join(", ")} (local bin runs handlers, no server)`)
  } else if (typeof cli.url !== "string" || !isHttpUrl(cli.url)) {
    fail("cli.url must be an http(s) URL of the MCP endpoint (or set cli.local: true for a local bin)")
  }
  if (cli.packageName !== undefined && (typeof cli.packageName !== "string" || !NPM_NAME.test(cli.packageName))) {
    fail('cli.packageName must be an npm package name (e.g. "@example/myapp-cli")')
  }
  if (cli.version !== undefined && (typeof cli.version !== "string" || cli.version.trim() === "")) {
    fail("cli.version must be a non-empty string")
  }
  if (cli.manifest !== undefined && typeof cli.manifest !== "boolean") fail("cli.manifest must be a boolean")
  if (cli.errors !== undefined && (typeof cli.errors !== "string" || cli.errors.trim() === "")) {
    fail('cli.errors must be a module path (e.g. "./cli-errors.ts")')
  }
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
    Array.isArray(p.scopes) &&
    callerFieldsProblem(p) === undefined
  )
}

/** types 형식 문제. 없으면 undefined */
function typesProblem(value: unknown): string | undefined {
  const message = 'types must be true, a .ts file path (e.g. "./mext.gen.ts") or { file, schemas }'
  if (typeof value === "boolean") return undefined
  if (typeof value === "string") return value.endsWith(".ts") ? undefined : message
  if (typeof value !== "object" || value === null || Array.isArray(value)) return message
  const t = value as Record<string, unknown>
  const extra = Object.keys(t).filter((k) => k !== "file" && k !== "schemas")
  if (extra.length > 0) return `types: unknown key${extra.length === 1 ? "" : "s"}: ${extra.join(", ")} (file · schemas)`
  for (const key of ["file", "schemas"]) {
    if (t[key] !== undefined && (typeof t[key] !== "string" || !(t[key] as string).endsWith(".ts"))) return `types.${key} must be a .ts file path`
  }
  if (t.file !== undefined && t.file === t.schemas) return "types.file and types.schemas must differ"
  return undefined
}
