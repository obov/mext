import { VERSION } from "../version-constant.ts"

/**
 * 원격 실행용 최소 MCP 클라이언트 (Streamable HTTP, 프로토콜 2026-07-28, stateless).
 * 요청마다 POST 1회: _meta envelope (버전 · clientInfo · clientCapabilities) + MCP-Protocol-Version · Mcp-Method ·
 * Mcp-Name · Mcp-Param-* 헤더. 응답 = application/json 또는 text/event-stream (progress 알림 → onNotification).
 * MRTR (InputRequiredResult) 재시도 루프는 callTool 의 onInputRequired 가 담당.
 * tasks 확장 (§12.6) 선언: tools/call 이 CreateTaskResult (resultType "task") 를 그대로 돌려주고, 폴링 · 답 · 취소 =
 * getTask · updateTask · cancelTask (Mcp-Name = taskId). 폴링 루프는 client/task.ts
 */

export const PROTOCOL_VERSION = "2026-07-28"

export const META_KEYS = {
  protocolVersion: "io.modelcontextprotocol/protocolVersion",
  clientInfo: "io.modelcontextprotocol/clientInfo",
  clientCapabilities: "io.modelcontextprotocol/clientCapabilities",
} as const

/** tasks 확장 ID (mcp/tasks.ts TASKS_EXTENSION 과 같은 값. 이 모듈은 서버 SDK 를 import 하지 않는다) */
export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks"

/** 클라이언트가 처리하는 입력 요청 = elicitation form · url (sampling · roots 없음) + tasks 확장 (폴링 · 답 · 취소) */
export const CLIENT_CAPABILITIES = {
  elicitation: { form: {}, url: {} },
  extensions: { [TASKS_EXTENSION_ID]: {} },
} as const

/** MRTR 재시도 상한 (같은 요청의 input_required 연속 횟수) */
export const MAX_INPUT_ROUNDS = 8

export interface RemoteTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  annotations?: Record<string, unknown>
  _meta?: Record<string, unknown>
}

export interface CallToolResult {
  content?: unknown[]
  structuredContent?: unknown
  isError?: boolean
  [key: string]: unknown
}

/** InputRequiredResult (resultType: input_required) */
export interface InputRequired {
  inputRequests?: Record<string, InputRequestObject>
  requestState?: string
}

export interface InputRequestObject {
  method: string
  params?: Record<string, unknown>
}

/** 입력 요청 key → 응답 (ElicitResult 등). 이번 라운드 요청에 대한 것만 */
export type InputResponses = Record<string, unknown>

export interface RequestOptions {
  signal?: AbortSignal
  /** 서버 → 클라이언트 알림 (notifications/progress 등) */
  onNotification?: (method: string, params: Record<string, unknown>) => void
  /** _meta.progressToken. 있으면 서버가 SSE 로 응답 */
  progressToken?: string | number
}

export interface CallToolOptions extends RequestOptions {
  /** input_required 응답 처리 → 이번 라운드의 inputResponses. 없으면 RemoteInputRequiredError */
  onInputRequired?: (request: InputRequired, round: number) => Promise<InputResponses>
  /** tools/call 요청 params._meta 에 실을 값 (예: 확인 표시 "dev.mext/approval"). 재시도 라운드에도 같은 값 */
  meta?: Record<string, unknown>
}

/** HTTP 401. challenge = WWW-Authenticate 파싱 결과, data = JSON-RPC error.data (mext 는 UNAUTHENTICATED toJSON) */
export class RemoteUnauthorizedError extends Error {
  readonly challenge: BearerChallenge
  readonly data: unknown
  constructor(message: string, challenge: BearerChallenge, data: unknown) {
    super(message)
    this.name = "RemoteUnauthorizedError"
    this.challenge = challenge
    this.data = data
  }
}

/** JSON-RPC 오류 응답 (HTTP 400 · 403 · 500 포함) */
export class RemoteRpcError extends Error {
  readonly code: number
  readonly data: unknown
  readonly status: number
  constructor(message: string, code: number, data: unknown, status: number) {
    super(message)
    this.name = "RemoteRpcError"
    this.code = code
    this.data = data
    this.status = status
  }
}

/** 연결 실패 · JSON-RPC 가 아닌 응답 */
export class RemoteTransportError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "RemoteTransportError"
  }
}

/** onInputRequired 없이 input_required 를 받음 · 라운드 상한 초과 */
export class RemoteInputRequiredError extends Error {
  readonly request: InputRequired
  constructor(message: string, request: InputRequired) {
    super(message)
    this.name = "RemoteInputRequiredError"
    this.request = request
  }
}

export interface RemoteClientOptions {
  /** MCP 엔드포인트 (http(s)://host/mcp) */
  url: string
  /** 요청마다 호출. 없으면 Authorization 헤더 없음 */
  token?: () => string | undefined | Promise<string | undefined>
  fetch?: typeof fetch
  clientInfo?: { name: string; version: string }
}

/** tools/list 전체 페이지 + 첫 페이지의 캐시 힌트 (2026-07-28 ttlMs · cacheScope) */
export interface ToolsListResult {
  tools: RemoteTool[]
  ttlMs?: number
  cacheScope?: string
}

export interface RemoteClient {
  readonly url: string
  request(method: string, params?: Record<string, unknown>, options?: RequestOptions): Promise<Record<string, unknown>>
  listTools(options?: RequestOptions): Promise<RemoteTool[]>
  listToolsResult(options?: RequestOptions): Promise<ToolsListResult>
  callTool(tool: RemoteTool, args: Record<string, unknown>, options?: CallToolOptions): Promise<CallToolResult>
  /** tasks/get (Mcp-Name = taskId) */
  getTask(taskId: string, options?: RequestOptions): Promise<Record<string, unknown>>
  /** tasks/update { taskId, inputResponses } */
  updateTask(taskId: string, inputResponses: InputResponses, options?: RequestOptions): Promise<void>
  /** tasks/cancel { taskId } */
  cancelTask(taskId: string, options?: RequestOptions): Promise<void>
}

export function createRemoteClient(options: RemoteClientOptions): RemoteClient {
  const doFetch = options.fetch ?? fetch
  const clientInfo = options.clientInfo ?? { name: "mext", version: VERSION }
  let nextId = 1

  const request = async (
    method: string,
    params: Record<string, unknown> = {},
    opts: RequestOptions = {},
    extraHeaders: Record<string, string> = {},
  ): Promise<Record<string, unknown>> => {
    const id = nextId++
    const meta: Record<string, unknown> = {
      ...(isRecord(params._meta) ? params._meta : {}),
      [META_KEYS.protocolVersion]: PROTOCOL_VERSION,
      [META_KEYS.clientInfo]: clientInfo,
      [META_KEYS.clientCapabilities]: CLIENT_CAPABILITIES,
    }
    if (opts.progressToken !== undefined) meta.progressToken = opts.progressToken
    const body = { jsonrpc: "2.0", id, method, params: { ...params, _meta: meta } }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...extraHeaders,
    }
    const token = await options.token?.()
    if (token) headers.Authorization = `Bearer ${token}`

    let res: Response
    try {
      res = await doFetch(options.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        ...(opts.signal ? { signal: opts.signal } : {}),
      })
    } catch (error) {
      if (opts.signal?.aborted) throw error
      throw new RemoteTransportError(`Cannot reach ${options.url}: ${errorMessage(error)}`, { cause: error })
    }

    const type = res.headers.get("content-type") ?? ""
    if (res.status === 401) {
      const payload = await readJson(res)
      const err = isRecord(payload) && isRecord(payload.error) ? payload.error : {}
      throw new RemoteUnauthorizedError(
        typeof err.message === "string" ? err.message : "Authentication required.",
        parseBearerChallenge(res.headers.get("www-authenticate")),
        err.data,
      )
    }
    if (type.includes("text/event-stream")) {
      return handleMessage(await readSse(res, id, opts), id, res.status)
    }
    const payload = await readJson(res)
    if (payload === undefined) {
      throw new RemoteTransportError(`${options.url} returned HTTP ${res.status} without a JSON-RPC response.`)
    }
    return handleMessage(payload, id, res.status)
  }

  const handleMessage = (message: unknown, id: number, status: number): Record<string, unknown> => {
    if (!isRecord(message)) throw new RemoteTransportError(`Invalid JSON-RPC response (HTTP ${status}).`)
    if (isRecord(message.error)) {
      const e = message.error
      throw new RemoteRpcError(
        typeof e.message === "string" ? e.message : "JSON-RPC error",
        typeof e.code === "number" ? e.code : -32_603,
        e.data,
        status,
      )
    }
    if (message.id !== id || !isRecord(message.result)) {
      throw new RemoteTransportError(`Invalid JSON-RPC response (HTTP ${status}).`)
    }
    return message.result
  }

  const listToolsResult = async (opts: RequestOptions = {}): Promise<ToolsListResult> => {
    const tools: RemoteTool[] = []
    const out: ToolsListResult = { tools }
    let cursor: string | undefined
    for (let page = 0; page < 100; page++) {
      const result = await request("tools/list", cursor === undefined ? {} : { cursor }, opts)
      if (page === 0) {
        if (typeof result.ttlMs === "number" && Number.isFinite(result.ttlMs) && result.ttlMs >= 0) out.ttlMs = result.ttlMs
        if (typeof result.cacheScope === "string") out.cacheScope = result.cacheScope
      }
      if (Array.isArray(result.tools)) {
        for (const t of result.tools) if (isRecord(t) && typeof t.name === "string") tools.push(t as unknown as RemoteTool)
      }
      if (typeof result.nextCursor !== "string" || result.nextCursor === "") break
      cursor = result.nextCursor
    }
    return out
  }

  const callTool = async (
    tool: RemoteTool,
    args: Record<string, unknown>,
    opts: CallToolOptions = {},
  ): Promise<CallToolResult> => {
    const headers: Record<string, string> = { "Mcp-Name": tool.name, ...paramHeaders(tool, args) }
    let retry: { inputResponses?: InputResponses; requestState?: string } = {}
    const meta = opts.meta ? { _meta: opts.meta } : {}
    for (let round = 0; ; round++) {
      const result = await request("tools/call", { name: tool.name, arguments: args, ...retry, ...meta }, opts, headers)
      if (result.resultType !== "input_required") return result as CallToolResult
      const required: InputRequired = {}
      if (isRecord(result.inputRequests)) required.inputRequests = result.inputRequests as InputRequired["inputRequests"]
      if (typeof result.requestState === "string") required.requestState = result.requestState
      if (!opts.onInputRequired) throw new RemoteInputRequiredError(`${tool.name} requires input.`, required)
      if (round >= MAX_INPUT_ROUNDS) {
        throw new RemoteInputRequiredError(`${tool.name} still required input after ${MAX_INPUT_ROUNDS} rounds.`, required)
      }
      // 요청이 있으면 응답을 만든 뒤 재시도. requestState 는 그대로 되돌려 보내고, 없으면 보내지 않는다
      const responses = required.inputRequests ? await opts.onInputRequired(required, round) : undefined
      retry = {}
      if (responses !== undefined) retry.inputResponses = responses
      if (required.requestState !== undefined) retry.requestState = required.requestState
    }
  }

  /** tasks/* = Mcp-Name 헤더 = taskId (SDK 검증, 없으면 400) */
  const taskRequest = (method: string, taskId: string, params: Record<string, unknown>, opts: RequestOptions = {}) =>
    request(method, { taskId, ...params }, opts, { "Mcp-Name": taskId })

  return {
    url: options.url,
    request: (method, params, opts) => request(method, params, opts),
    listTools: async (opts) => (await listToolsResult(opts)).tools,
    listToolsResult,
    callTool,
    getTask: (taskId, opts) => taskRequest("tasks/get", taskId, {}, opts),
    updateTask: async (taskId, inputResponses, opts) => {
      await taskRequest("tasks/update", taskId, { inputResponses }, opts)
    },
    cancelTask: async (taskId, opts) => {
      await taskRequest("tasks/cancel", taskId, {}, opts)
    },
  }
}

/** inputSchema 의 x-mcp-header 속성 → Mcp-Param-<Name> 헤더 (SEP-2243). 문자열 · 숫자 · boolean 값만 */
function paramHeaders(tool: RemoteTool, args: Record<string, unknown>): Record<string, string> {
  const props = tool.inputSchema?.properties
  if (!isRecord(props)) return {}
  const out: Record<string, string> = {}
  for (const [key, schema] of Object.entries(props)) {
    if (!isRecord(schema) || typeof schema["x-mcp-header"] !== "string") continue
    const value = args[key]
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      out[`Mcp-Param-${schema["x-mcp-header"]}`] = String(value)
    }
  }
  return out
}

/* SSE */

/** 응답 스트림에서 id 의 응답 메시지가 올 때까지 읽는다. 알림은 콜백, 응답 후 스트림을 닫는다 */
async function readSse(res: Response, id: number, opts: RequestOptions): Promise<unknown> {
  if (!res.body) throw new RemoteTransportError("Empty event stream.")
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ""
  let data: string[] = []
  const dispatch = (): unknown => {
    if (data.length === 0) return undefined
    const text = data.join("\n")
    data = []
    let message: unknown
    try {
      message = JSON.parse(text)
    } catch {
      return undefined
    }
    if (!isRecord(message)) return undefined
    if (typeof message.method === "string" && message.id === undefined) {
      try {
        opts.onNotification?.(message.method, isRecord(message.params) ? message.params : {})
      } catch {
        // 표시 오류는 응답에 영향 없음
      }
      return undefined
    }
    if (message.id === id && ("result" in message || "error" in message)) return message
    return undefined
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += value
      let nl: number
      while ((nl = buffer.search(/\r\n|\r|\n/)) >= 0) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + (buffer.startsWith("\r\n", nl) ? 2 : 1))
        if (line === "") {
          const found = dispatch()
          if (found !== undefined) return found
          continue
        }
        if (line.startsWith(":")) continue
        const colon = line.indexOf(":")
        const field = colon < 0 ? line : line.slice(0, colon)
        let value = colon < 0 ? "" : line.slice(colon + 1)
        if (value.startsWith(" ")) value = value.slice(1)
        if (field === "data") data.push(value)
      }
    }
    const found = dispatch()
    if (found !== undefined) return found
  } finally {
    await reader.cancel().catch(() => {})
  }
  if (opts.signal?.aborted) throw opts.signal.reason
  throw new RemoteTransportError("Event stream ended without a response.")
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => "")
  if (text === "") return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/* WWW-Authenticate */

export interface BearerChallenge {
  /** Bearer challenge 가 있었는지 */
  bearer: boolean
  error?: string
  scope?: string
  resourceMetadata?: string
}

/** WWW-Authenticate 의 Bearer challenge 파라미터 (RFC 6750 · RFC 9728 resource_metadata) */
export function parseBearerChallenge(header: string | null): BearerChallenge {
  if (!header) return { bearer: false }
  const m = /(?:^|,\s*)Bearer\b(.*)$/i.exec(header)
  if (!m) return { bearer: false }
  const params: Record<string, string> = {}
  const re = /([A-Za-z_][\w-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g
  for (let p = re.exec(m[1]!); p !== null; p = re.exec(m[1]!)) {
    params[p[1]!.toLowerCase()] = p[2] !== undefined ? p[2].replace(/\\(.)/g, "$1") : p[3]!
  }
  const out: BearerChallenge = { bearer: true }
  if (params.error !== undefined) out.error = params.error
  if (params.scope !== undefined) out.scope = params.scope
  if (params.resource_metadata !== undefined) out.resourceMetadata = params.resource_metadata
  return out
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause
    return cause instanceof Error && cause.message ? cause.message : error.message
  }
  return String(error)
}
