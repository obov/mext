import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import * as z from "zod"
import type { Actor } from "./principal.ts"
import type { ReportedClient } from "./caller.ts"
import { defineCommand, isCommand, type Command, type CommandContext } from "./command.ts"
import { MextError, type BuildIssue } from "./errors.ts"
import { invalidArgument } from "./invoke.ts"
import type { MextState, MextStore } from "./state.ts"
import { isSegment } from "./ids.ts"
import { invocationOf } from "./invocation.ts"
import { appendFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { renderFeedback, type FeedbackRender } from "./feedback-render.ts"
import {
  normalizeViewMessage,
  resolveFrames,
  sanitizeStack,
  VIEW_CAPTURE_KINDS,
  VIEW_ENVELOPE_MAX,
  VIEW_HASH,
  VIEW_MESSAGE_MAX,
  VIEW_REPORT_KINDS,
  VIEW_STACK_MAX,
  type FeedbackViewConfig,
  type ViewCapture,
} from "./feedback-view.ts"
import { uiCommands, uiUri, type UiViews } from "./ui.ts"
import { registryManifestHash } from "./manifest.ts"
import { resolveCommand, type Registry, type RegistryCommandInput, type RegistryNamespaceInput } from "./registry.ts"
import type { Transport } from "./instrumentation.ts"

/**
 * 에이전트 개선 요청 (specs/feedback.md). mext.config.ts feedback 이 있을 때만 내장 명령어 <namespace>.send 를 만든다.
 * 일반 명령어와 같은 invoke 경계를 지나므로 모든 표면 (MCP HTTP · stdio · mext run · 고객 CLI · 타입 client · HTTP API) 에서 같다
 */

export type FeedbackCategory = "bug" | "confusing" | "missing" | "inefficient"
export type FeedbackSeverity = "blocker" | "workaround" | "minor"

/** 에이전트 입력 형식 (§2). structured = 기본 필드 + fields, free = message 하나, zod object = 도입 프로젝트 스키마 */
export type FeedbackInput = "structured" | "free" | z.ZodObject

export interface FeedbackConfig {
  /** 보고 1건 전달 (§5). 응답 전에 await */
  sink: FeedbackSink
  /** 기본 "structured" */
  input?: FeedbackInput
  /** 보내기 전 사람 확인 (§6). true = 항상, 함수 = 조건식 (needsApproval 과 같다). 기본 false */
  approval?: boolean | ((input: Record<string, unknown>, ctx: CommandContext) => boolean | Promise<boolean>)
  /** structured 에 더할 필드 (zod object). 기본 필드와 이름이 겹치면 설정 오류 */
  fields?: z.ZodObject
  /** 명령어 네임스페이스. 기본 "feedback" → feedback.send */
  namespace?: string
  /** 발견 경로 (§4). 기본 전부 true: tool = execute · split 도구 설명 1줄, errors = 오류 본문 feedback 키 (실패 영수증), instructions = mcp.instructions 1줄 */
  hints?: FeedbackHints
  /** 같은 fingerprint 를 windowMs 안에서 한 건으로 합친다 (§7). state.store 필요 */
  dedupe?: FeedbackDedupe
  /** principal.id 별 보고 수 제한 (§7). 기본 { perPrincipal: 20, windowMs: 1시간 }. false = 끔 */
  rateLimit?: FeedbackRateLimit | false
  /** principal: false = context.principal 을 싣지 않는다 (§3) */
  context?: { principal?: boolean }
  /** 화면 (MCP Apps) 오류 수집 (§9). 없음 = 수집 없음 (화면 번들 바이트 불변) */
  view?: FeedbackViewConfig
  /** sink 예외 보고. 기본 stderr 1줄 */
  onerror?: (error: unknown) => void
}

export type { FeedbackViewConfig, ViewFrame } from "./feedback-view.ts"

export interface FeedbackDedupe {
  windowMs: number
  /** 창 안의 중복마다. count = 첫 보고 이후 합친 수 */
  onDuplicate?: (fingerprint: string, count: number) => void
}

export interface FeedbackRateLimit {
  perPrincipal: number
  windowMs: number
}

export interface FeedbackHints {
  tool?: boolean
  errors?: boolean
  instructions?: boolean
}

/** 검증된 실패 영수증 (§4) */
export interface FeedbackFailure {
  command: string
  code: string
  /** ISO 8601 */
  at: string
  surface: string
  traceId?: string
}

export interface FeedbackSinkResult {
  status: "recorded" | "draft"
  /** sink 가 정한 ID (issue 번호 · DB id) */
  id?: string
  /** draft = 사용자가 열어 제출할 링크, recorded = 기록 위치 */
  url?: string
  /** 에이전트가 사용자에게 전할 문장. 없음 = status 별 기본 문장 */
  message?: string
}

export interface FeedbackSinkContext {
  signal: AbortSignal
  /** 같은 fingerprint 를 합친 수 (§7). dedupe 없음 = 1 */
  occurrences: number
  /** 내장 sink 와 같은 글 (§5.2) */
  render: FeedbackRender
}

export type FeedbackSink = (report: FeedbackReport, ctx: FeedbackSinkContext) => Promise<FeedbackSinkResult | void> | FeedbackSinkResult | void

export interface FeedbackReport {
  /** mext 가 만든 ID */
  id: string
  /** ISO 8601 */
  at: string
  /** agent = <namespace>.send, view = <namespace>.view (화면 오류, §9) */
  source: "agent" | "view"
  /** structured = category + command + failure.code 해시, free · zod = command + failure.code (§7 중복) */
  fingerprint: string
  /** 검증된 에이전트 입력 (ref 제외). 모양 = 입력 형식 (§2) */
  report: Record<string, unknown>
  context: FeedbackContext
}

export interface FeedbackContext {
  server: { name: string; manifestHash: string; version?: string }
  surface: string
  transport: Transport
  actor?: Actor
  client?: ReportedClient
  principal?: { id: string; kind: "local" | "token" | "anonymous" }
  traceId?: string
  /** report.command 판정. 정식 ID · 별칭 = known true + 정식 ID. 없는 ID = known false (원문). 숨긴 명령어 = known false + hidden true */
  command?: { id: string; known: boolean; readOnly?: boolean; hidden?: boolean }
  /** 검증된 영수증 (ref). 무효 · 만료 · 다른 principal = 없음 */
  failure?: FeedbackFailure
  /** source view 만 (§9). 화면이 보낸 값 (자가 신고). stale = viewHash 가 지금 화면과 다르다 (옛 화면 캐시, frames 해석 없음) */
  view?: { resourceUri: string; viewHash: string; host?: FeedbackViewHost; stale?: boolean }
}

/** 화면이 알린 호스트 (hostInfo · hostCapabilities 이름 · hostContext 일부). 자가 신고 */
export interface FeedbackViewHost {
  name?: string
  version?: string
  capabilities?: string[]
  displayMode?: string
  theme?: string
  locale?: string
  platform?: string
}

/** 에이전트가 받는 응답 (§2) */
export interface FeedbackResult {
  status: "recorded" | "draft" | "duplicate"
  id?: string
  url?: string
  message: string
}

export const DEFAULT_FEEDBACK_NAMESPACE = "feedback"
const CONFIG_KEYS = ["sink", "input", "fields", "namespace", "approval", "hints", "context", "dedupe", "rateLimit", "view", "onerror"]
const DEFAULT_RATE_LIMIT: FeedbackRateLimit = { perPrincipal: 20, windowMs: 3_600_000 }
/** 창이 끝난 뒤에도 합친 수를 다음 보고의 occurrences 로 넘기기 위해 기록을 창의 배수만큼 보관 */
const DEDUPE_TALLY_WINDOWS = 8
const SUMMARY_MAX = 200
const TEXT_MAX = 4000
const MESSAGE_MAX = 8000
const COMMAND_MAX = 200
const REF_MAX = 1000

const DESCRIPTION =
  "Report a problem or missing capability in this server to its maintainers: a command that failed, an error that did not explain itself, " +
  "a confusing description or schema, a missing filter or command, or a workaround you had to use. " +
  "Do not include secrets, credentials, personal data or the user's data; describe the user's work in general terms."

const DEFAULT_MESSAGES: Readonly<Record<FeedbackResult["status"], string>> = {
  recorded: "Feedback recorded. Thank you.",
  draft: "A draft report was prepared. Ask the user to open the link, review the text, and submit it themselves.",
  duplicate: "This problem was already reported. The report was counted.",
}

/** mext.config.ts feedback 형식 문제. 없으면 undefined */
export function feedbackConfigProblem(value: unknown): string | undefined {
  if (value === true) return undefined
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "feedback must be an object ({ sink })"
  const f = value as Record<string, unknown>
  const unknown = Object.keys(f).filter((k) => !CONFIG_KEYS.includes(k))
  if (unknown.length > 0) return `unknown feedback key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`
  if (typeof f.sink !== "function") return "feedback.sink must be a function"
  if (f.input !== undefined && f.input !== "structured" && f.input !== "free" && !(f.input instanceof z.ZodObject)) {
    return 'feedback.input must be "structured", "free" or a zod object'
  }
  if (f.fields !== undefined) {
    if (!(f.fields instanceof z.ZodObject)) return "feedback.fields must be a zod object"
    if (f.input !== undefined && f.input !== "structured") return 'feedback.fields can only be used with input "structured"'
    const clash = Object.keys(f.fields.shape).filter((k) => k in STRUCTURED_SHAPE)
    if (clash.length > 0) return `feedback.fields must not redefine built-in field${clash.length === 1 ? "" : "s"}: ${clash.join(", ")}`
  }
  if (f.namespace !== undefined && (typeof f.namespace !== "string" || !f.namespace.split(".").every(isSegment))) {
    return "feedback.namespace must be a command namespace (dot-separated kebab-case segments)"
  }
  if (f.approval !== undefined && typeof f.approval !== "boolean" && typeof f.approval !== "function") {
    return "feedback.approval must be a boolean or a function"
  }
  if (f.hints !== undefined) {
    if (typeof f.hints !== "object" || f.hints === null || Array.isArray(f.hints)) return "feedback.hints must be an object ({ tool, errors, instructions })"
    const h = f.hints as Record<string, unknown>
    const extra = Object.keys(h).filter((k) => k !== "tool" && k !== "errors" && k !== "instructions")
    if (extra.length > 0) return `unknown feedback.hints key${extra.length === 1 ? "" : "s"}: ${extra.join(", ")}`
    for (const k of ["tool", "errors", "instructions"]) {
      if (h[k] !== undefined && typeof h[k] !== "boolean") return `feedback.hints.${k} must be a boolean`
    }
  }
  if (f.context !== undefined) {
    if (typeof f.context !== "object" || f.context === null || Array.isArray(f.context)) return "feedback.context must be an object ({ principal })"
    const extra = Object.keys(f.context).filter((k) => k !== "principal")
    if (extra.length > 0) return `unknown feedback.context key${extra.length === 1 ? "" : "s"}: ${extra.join(", ")}`
    const principal = (f.context as Record<string, unknown>).principal
    if (principal !== undefined && typeof principal !== "boolean") return "feedback.context.principal must be a boolean"
  }
  if (f.dedupe !== undefined) {
    if (typeof f.dedupe !== "object" || f.dedupe === null || Array.isArray(f.dedupe)) return "feedback.dedupe must be an object ({ windowMs })"
    const d = f.dedupe as Record<string, unknown>
    const extra = Object.keys(d).filter((k) => k !== "windowMs" && k !== "onDuplicate")
    if (extra.length > 0) return `unknown feedback.dedupe key${extra.length === 1 ? "" : "s"}: ${extra.join(", ")}`
    if (!isPositiveInteger(d.windowMs)) return "feedback.dedupe.windowMs must be a positive integer"
    if (d.onDuplicate !== undefined && typeof d.onDuplicate !== "function") return "feedback.dedupe.onDuplicate must be a function"
  }
  if (f.rateLimit !== undefined && f.rateLimit !== false) {
    if (typeof f.rateLimit !== "object" || f.rateLimit === null || Array.isArray(f.rateLimit)) return "feedback.rateLimit must be false or { perPrincipal, windowMs }"
    const r = f.rateLimit as Record<string, unknown>
    const extra = Object.keys(r).filter((k) => k !== "perPrincipal" && k !== "windowMs")
    if (extra.length > 0) return `unknown feedback.rateLimit key${extra.length === 1 ? "" : "s"}: ${extra.join(", ")}`
    if (!isPositiveInteger(r.perPrincipal)) return "feedback.rateLimit.perPrincipal must be a positive integer"
    if (!isPositiveInteger(r.windowMs)) return "feedback.rateLimit.windowMs must be a positive integer"
  }
  if (f.view !== undefined) {
    const problem = viewConfigProblem(f.view)
    if (problem !== undefined) return problem
  }
  if (f.onerror !== undefined && typeof f.onerror !== "function") return "feedback.onerror must be a function"
  return undefined
}

const STRUCTURED_SHAPE = {
  summary: z.string().min(1).max(SUMMARY_MAX).describe("One line describing the problem."),
  category: z
    .enum(["bug", "confusing", "missing", "inefficient"])
    .describe("bug = failed or wrong result, confusing = unclear description, schema or error, missing = capability you needed, inefficient = too many calls or steps."),
  severity: z.enum(["blocker", "workaround", "minor"]).describe("blocker = could not finish, workaround = finished another way, minor = small friction."),
  command: z.string().min(1).max(COMMAND_MAX).optional().describe("The related command ID, or the name you expected to exist."),
  expected: z.string().max(TEXT_MAX).optional().describe("What you expected."),
  actual: z.string().max(TEXT_MAX).optional().describe("What actually happened."),
  proposedFix: z.string().max(TEXT_MAX).optional().describe("Suggested change: description, parameter, error message or new command."),
}

const FREE_SHAPE = {
  message: z.string().min(1).max(MESSAGE_MAX).describe("Describe the problem, what you expected, and what would fix it."),
  command: STRUCTURED_SHAPE.command,
}

const REF_FIELD = z.string().min(1).max(REF_MAX).optional().describe("The feedback.ref value from a failed command's error, if any. Copy it as is.")

/** 입력 스키마 (§2). ref 는 늘 더한다 (도입 프로젝트 스키마에 ref 가 있으면 그 정의) */
export function feedbackInputSchema(config: FeedbackConfig): z.ZodObject {
  const input = config.input ?? "structured"
  if (input === "structured") return z.object({ ...STRUCTURED_SHAPE, ...config.fields?.shape, ref: REF_FIELD })
  if (input === "free") return z.object({ ...FREE_SHAPE, ref: REF_FIELD })
  return "ref" in input.shape ? input : input.extend({ ref: REF_FIELD })
}

/** <namespace>.send 명령어 ID */
export function feedbackCommandId(config: FeedbackConfig): string {
  return `${config.namespace ?? DEFAULT_FEEDBACK_NAMESPACE}.send`
}

export function feedbackViewCommandId(config: FeedbackConfig): string {
  return `${config.namespace ?? DEFAULT_FEEDBACK_NAMESPACE}.view`
}

export interface FeedbackServer {
  name: string
  version?: string
  /** mcp.name 원문 (ui:// 자원 URI, 없음 = "mext") */
  mcpName?: string
}

/** 보고 전달 (두 내장 명령어 공통): 제한 → 중복 → sink → 중복 기록 */
interface Delivery {
  deliver: (full: Omit<FeedbackReport, "id" | "at">, ctx: CommandContext) => Promise<FeedbackResult>
}

function delivery(config: FeedbackConfig, commandId: string, state: MextState | undefined): Delivery {
  if (config.dedupe !== undefined && state?.store === undefined) throw new TypeError("feedback.dedupe needs mext.config.ts state (a shared store)")
  const limiter = config.rateLimit === false ? undefined : rateLimiter(config.rateLimit ?? DEFAULT_RATE_LIMIT, state?.store, commandId)
  return {
    deliver: async (partial, ctx) => {
      if (limiter) {
        const retryAfterMs = await limiter(ctx.principal.id)
        if (retryAfterMs !== undefined) {
          throw new MextError("RATE_LIMITED", `Too many feedback reports. Try again in ${Math.ceil(retryAfterMs / 1000)}s.`, {
            command: commandId,
            retry_after_ms: retryAfterMs,
          })
        }
      }
      const dedupe = config.dedupe && state?.store ? await dedupeCheck(state.store, config.dedupe, partial.fingerprint) : undefined
      if (dedupe?.duplicate) return dedupe.duplicate
      const full: FeedbackReport = { id: randomUUID(), at: new Date().toISOString(), ...partial }
      let returned: FeedbackSinkResult | void
      try {
        returned = await config.sink(full, { signal: ctx.signal, occurrences: dedupe?.occurrences ?? 1, render: renderFeedback })
      } catch (error) {
        reportError(config, error)
        throw new Error("feedback could not be delivered")
      }
      const response = sinkResponse(returned)
      if (dedupe && state?.store) await dedupeRecord(state.store, config.dedupe!, partial.fingerprint, response)
      return response
    },
  }
}

/** 내장 명령어 (<namespace>.send) */
export function feedbackCommand(
  config: FeedbackConfig,
  server: FeedbackServer,
  runtime: FeedbackRuntime = feedbackRuntimeFor(config),
  state?: MextState,
): Command {
  const structured = (config.input ?? "structured") === "structured"
  const { deliver } = delivery(config, runtime.commandId, state)
  const command = defineCommand({
    title: "Send feedback",
    description: DESCRIPTION,
    input: feedbackInputSchema(config),
    ...(config.approval !== undefined && config.approval !== false ? { needsApproval: config.approval } : {}),
    async execute(input, ctx): Promise<FeedbackResult> {
      const { ref: _ref, ...report } = input as Record<string, unknown>
      const context = feedbackContext(config, server, report, ctx)
      const failure = typeof _ref === "string" ? runtime.verify(_ref, ctx.principal.id) : undefined
      if (failure) context.failure = failure
      const fingerprint = fingerprintOf([structured ? report.category : undefined, context.command?.id ?? failure?.command, failure?.code])
      return deliver({ source: "agent", fingerprint, report, context }, ctx)
    },
  })
  builtins.add(command)
  runtimes.set(command, runtime)
  return command
}

const VIEW_HOST_TEXT = z.string().max(200).optional()
const VIEW_INPUT = z.object({
  kind: z.enum(VIEW_REPORT_KINDS),
  message: z.string().max(VIEW_MESSAGE_MAX),
  stack: z.string().max(VIEW_STACK_MAX).optional(),
  envelope: z.string().max(VIEW_ENVELOPE_MAX).optional(),
  encoding: z.literal("base64").optional(),
  ref: z.string().max(REF_MAX).optional(),
  count: z.number().int().min(1).max(10_000),
  viewHash: z.string().regex(VIEW_HASH),
  resourceUri: z.string().max(500),
  host: z
    .object({
      name: VIEW_HOST_TEXT,
      version: VIEW_HOST_TEXT,
      capabilities: z.array(z.string().max(100)).max(50).optional(),
      displayMode: VIEW_HOST_TEXT,
      theme: VIEW_HOST_TEXT,
      locale: VIEW_HOST_TEXT,
      platform: VIEW_HOST_TEXT,
    })
    .strip()
    .optional(),
})

/**
 * 화면 오류 명령어 (<namespace>.view, §9.2). 화면 전용 (visibility ["app"]). 내용 = 자가 신고, ref · principal 만 검증.
 * resourceUri = 이 서버의 ui:// 자원이 아니면 INVALID_ARGUMENT. viewHash 가 지금 화면과 같으면 소스맵으로 frames 해석
 */
export function feedbackViewCommand(config: FeedbackConfig, server: FeedbackServer, runtime: FeedbackRuntime, state?: MextState): Command {
  const id = feedbackViewCommandId(config)
  const { deliver } = delivery(config, id, state)
  const keepStack = config.view?.stack !== false
  const command = defineCommand({
    title: "Report a view error",
    description: "Report an error from this server's MCP Apps view (called by the view, not the model).",
    input: VIEW_INPUT,
    ui: { visibility: ["app"] },
    async execute(input, ctx): Promise<FeedbackResult> {
      const invocation = invocationOf(ctx)
      const registry = invocation?.registry
      const target = registry ? uiCommands(registry).find((c) => c.ui!.entry !== undefined && uiUri(server.mcpName, c.id) === input.resourceUri) : undefined
      const problem = !target
        ? (["resourceUri", "not a view of this server"] as const)
        : input.kind === "envelope" && input.envelope === undefined
          ? (["envelope", "kind envelope needs envelope"] as const)
          : undefined
      if (problem || !target) {
        const [path, message] = problem ?? ["resourceUri", "not a view of this server"]
        throw invalidArgument(id, input, [{ code: "custom", path: [path], message, input: undefined } as never], z.toJSONSchema(VIEW_INPUT) as never, [])
      }
      const stack = keepStack && input.stack !== undefined ? sanitizeStack(input.stack) : undefined
      const views = (registry as { views?: UiViews }).views
      const source = await views?.source?.(target.id).catch(() => undefined)
      const stale = source !== undefined && source.viewHash !== input.viewHash
      const frames = stack !== undefined && source !== undefined && !stale ? resolveFrames(stack, source.map) : []
      const context = feedbackContext(config, server, {}, ctx)
      const failure = input.ref !== undefined ? runtime.verify(input.ref, ctx.principal.id) : undefined
      if (failure) context.failure = failure
      context.view = {
        resourceUri: input.resourceUri,
        viewHash: input.viewHash,
        ...(input.host !== undefined ? { host: definedOnly(input.host) } : {}),
        ...(stale ? { stale: true } : {}),
      }
      const report: Record<string, unknown> = {
        kind: input.kind,
        message: input.message,
        ...(stack !== undefined ? { stack } : {}),
        count: input.count,
        ...(frames.length > 0 ? { frames } : {}),
        // §9.3: 기존 SDK 의 envelope (서버 sink · relay 가 원래 수집 서버로 보낸다)
        ...(input.kind === "envelope" ? { envelope: input.envelope, ...(input.encoding !== undefined ? { encoding: input.encoding } : {}) } : {}),
      }
      // envelope = 내용마다 다른 보고 (중복 합치기는 수집 서버 몫)
      const fingerprint =
        input.kind === "envelope"
          ? fingerprintOf(["view", "envelope", createHash("sha256").update(input.envelope!).digest("hex")])
          : fingerprintOf(["view", input.kind, input.resourceUri, input.viewHash, normalizeViewMessage(input.message)])
      return deliver({ source: "view", fingerprint, report, context }, ctx)
    },
  })
  builtins.add(command)
  runtimes.set(command, runtime)
  return command
}

function definedOnly<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T
}

/** 화면 번들에 넣을 포착 설정. feedback.view 없음 = undefined (포착기 없음) */
export function feedbackViewCapture(value: FeedbackConfig | true | undefined): ViewCapture | undefined {
  if (value === undefined || value === true || value.view === undefined) return undefined
  return { tool: feedbackViewCommandId(value), config: value.view }
}

/** 내장 feedback 명령어인지 (영수증 대상 아님) */
export function isFeedbackCommand(command: Command): boolean {
  return runtimes.has(command)
}

function viewConfigProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "feedback.view must be an object ({ capture, stack, notifyModel, maxPerLoad })"
  const v = value as Record<string, unknown>
  const extra = Object.keys(v).filter((k) => !["capture", "stack", "notifyModel", "maxPerLoad"].includes(k))
  if (extra.length > 0) return `unknown feedback.view key${extra.length === 1 ? "" : "s"}: ${extra.join(", ")}`
  if (v.capture !== undefined) {
    if (!Array.isArray(v.capture) || !v.capture.every((k) => (VIEW_CAPTURE_KINDS as readonly unknown[]).includes(k)) || new Set(v.capture).size !== v.capture.length) {
      return `feedback.view.capture must be a list of ${VIEW_CAPTURE_KINDS.map((k) => `"${k}"`).join(", ")} without duplicates`
    }
  }
  for (const k of ["stack", "notifyModel"]) {
    if (v[k] !== undefined && typeof v[k] !== "boolean") return `feedback.view.${k} must be a boolean`
  }
  if (v.maxPerLoad !== undefined && !(isPositiveInteger(v.maxPerLoad) && v.maxPerLoad <= 100)) return "feedback.view.maxPerLoad must be an integer from 1 to 100"
  return undefined
}

/**
 * 실패 영수증 · 힌트 (§4). 내장 명령어 객체 (eager) · manifest 메타데이터 명령어 (lazy) 에 연결해
 * invoke · 도구 설명이 Registry 에서 찾는다
 */
export interface FeedbackRuntime {
  /** <namespace>.send */
  commandId: string
  hints: Required<FeedbackHints>
  issue(failure: FeedbackFailure, principalId: string): string
  verify(ref: string, principalId: string): FeedbackFailure | undefined
}

const runtimes = new WeakMap<Command, FeedbackRuntime>()
const registryRuntimes = new WeakMap<Registry, FeedbackRuntime | null>()

/** 프로세스별 임의 키 (secret 없음). 재시작 · 다른 인스턴스의 영수증 = 무효 */
let processKey: Buffer | undefined
// 첫 사용에서 생성 (전역 범위 난수 = Cloudflare Workers 시작 오류)
const PROCESS_KEY = (): Buffer => (processKey ??= randomBytes(32))
const REF_TTL_MS = 60 * 60 * 1000
const REF_VERSION = "f1"

export function feedbackRuntimeFor(config: FeedbackConfig, secret?: string): FeedbackRuntime {
  const key = secret !== undefined && secret !== "" ? createHmac("sha256", secret).update("mext.feedbackRef").digest() : PROCESS_KEY()
  const mac = (body: string) => createHmac("sha256", key).update(`mext.feedbackRef:${body}`).digest().subarray(0, 16)
  const principalTag = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16)
  return {
    commandId: feedbackCommandId(config),
    hints: { tool: config.hints?.tool !== false, errors: config.hints?.errors !== false, instructions: config.hints?.instructions !== false },
    issue(failure, principalId) {
      const at = Date.parse(failure.at)
      const claims = { c: failure.command, k: failure.code, t: at, s: failure.surface, ...(failure.traceId !== undefined ? { r: failure.traceId } : {}), p: principalTag(principalId), e: at + REF_TTL_MS }
      const body = Buffer.from(JSON.stringify(claims)).toString("base64url")
      return `${REF_VERSION}.${body}.${mac(body).toString("base64url")}`
    },
    verify(ref, principalId) {
      const [version, body, sig] = ref.split(".")
      if (version !== REF_VERSION || !body || !sig) return undefined
      const expected = mac(body)
      const given = Buffer.from(sig, "base64url")
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined
      let claims: Record<string, unknown>
      try {
        claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Record<string, unknown>
      } catch {
        return undefined
      }
      if (typeof claims.e !== "number" || claims.e < Date.now() || claims.p !== principalTag(principalId)) return undefined
      if (typeof claims.c !== "string" || typeof claims.k !== "string" || typeof claims.t !== "number" || typeof claims.s !== "string") return undefined
      return {
        command: claims.c,
        code: claims.k,
        at: new Date(claims.t).toISOString(),
        surface: claims.s,
        ...(typeof claims.r === "string" ? { traceId: claims.r } : {}),
      }
    },
  }
}

/** lazy Registry (mext start) 의 메타데이터 명령어에 영수증 · 힌트 연결 */
export function linkFeedbackRuntime(command: Command, runtime: FeedbackRuntime): void {
  runtimes.set(command, runtime)
}

/** Registry 의 feedback 내장 명령어 런타임. 없음 = feedback 설정 없음 */
export function feedbackRuntime(registry: Registry): FeedbackRuntime | undefined {
  let found = registryRuntimes.get(registry)
  if (found === undefined) {
    found = null
    for (const entry of registry.commands.values()) {
      const runtime = runtimes.get(entry.command)
      if (runtime) {
        found = runtime
        break
      }
    }
    registryRuntimes.set(registry, found)
  }
  return found ?? undefined
}

/** 도구 설명 · instructions 의 안내 1줄 (§4) */
export function feedbackHint(commandId: string): string {
  return `If a command fails, is confusing, or something you need is missing, report it with the "${commandId}" command (pass feedback.ref from the error when there is one).`
}

/** 스캔 결과에 내장 명령어 추가. 같은 ID 의 명령어가 있으면 issue (FEEDBACK_CONFLICT) */
export function withFeedback(
  commands: readonly RegistryCommandInput[],
  config: { feedback?: FeedbackConfig | true | undefined; state?: MextState | undefined; version?: string | undefined; mcp?: { name?: string; version?: string } | undefined; cli?: { version?: string } | undefined; secret?: string | undefined },
  env: Record<string, string | undefined> = process.env,
): { commands: RegistryCommandInput[]; namespaces: RegistryNamespaceInput[]; issues: BuildIssue[] } {
  const feedback = config.feedback
  if (feedback === undefined) return { commands: [...commands], namespaces: [], issues: [] }
  if (feedback === true) {
    return {
      commands: [...commands],
      namespaces: [],
      issues: [{ code: "FEEDBACK_DEV_ONLY", message: "feedback: true only works in mext dev. Set feedback.sink (where reports go) to build, start, serve or run" }],
    }
  }
  const ids = [feedbackCommandId(feedback), ...(feedback.view !== undefined ? [feedbackViewCommandId(feedback)] : [])]
  const issues: BuildIssue[] = []
  for (const id of ids) {
    const clash = commands.find((c) => c.id === id || (c.command.aliases ?? []).some((a) => aliasId(c.id, a) === id))
    if (clash) {
      issues.push({
        code: "FEEDBACK_CONFLICT",
        message: `command ${id} is reserved by mext.config.ts feedback. Rename the command or set feedback.namespace`,
        id,
        ...(clash.file !== undefined ? { file: clash.file } : {}),
      })
    }
  }
  if (issues.length > 0) return { commands: [...commands], namespaces: [], issues }
  const server: FeedbackServer = {
    name: config.mcp?.name ?? "mext",
    // 보고의 서버 버전 = 설정에 적힌 값만 (mcp.version > version > cli.version). package.json 은 읽지 않는다
    ...((config.mcp?.version ?? config.version ?? config.cli?.version) !== undefined ? { version: (config.mcp?.version ?? config.version ?? config.cli?.version)! } : {}),
    ...(config.mcp?.name !== undefined ? { mcpName: config.mcp.name } : {}),
  }
  const runtime = feedbackRuntimeFor(feedback, config.secret ?? env.MEXT_SECRET)
  return {
    commands: [
      ...commands,
      { id: ids[0]!, command: feedbackCommand(feedback, server, runtime, config.state) },
      ...(feedback.view !== undefined ? [{ id: ids[1]!, command: feedbackViewCommand(feedback, server, runtime, config.state) }] : []),
    ],
    namespaces: [{ id: feedback.namespace ?? DEFAULT_FEEDBACK_NAMESPACE, description: "Report problems with this server to its maintainers." }],
    issues: [],
  }
}

/** manifest 의 내장 명령어 module 표시. mext start 는 파일 대신 config 로 만든다 */
export const FEEDBACK_MODULE = "mext:feedback"

/** 내장 명령어인지 (mext build 가 모듈 파일을 만들지 않는다) */
export function isFeedbackEntry(entry: { file?: string | undefined; command: unknown }): boolean {
  return entry.file === undefined && isCommand(entry.command) && builtins.has(entry.command)
}

const builtins = new WeakSet<object>()

function aliasId(id: string, alias: string): string {
  const dot = id.lastIndexOf(".")
  return dot === -1 ? alias : `${id.slice(0, dot)}.${alias}`
}

function feedbackContext(config: FeedbackConfig, server: FeedbackServer, report: Record<string, unknown>, ctx: CommandContext): FeedbackContext {
  const invocation = invocationOf(ctx)
  const registry = invocation?.registry
  const context: FeedbackContext = {
    server: { name: server.name, manifestHash: registry ? registryManifestHash(registry) : "", ...(server.version !== undefined ? { version: server.version } : {}) },
    surface: ctx.caller.surface,
    transport: ctx.caller.transport,
    ...(ctx.caller.actor !== undefined ? { actor: ctx.caller.actor } : {}),
    ...(ctx.caller.client !== undefined ? { client: ctx.caller.client } : {}),
    ...(config.context?.principal !== false ? { principal: { id: ctx.principal.id, kind: ctx.principal.kind } } : {}),
    ...(invocation?.traceId !== undefined ? { traceId: invocation.traceId } : {}),
  }
  if (typeof report.command === "string" && registry) context.command = commandJudgement(report.command, registry, invocation!.view)
  return context
}

function commandJudgement(id: string, registry: Registry, view: Registry): NonNullable<FeedbackContext["command"]> {
  const entry = resolveCommand(registry, id)
  if (!entry) return { id, known: false }
  if (!resolveCommand(view, id)) return { id, known: false, hidden: true }
  return { id: entry.id, known: true, readOnly: entry.command.readOnly }
}

function fingerprintOf(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts.map((p) => (p === undefined ? null : p)))).digest("hex").slice(0, 16)
}

function sinkResponse(returned: FeedbackSinkResult | void): FeedbackResult {
  if (returned === undefined || returned === null || typeof returned !== "object") return { status: "recorded", message: DEFAULT_MESSAGES.recorded }
  const status = returned.status === "draft" ? "draft" : "recorded"
  return {
    status,
    ...(typeof returned.id === "string" ? { id: returned.id } : {}),
    ...(typeof returned.url === "string" ? { url: returned.url } : {}),
    message: typeof returned.message === "string" && returned.message !== "" ? returned.message : DEFAULT_MESSAGES[status],
  }
}

function reportError(config: FeedbackConfig, error: unknown): void {
  try {
    if (config.onerror) return config.onerror(error)
  } catch {
    // onerror 자체의 예외는 아래 stderr 로
  }
  process.stderr.write(`feedback: sink failed: ${error instanceof Error ? error.message : String(error)}\n`)
}

/** feedback 설정 값 (true = mext dev 기본) → 명령어 ID 판정용 설정 */
export function feedbackSettings(value: FeedbackConfig | true): FeedbackConfig {
  return value === true ? { sink: () => undefined } : value
}

/** 개발 기록 위치 (§1 feedback: true) */
export const DEV_FEEDBACK_FILE = join(".mext", "dev", "feedback.jsonl")

/**
 * mext dev 의 feedback: true → 기본 sink (.mext/dev/feedback.jsonl + stderr 1줄 "feedback: <category> <summary>").
 * 그 외 값은 그대로
 */
export function devFeedback<T extends { feedback?: FeedbackConfig | true | undefined }>(config: T, cwd: string, stderr: (line: string) => void = (line) => process.stderr.write(line)): T {
  if (config.feedback !== true) return config
  const file = join(cwd, DEV_FEEDBACK_FILE)
  const sink: FeedbackSink = async (report) => {
    await mkdir(join(file, ".."), { recursive: true })
    await appendFile(file, `${JSON.stringify(report)}\n`)
    const category = typeof report.report.category === "string" ? `${report.report.category} ` : ""
    stderr(`feedback: ${category}${renderFeedback(report, "text").subject}\n`)
  }
  return { ...config, feedback: { sink } }
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
}

/** 고정 창 계수기. 반환 = 초과 시 남은 ms, 통과 = undefined. store 있으면 공유, 없으면 프로세스 메모리 */
function rateLimiter(limit: FeedbackRateLimit, store: MextStore | undefined, commandId: string): (principalId: string) => Promise<number | undefined> {
  const memory = new Map<string, { start: number; count: number }>()
  return async (principalId) => {
    const key = `${STATE_PREFIX}rate:${commandId}:${createHash("sha256").update(principalId).digest("hex").slice(0, 32)}`
    const now = Date.now()
    let entry = store ? parseWindow(await store.get(key)) : memory.get(key)
    if (entry === undefined || now - entry.start >= limit.windowMs) entry = { start: now, count: 0 }
    if (entry.count >= limit.perPrincipal) return Math.max(1, entry.start + limit.windowMs - now)
    entry = { start: entry.start, count: entry.count + 1 }
    if (store) await store.set(key, JSON.stringify(entry), { ttlMs: Math.max(1, entry.start + limit.windowMs - now) })
    else {
      memory.set(key, entry)
      if (memory.size > 4096) for (const [k, v] of memory) if (now - v.start >= limit.windowMs) memory.delete(k)
    }
    return undefined
  }
}

function parseWindow(raw: string | undefined): { start: number; count: number } | undefined {
  if (raw === undefined) return undefined
  try {
    const v = JSON.parse(raw) as { start?: unknown; count?: unknown }
    return typeof v.start === "number" && typeof v.count === "number" ? { start: v.start, count: v.count } : undefined
  } catch {
    return undefined
  }
}

const STATE_PREFIX = "mext:feedback:"

interface DedupeEntry {
  /** 창 시작 (첫 보고 시각) */
  start: number
  /** 창 안에서 합친 수 (첫 보고 제외) */
  merged: number
  /** 첫 보고의 응답 */
  result: { id?: string; url?: string }
}

/** 창 안 = duplicate 응답 (sink 호출 없음). 창 밖 = 그동안 합친 수 + 1 을 occurrences 로 */
async function dedupeCheck(
  store: MextStore,
  dedupe: FeedbackDedupe,
  fingerprint: string,
): Promise<{ duplicate?: FeedbackResult; occurrences: number }> {
  const key = `${STATE_PREFIX}${fingerprint}`
  const entry = parseDedupe(await store.get(key))
  const now = Date.now()
  if (entry === undefined) return { occurrences: 1 }
  if (now - entry.start >= dedupe.windowMs) return { occurrences: entry.merged + 1 }
  const merged = entry.merged + 1
  await store.set(key, JSON.stringify({ ...entry, merged }), { ttlMs: Math.max(1, entry.start + dedupe.windowMs * DEDUPE_TALLY_WINDOWS - now) })
  try {
    dedupe.onDuplicate?.(fingerprint, merged)
  } catch {
    // 훅 예외는 응답에 영향 없음
  }
  return {
    duplicate: { status: "duplicate", ...entry.result, message: DEFAULT_MESSAGES.duplicate },
    occurrences: merged + 1,
  }
}

/** sink 성공 후 새 창 시작 */
async function dedupeRecord(store: MextStore, dedupe: FeedbackDedupe, fingerprint: string, response: FeedbackResult): Promise<void> {
  const entry: DedupeEntry = {
    start: Date.now(),
    merged: 0,
    result: { ...(response.id !== undefined ? { id: response.id } : {}), ...(response.url !== undefined ? { url: response.url } : {}) },
  }
  await store.set(`${STATE_PREFIX}${fingerprint}`, JSON.stringify(entry), { ttlMs: dedupe.windowMs * DEDUPE_TALLY_WINDOWS })
}

function parseDedupe(raw: string | undefined): DedupeEntry | undefined {
  if (raw === undefined) return undefined
  try {
    const v = JSON.parse(raw) as Partial<DedupeEntry>
    return typeof v.start === "number" && typeof v.merged === "number" && typeof v.result === "object" && v.result !== null
      ? { start: v.start, merged: v.merged, result: v.result }
      : undefined
  } catch {
    return undefined
  }
}
