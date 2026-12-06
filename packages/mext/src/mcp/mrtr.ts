import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { inputDeclined, MextError } from "../errors.ts"
import type { AskHandler, AskHandlerRequest } from "../invoke.ts"
import type { JsonSchema } from "../registry.ts"

/**
 * ctx.ask 의 MCP 구현: Multi Round-Trip Requests (MCP 2026-07-28, basic/patterns/mrtr). transport · SDK 무관.
 *
 * stateless: 라운드마다 핸들러를 처음부터 다시 실행한다. ctx.ask 는 호출 순서대로 키 ask-0 · ask-1 · … 를 받고,
 * 답 (재시도의 inputResponses · 이전 라운드의 requestState) 이 있으면 그 값으로 resolve, 없으면 라운드를 멈추고
 * InputRequiredResult (elicitation/create form · url) 를 돌려준다. 서버 메모리에 대기 상태를 두지 않는다.
 * 그래서 ctx.ask 이전의 핸들러 코드는 라운드마다 다시 실행된다 (부작용은 ask 뒤에 둔다).
 *
 * requestState = 이전 라운드에서 받은 답 (2번째 이후 ask 에만 필요). HMAC-SHA256 서명 · 만료 · 바인딩
 * (principal · 도구 · 명령어 · args 다이제스트). 서명만 (암호화 아님): 클라이언트 자신의 답만 담는다.
 */

/** 임베드 elicitation 요청 (InputRequests 의 값). url = ctx.ask kind url (spec §12.4) */
export type ElicitationRequest =
  | { method: "elicitation/create"; params: { mode: "form"; message: string; requestedSchema: JsonSchema } }
  | { method: "elicitation/create"; params: { mode: "url"; message: string; url: string } }

/** MCP InputRequiredResult (tools/call 결과). SDK 타입 비의존 */
export interface InputRequiredResult {
  resultType: "input_required"
  /** 키 = ask-<호출 순서>. 클라이언트는 같은 키로 inputResponses 를 채워 같은 tools/call 을 재시도 */
  inputRequests: Record<string, ElicitationRequest>
  /** 있으면 재시도에 그대로 echo */
  requestState?: string
}

/** 한 라운드의 MRTR 입력. transport 가 요청에서 채운다 */
export interface InputRound {
  /** 요청의 clientCapabilities 에 elicitation (form) 선언. false = confirm · input ask → INPUT_UNAVAILABLE */
  elicitation: boolean
  /** 요청의 clientCapabilities.elicitation.url 선언. false · 없음 = url ask → INPUT_UNAVAILABLE */
  urlElicitation?: boolean
  /** 재시도의 inputResponses (bare ElicitResult). 첫 호출 = undefined */
  inputResponses?: Record<string, unknown>
  /** 재시도의 requestState 원문 */
  requestState?: string
}

export const ASK_KEY_PREFIX = "ask-"

/** confirm 요청의 requestedSchema. 승인 = action accept + content.confirm === true */
export const CONFIRM_REQUESTED_SCHEMA: JsonSchema = {
  type: "object",
  properties: { confirm: { type: "boolean", title: "Confirm", description: "true to proceed" } },
  required: ["confirm"],
}

/** requestState 유효 기간 (사람이 답하는 시간) */
export const REQUEST_STATE_TTL_MS = 600_000

/** requestState 가 묶이는 호출. 다른 주체 · 도구 · 명령어 · args 에서 제시하면 거부 */
export interface RequestStateBinding {
  principal: string
  tool: string
  command: string
  args: unknown
}

export interface RequestStateSigner {
  mint(answers: Record<string, unknown>, binding: RequestStateBinding): string
  /** 검증된 답. 서명 · 만료 · 바인딩 불일치 · 형식 오류 = undefined */
  verify(state: string, binding: RequestStateBinding): Record<string, unknown> | undefined
}

export interface RequestStateSignerOptions {
  /** HMAC 키, 32바이트 이상. 기본 = 프로세스별 임의 키 (여러 인스턴스 배포는 공유 키 필요) */
  key?: string | Uint8Array
  ttlMs?: number
  now?: () => number
}

const STATE_VERSION = "m1"

export function createRequestStateSigner(options: RequestStateSignerOptions = {}): RequestStateSigner {
  const key = options.key === undefined ? randomBytes(32) : Buffer.from(options.key)
  if (key.length < 32) throw new RangeError("requestStateKey must be at least 32 bytes")
  const ttlMs = options.ttlMs ?? REQUEST_STATE_TTL_MS
  const now = options.now ?? Date.now
  const mac = (body: string) => createHmac("sha256", key).update(`mext.requestState:${body}`).digest()
  return {
    mint(answers, binding) {
      const body = b64url(JSON.stringify({ exp: now() + ttlMs, b: bindingDigest(binding), a: answers }))
      return `${STATE_VERSION}.${body}.${b64url(mac(body))}`
    },
    verify(state, binding) {
      const [version, body, signature, ...rest] = state.split(".")
      if (version !== STATE_VERSION || body === undefined || signature === undefined || rest.length > 0) return undefined
      const expected = mac(body)
      const given = Buffer.from(signature, "base64url")
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined
      let payload: { exp?: unknown; b?: unknown; a?: unknown }
      try {
        payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"))
      } catch {
        return undefined
      }
      if (typeof payload.exp !== "number" || payload.exp < now()) return undefined
      if (payload.b !== bindingDigest(binding)) return undefined
      return isPlainObject(payload.a) ? payload.a : undefined
    },
  }
}

export interface AskSession {
  /** invoke 의 ask 로 주입 */
  ask: AskHandler
  /** 답이 없어 이번 라운드를 멈춘 요청 */
  readonly pending: Record<string, ElicitationRequest>
  /** 이번 라운드에서 사용한 답 (다음 requestState 에 실림) */
  readonly used: Record<string, unknown>
  /** 대기 요청이 생기면 abort (핸들러 signal 에 연결) */
  readonly signal: AbortSignal
}

/** 대기 요청이 생겨 라운드를 멈출 때 ask 가 던지는 값. 핸들러가 잡아도 결과는 InputRequiredResult */
export class InputRequiredSignal extends Error {
  constructor() {
    super("Input required: this round stops and the client retries with inputResponses.")
    this.name = "InputRequiredSignal"
  }
}

/** 클라이언트가 선언한 elicitation mode. 선언하지 않은 mode 의 ask = INPUT_UNAVAILABLE (키는 소비) */
export interface ElicitationModes {
  form: boolean
  url: boolean
}

/** 한 라운드의 ask 세션. answers = 재시도의 inputResponses + 검증된 requestState 의 답. modes 기본 = form 만 */
export function createAskSession(
  answers: Record<string, unknown>,
  modes: ElicitationModes = { form: true, url: false },
): AskSession {
  const controller = new AbortController()
  const pending: Record<string, ElicitationRequest> = {}
  const used: Record<string, unknown> = {}
  let index = 0
  const ask: AskHandler = async (request) => {
    const key = `${ASK_KEY_PREFIX}${index++}`
    if (!(request.kind === "url" ? modes.url : modes.form)) throw modeUnavailable(request)
    const response = elicitResult(answers[key])
    if (response === undefined) {
      pending[key] = elicitation(request)
      const signal = new InputRequiredSignal()
      controller.abort(signal)
      throw signal
    }
    used[key] = answers[key]
    return askAnswer(request, response)
  }
  return { ask, pending, used, signal: controller.signal }
}

export function hasPending(session: AskSession): boolean {
  return Object.keys(session.pending).length > 0
}

/** 대기 요청 → InputRequiredResult. 사용한 답이 있으면 서명한 requestState 로 다음 라운드에 넘긴다 */
export function inputRequiredResult(
  session: AskSession,
  signer: RequestStateSigner,
  binding: RequestStateBinding,
): InputRequiredResult {
  const result: InputRequiredResult = { resultType: "input_required", inputRequests: { ...session.pending } }
  if (Object.keys(session.used).length > 0) result.requestState = signer.mint({ ...session.used }, binding)
  return result
}

/**
 * elicitation 결과 → ctx.ask 반환값 (MRTR · task 공통). confirm = accept + content.confirm === true,
 * url = accept, input = accept 의 content (그 외 = INPUT_DECLINED)
 */
export function askAnswer(request: AskHandlerRequest, response: ElicitResultValue): unknown {
  if (request.kind === "confirm") return response.action === "accept" && response.content?.confirm === true
  if (request.kind === "url") return response.action === "accept"
  if (response.action !== "accept") throw inputDeclined(request.command, "input")
  return response.content ?? {}
}

/** elicitation 결과 (inputResponses 의 값) */
export interface ElicitResultValue {
  action: "accept" | "decline" | "cancel"
  content?: Record<string, unknown>
}

/** elicitation 결과 형태 (action) 만 답으로 인정. 그 외 = 답 없음 → 다시 요청 */
export function elicitResult(value: unknown): ElicitResultValue | undefined {
  if (!isPlainObject(value)) return undefined
  const { action, content } = value
  if (action !== "accept" && action !== "decline" && action !== "cancel") return undefined
  return isPlainObject(content) ? { action, content } : { action }
}

/** ctx.ask 요청 → 임베드 elicitation/create (MRTR inputRequests · task inputRequests 공통) */
export function elicitation(request: AskHandlerRequest): ElicitationRequest {
  if (request.kind === "url") {
    // 2026-07-28 = elicitationId 없음 (notifications/elicitation/complete 와 함께 제거). 2025 의 -32042 = dispatch.ts
    const params = { mode: "url" as const, message: request.message, url: request.url }
    return { method: "elicitation/create", params }
  }
  const requestedSchema = request.kind === "confirm" ? CONFIRM_REQUESTED_SCHEMA : elicitationSchema(request.requestedSchema)
  return { method: "elicitation/create", params: { mode: "form", message: request.message, requestedSchema } }
}

/** 클라이언트가 선언하지 않은 mode 의 ask */
export function modeUnavailable(request: AskHandlerRequest): MextError<"INPUT_UNAVAILABLE"> {
  const mode = request.kind === "url" ? "url" : "form"
  return new MextError(
    "INPUT_UNAVAILABLE",
    `${request.command} requested input, but the client does not declare elicitation.${mode}.`,
    { command: request.command, ...(request.kind === "url" ? { url: request.url } : {}) },
  )
}

/** elicitation requestedSchema 는 $schema 를 제외한 평탄 객체 스키마 */
function elicitationSchema(schema: JsonSchema): JsonSchema {
  const { $schema: _schema, ...rest } = schema
  return rest
}

function bindingDigest(binding: RequestStateBinding): string {
  const text = stableStringify([binding.principal, binding.tool, binding.command, binding.args ?? {}])
  return createHash("sha256").update(text).digest("base64url")
}

/** 키 정렬 JSON (args 다이제스트용) */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (isPlainObject(value)) {
    const entries = Object.keys(value)
      .sort()
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
    return `{${entries.join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

function b64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url")
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
