import { VERSION } from "../version-constant.ts"
import type { Icon } from "../icons.ts"

/**
 * 원격 실행용 최소 MCP 클라이언트 (Streamable HTTP, 프로토콜 2026-07-28, stateless).
 * 요청마다 POST 1회: _meta envelope (버전 · clientInfo · clientCapabilities) + MCP-Protocol-Version · Mcp-Method ·
 * Mcp-Name · Mcp-Param-* 헤더. 응답 = application/json 또는 text/event-stream (progress 알림 → onNotification).
 * MRTR (InputRequiredResult) 재시도 루프는 callTool 의 onInputRequired 가 담당.
 * tasks 확장 (§12.6) 선언: tools/call 이 CreateTaskResult (resultType "task") 를 그대로 돌려주고, 폴링 · 답 · 취소 =
 * getTask · updateTask · cancelTask (Mcp-Name = taskId). 폴링 루프는 client/task.ts.
 * subscriptions/listen (mext.md §12.5) = listen: 응답 SSE 를 ack 뒤에도 계속 읽는다 (타입 client subscribe)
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
  title?: string
  description?: string
  icons?: Icon[]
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

/** setTimeout 상한. 넘으면 타이머가 1ms 로 바뀌어 즉시 idle 이 된다 */
const MAX_IDLE_TIMEOUT_MS = 2 ** 31 - 1

export interface ListenOptions extends RequestOptions {
  /** 이 시간 (ms) 동안 아무것도 수신하지 않으면 스트림을 닫는다 (RemoteTransportError stream). 양수, 최대 2^31-1. 초과 · 무효 = TypeError. 미지정 = 제한 없음 */
  idleTimeoutMs?: number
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

/**
 * 전송 실패 종류 (specs/client.md §2.3 details.transport.kind)
 * connect = 연결 실패 (HTTP 응답 없음) · http = JSON-RPC 가 아닌 HTTP 응답 · stream = 응답 스트림이 끝나거나 끊김
 */
export type RemoteTransportKind = "connect" | "http" | "stream"

/** 연결 실패 · JSON-RPC 가 아닌 응답 · 스트림 끊김. kind 없음 = 그 밖의 형식 오류 */
export class RemoteTransportError extends Error {
  readonly kind: RemoteTransportKind | undefined
  /** 받은 HTTP 응답의 상태 (연결 실패 = 없음) */
  readonly status: number | undefined
  constructor(message: string, options?: { cause?: unknown; kind?: RemoteTransportKind; status?: number }) {
    super(message, options)
    this.name = "RemoteTransportError"
    this.kind = options?.kind
    this.status = options?.status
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
  /** clientCapabilities.extensions 에 더할 확장 선언 (예: MCP Apps). 기본 = tasks 만 */
  extensions?: Record<string, unknown>
}

/** tools/list 전체 페이지 + 첫 페이지의 캐시 힌트 (2026-07-28 ttlMs · cacheScope) */
export interface ToolsListResult {
  tools: RemoteTool[]
  ttlMs?: number
  cacheScope?: string
}

/** subscriptions/listen 스트림 종료. client = close · signal, server = 완료 result · 스트림 끝, error = 연결 오류 · JSON-RPC 오류 */
export type ListenEnd = { reason: "client" } | { reason: "server" } | { reason: "error"; error: unknown }

/** ack 를 받은 subscriptions/listen 스트림 */
export interface RemoteListen {
  /** ack (notifications/subscriptions/acknowledged) 의 notifications. ack 없이 완료 = {} */
  readonly acknowledged: Record<string, unknown>
  /** 마지막 수신 시각 (epoch ms). 주석 (keepalive) 포함 모든 수신 */
  readonly lastActivityAt: number
  /** 스트림 종료 (reject 하지 않는다) */
  readonly done: Promise<ListenEnd>
  close(): void
}

export interface RemoteClient {
  readonly url: string
  request(method: string, params?: Record<string, unknown>, options?: RequestOptions): Promise<Record<string, unknown>>
  /**
   * subscriptions/listen. ack 까지 기다린 뒤 스트림을 계속 읽는다 (알림 = onNotification).
   * ack 전 실패 = reject (401 · JSON-RPC 오류 · 연결 실패 · ack 전 abort = signal.reason)
   */
  listen(notifications: Record<string, unknown>, options?: ListenOptions): Promise<RemoteListen>
  listTools(options?: RequestOptions): Promise<RemoteTool[]>
  listToolsResult(options?: RequestOptions): Promise<ToolsListResult>
  /** resources/read (Mcp-Name = uri) */
  readResource(uri: string, options?: RequestOptions): Promise<Record<string, unknown>>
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
  const capabilities = options.extensions
    ? { ...CLIENT_CAPABILITIES, extensions: { ...CLIENT_CAPABILITIES.extensions, ...options.extensions } }
    : CLIENT_CAPABILITIES
  let nextId = 1

  /** POST 1회. 401 = RemoteUnauthorizedError. 응답 본문은 호출자가 읽는다 */
  const send = async (
    method: string,
    params: Record<string, unknown>,
    opts: RequestOptions,
    extraHeaders: Record<string, string>,
  ): Promise<{ res: Response; id: number }> => {
    const id = nextId++
    const meta: Record<string, unknown> = {
      ...(isRecord(params._meta) ? params._meta : {}),
      [META_KEYS.protocolVersion]: PROTOCOL_VERSION,
      [META_KEYS.clientInfo]: clientInfo,
      [META_KEYS.clientCapabilities]: capabilities,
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
      throw new RemoteTransportError(`Cannot reach ${options.url}: ${errorMessage(error)}`, { cause: error, kind: "connect" })
    }

    if (res.status === 401) {
      const payload = await readJson(res)
      const err = isRecord(payload) && isRecord(payload.error) ? payload.error : {}
      throw new RemoteUnauthorizedError(
        typeof err.message === "string" ? err.message : "Authentication required.",
        parseBearerChallenge(res.headers.get("www-authenticate")),
        err.data,
      )
    }
    return { res, id }
  }

  const request = async (
    method: string,
    params: Record<string, unknown> = {},
    opts: RequestOptions = {},
    extraHeaders: Record<string, string> = {},
  ): Promise<Record<string, unknown>> => {
    const { res, id } = await send(method, params, opts, extraHeaders)
    if (isEventStream(res)) {
      return handleMessage(await readSse(res, id, opts), id, res.status)
    }
    return handleMessage(await jsonMessage(res), id, res.status)
  }

  const jsonMessage = async (res: Response): Promise<unknown> => {
    const payload = await readJson(res)
    if (payload === undefined) {
      throw new RemoteTransportError(`${options.url} returned HTTP ${res.status} without a JSON-RPC response.`, { kind: "http", status: res.status })
    }
    return payload
  }

  const listen = async (notifications: Record<string, unknown>, opts: ListenOptions = {}): Promise<RemoteListen> => {
    const { signal, idleTimeoutMs } = opts
    if (idleTimeoutMs !== undefined && !(Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0 && idleTimeoutMs <= MAX_IDLE_TIMEOUT_MS)) {
      throw new TypeError(`idleTimeoutMs must be a positive number up to ${MAX_IDLE_TIMEOUT_MS} (2^31-1 ms).`)
    }
    signal?.throwIfAborted()
    const { res, id } = await send("subscriptions/listen", { notifications }, opts, {})
    if (!isEventStream(res)) {
      // JSON 응답 = 오류 (handleMessage 가 던진다) 또는 ack 없는 완료
      handleMessage(await jsonMessage(res), id, res.status)
      return { acknowledged: {}, lastActivityAt: Date.now(), done: Promise.resolve({ reason: "server" }), close() {} }
    }
    // 수신 시각 · idle 제한. idle 초과 = 스트림을 취소하고 idleError 로 끝낸다
    let lastActivityAt = Date.now()
    let idleError: RemoteTransportError | undefined
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    const disarm = (): void => clearTimeout(idleTimer)
    const arm = (): void => {
      if (idleTimeoutMs === undefined) return
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        idleError = new RemoteTransportError(`Event stream idle for ${idleTimeoutMs} ms.`, { kind: "stream", status: res.status })
        void stream.cancel()
      }, idleTimeoutMs)
    }
    const stream = sseStream(res, () => {
      lastActivityAt = Date.now()
      arm()
    })
    arm()
    let closed = false
    const close = (): void => {
      if (closed) return
      closed = true
      disarm()
      void stream.cancel()
    }
    signal?.addEventListener("abort", close, { once: true })
    const notify = (message: Record<string, unknown>): void => {
      try {
        opts.onNotification?.(message.method as string, isRecord(message.params) ? message.params : {})
      } catch {
        // 수신자 예외는 스트림에 영향 없음
      }
    }

    // ack 까지. 그 전의 완료 result = ack 없는 완료, 오류 = reject
    let acknowledged: Record<string, unknown> | undefined
    try {
      while (acknowledged === undefined) {
        const message = await stream.next()
        if (message === undefined && idleError) throw idleError
        if (message === undefined) throw new RemoteTransportError("Event stream ended before subscriptions/listen was acknowledged.", { kind: "stream", status: res.status })
        if (message.method === "notifications/subscriptions/acknowledged") {
          const params = isRecord(message.params) ? message.params : {}
          acknowledged = isRecord(params.notifications) ? params.notifications : {}
        } else if (isNotification(message)) notify(message)
        else if (message.id === id) {
          handleMessage(message, id, res.status)
          signal?.removeEventListener("abort", close)
          disarm()
          await stream.cancel()
          return { acknowledged: {}, lastActivityAt, done: Promise.resolve({ reason: "server" }), close() {} }
        }
      }
    } catch (error) {
      signal?.removeEventListener("abort", close)
      disarm()
      await stream.cancel()
      if (signal?.aborted) throw signal.reason
      throw error
    }

    const done = (async (): Promise<ListenEnd> => {
      try {
        for (;;) {
          let message: Record<string, unknown> | undefined
          try {
            message = await stream.next()
          } catch (error) {
            return closed ? { reason: "client" } : { reason: "error", error }
          }
          if (closed) return { reason: "client" }
          if (message === undefined) return idleError ? { reason: "error", error: idleError } : { reason: "server" }
          if (isNotification(message)) notify(message)
          else if (message.id === id) {
            try {
              handleMessage(message, id, res.status)
              return { reason: "server" }
            } catch (error) {
              return { reason: "error", error }
            }
          }
        }
      } finally {
        signal?.removeEventListener("abort", close)
        disarm()
        await stream.cancel()
      }
    })()
    return {
      acknowledged,
      get lastActivityAt() {
        return lastActivityAt
      },
      done,
      close,
    }
  }

  const handleMessage = (message: unknown, id: number, status: number): Record<string, unknown> => {
    if (!isRecord(message)) throw new RemoteTransportError(`Invalid JSON-RPC response (HTTP ${status}).`, { kind: "http", status })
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
      throw new RemoteTransportError(`Invalid JSON-RPC response (HTTP ${status}).`, { kind: "http", status })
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
    listen,
    listTools: async (opts) => (await listToolsResult(opts)).tools,
    listToolsResult,
    readResource: (uri, opts) => request("resources/read", { uri }, opts, { "Mcp-Name": uri }),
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

function isEventStream(res: Response): boolean {
  return (res.headers.get("content-type") ?? "").includes("text/event-stream")
}

function isNotification(message: Record<string, unknown>): boolean {
  return typeof message.method === "string" && message.id === undefined
}

/** 응답 스트림에서 id 의 응답 메시지가 올 때까지 읽는다. 알림은 콜백, 응답 후 스트림을 닫는다 */
async function readSse(res: Response, id: number, opts: RequestOptions): Promise<unknown> {
  const stream = sseStream(res)
  try {
    for (let message = await stream.next(); message !== undefined; message = await stream.next()) {
      if (isNotification(message)) {
        try {
          opts.onNotification?.(message.method as string, isRecord(message.params) ? message.params : {})
        } catch {
          // 표시 오류는 응답에 영향 없음
        }
        continue
      }
      if (message.id === id && ("result" in message || "error" in message)) return message
    }
  } catch (error) {
    if (opts.signal?.aborted) throw opts.signal.reason
    throw error
  } finally {
    await stream.cancel()
  }
  if (opts.signal?.aborted) throw opts.signal.reason
  throw new RemoteTransportError("Event stream ended without a response.", { kind: "stream", status: res.status })
}

interface SseStream {
  /** 다음 JSON 객체 메시지 (data 이벤트 1개, JSON 이 아닌 data 는 건너뛴다). 끝 = undefined */
  next(): Promise<Record<string, unknown> | undefined>
  /** 읽기 중단 (진행 중 next = undefined). 여러 번 불러도 된다 */
  cancel(): Promise<void>
}

/** onActivity = 바이트를 받을 때마다 (주석 · keepalive 포함) */
function sseStream(res: Response, onActivity?: () => void): SseStream {
  if (!res.body) throw new RemoteTransportError("Empty event stream.", { kind: "stream", status: res.status })
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ""
  let data: string[] = []
  let ended = false
  const dispatch = (): Record<string, unknown> | undefined => {
    if (data.length === 0) return undefined
    const text = data.join("\n")
    data = []
    try {
      const message: unknown = JSON.parse(text)
      return isRecord(message) ? message : undefined
    } catch {
      return undefined
    }
  }
  /** buffer 의 완성된 줄을 처리. 이벤트 경계에서 메시지가 나오면 그 메시지 */
  const drain = (): Record<string, unknown> | undefined => {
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
    return undefined
  }
  return {
    async next() {
      for (;;) {
        const found = drain()
        if (found !== undefined) return found
        if (ended) return undefined
        let chunk: ReadableStreamReadResult<string>
        try {
          chunk = await reader.read()
        } catch (error) {
          // 응답 도중 끊김 (소켓 오류 · 프록시 종료). 취소 (cancel) 로 인한 오류는 호출부가 closed · signal 로 구분한다
          throw new RemoteTransportError(`Event stream interrupted: ${errorMessage(error)}`, { cause: error, kind: "stream", status: res.status })
        }
        const { done, value } = chunk
        if (!done) onActivity?.()
        if (done) {
          ended = true
          return dispatch()
        }
        buffer += value
      }
    },
    async cancel() {
      ended = true
      buffer = ""
      data = []
      await reader.cancel().catch(() => {})
    },
  }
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
