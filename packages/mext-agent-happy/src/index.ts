import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { request, type ClientRequest, type IncomingMessage } from "node:http"
import type { AgentClient, AgentEvent, AgentPluginContext } from "@obov/mext/inspect"

/**
 * Happy 봇 plugin (specs/inspector.md §7.1): Happy Agent 의 에이전트 (봇) 하나에게 지시하는 AgentClient.
 * Happy 데몬의 REST API (Unix socket) 로 메시지를 보내고, 이벤트 스트림의 run.finished 로 끝을 안다.
 *
 * 호출하는 경로는 세 개뿐이다: POST /v0/agents/:agentId/send · GET /v0/events/stream · GET /v0/agents/:agentId/mode.
 * 데몬 토큰 (데몬 전체 권한) 은 요청할 때마다 파일에서 읽어 Authorization 헤더로만 쓰고, 내보내는 어떤 문자열에도 싣지 않는다
 */

export interface HappyAgentOptions {
  /** 지시할 에이전트 (봇) 의 ID. 이 하나에게만 보낸다 */
  agentId: string
  /** Happy 데몬의 Unix socket 경로 (standalone 데몬의 paths.socketPath) */
  socketPath: string
  /** 데몬 토큰 파일 경로 (paths.tokenPath). 값이 아니라 경로 */
  tokenFile: string
  /** 이벤트 스트림에 이만큼 아무것도 오지 않으면 끊긴 것으로 본다 (기본 45초. 데몬은 15초마다 heartbeat 를 보낸다) */
  silenceMs?: number
  /** 다시 연결하기 전 기다리는 시간 (기본 500ms, 실패가 이어지면 5초까지 늘어난다) */
  retryMs?: number
  /**
   * 진단용: 설정한 에이전트의 이벤트마다 종류와 모양만 알린다 (run 상태 · 메시지 역할 · 블록 종류와 상태 · 도구 이름).
   * 본문 (말 · 도구 인자 · 결과) 과 다른 에이전트의 이벤트는 싣지 않는다
   */
  trace?: (line: string) => void
}

/** 에이전트의 mode (마지막 메시지의 모델 · 권한 모드). send 가 그대로 돌려보낸다 */
export interface HappyMode {
  providerId: string
  modelId: string
  effort: string
  serviceTier: string | null
  permissionMode: string
}

export interface HappyAgentClient extends AgentClient {
  /** 지금의 mode (GET /v0/agents/:agentId/mode). 지시를 보내기 전에 권한 모드를 확인할 때 */
  mode(): Promise<HappyMode>
}

export const ENV_AGENT_ID = "MEXT_HAPPY_AGENT_ID"
export const ENV_SOCKET = "MEXT_HAPPY_SOCKET"
export const ENV_TOKEN_FILE = "MEXT_HAPPY_TOKEN_FILE"

const REDACTED = "[redacted]"
/** Happy API 의 ID 형식 (API.md Identifiers) */
const ID = /^[a-z][a-z0-9]{1,95}$/
/** 응답 본문 상한 (mode · send · 오류 본문) */
const BODY_LIMIT = 1024 * 1024
/** tool 이벤트의 input · output 상한 (JSON 문자 수). 넘으면 앞부분만 */
const VALUE_LIMIT = 8_000
const PREVIEW = 2_000
const MAX_RETRY_MS = 5_000
/** 이만큼 이어서 다시 연결에 실패하면 error 이벤트를 한 번 알린다 (연결 시도는 계속한다) */
const OUTAGE_AFTER = 3

type Route = "send" | "mode" | "stream"

type Mode = HappyMode

interface Block {
  type?: unknown
  text?: unknown
  [key: string]: unknown
}

/** 이 plugin 이 보낸 메시지를 받아들인 run 하나 */
interface Run {
  /** 가장 최근에 보낸 지시의 run 인가. 아니면 (기다림이 끝난 예전 지시) 아무것도 내보내지 않는다 */
  current: boolean
  /** agent 메시지 (받은 순서) → content 블록 */
  messages: Map<string, Block[]>
  /** 이미 알린 tool_call 블록 ID */
  tools: Set<string>
}

/** mext inspect run --agent packages/mext-agent-happy/src/index.ts (환경변수 3개) */
export default function plugin(context: AgentPluginContext): HappyAgentClient {
  const read = (name: string): string => context.env[name]?.trim() ?? ""
  const missing = [ENV_AGENT_ID, ENV_SOCKET, ENV_TOKEN_FILE].filter((name) => read(name) === "")
  if (missing.length > 0) {
    throw new Error(
      `Happy agent plugin: set ${missing.join(", ")} (${ENV_AGENT_ID} = the bot's agent ID, ${ENV_SOCKET} = the Happy daemon socket path, ${ENV_TOKEN_FILE} = the path of the daemon token file)`,
    )
  }
  return happyAgent({ agentId: read(ENV_AGENT_ID), socketPath: read(ENV_SOCKET), tokenFile: read(ENV_TOKEN_FILE) })
}

export function happyAgent(options: HappyAgentOptions): HappyAgentClient {
  const { agentId, socketPath, tokenFile } = options
  if (!ID.test(agentId)) throw new Error(`Happy agent plugin: "${agentId}" is not a Happy agent ID (lowercase letters and digits)`)
  const silenceMs = options.silenceMs ?? 45_000
  const baseRetryMs = options.retryMs ?? 500
  const paths: Record<Route, string> = {
    send: `/v0/agents/${agentId}/send`,
    mode: `/v0/agents/${agentId}/mode`,
    stream: "/v0/events/stream",
  }

  /* 토큰: 요청할 때마다 파일에서 읽는다. 값은 이 두 함수 밖으로 나가지 않는다 */

  const readToken = (): string => {
    let token: string
    try {
      token = readFileSync(tokenFile, "utf8").trim()
    } catch (error) {
      throw new Error(`cannot read the Happy token file ${tokenFile} (${codeOf(error)})`)
    }
    if (token === "") throw new Error(`the Happy token file ${tokenFile} is empty`)
    return token
  }
  /** 내보내는 문자열에서 토큰 값을 가린다 (에이전트가 토큰 파일을 읽어 말한 경우까지) */
  const safe = (text: string): string => {
    let token: string
    try {
      token = readToken()
    } catch {
      return text
    }
    return text.includes(token) ? text.split(token).join(REDACTED) : text
  }
  const safeValue = (value: unknown): unknown => {
    if (typeof value === "string") return safe(value)
    if (Array.isArray(value)) return value.map(safeValue)
    if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, safeValue(v)]))
    return value
  }

  /* 요청: 경로는 paths 의 세 개뿐 (Route 로만 고른다) */

  const open = (route: Route, method: "GET" | "POST", init: { body?: string; headers?: Record<string, string> } = {}): { req: ClientRequest; response: Promise<IncomingMessage> } => {
    const token = readToken()
    const req = request({
      socketPath,
      method,
      path: paths[route],
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body !== undefined ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(init.body)) } : {}),
        ...init.headers,
      },
    })
    const response = new Promise<IncomingMessage>((resolve, reject) => {
      req.on("response", resolve)
      req.on("error", (error) => reject(new Error(`cannot reach the Happy daemon at ${socketPath} (${codeOf(error)})`)))
    })
    req.end(init.body)
    return { req, response }
  }

  /** JSON 요청. 2xx 가 아니면 status · code · 메시지로 throw (본문의 다른 내용은 싣지 않는다) */
  const json = async (route: Route, method: "GET" | "POST", body?: unknown): Promise<unknown> => {
    const { response } = open(route, method, body !== undefined ? { body: JSON.stringify(body) } : {})
    const res = await response
    const text = await readBody(res)
    const status = res.statusCode ?? 0
    let parsed: unknown
    try {
      parsed = text === "" ? undefined : JSON.parse(text)
    } catch {
      parsed = undefined
    }
    if (status < 200 || status >= 300) throw new Error(safe(`Happy daemon answered ${describeFailure(status, parsed)} (${method} ${route})`))
    return parsed
  }

  const getMode = async (): Promise<Mode> => {
    const body = await json("mode", "GET")
    const mode = isRecord(body) ? body.mode : undefined
    if (mode === null || mode === undefined) {
      throw new Error(`Happy agent ${agentId} has no mode yet: send it one message in Happy first (its model and permission mode come from the last message)`)
    }
    if (
      !isRecord(mode) ||
      typeof mode.providerId !== "string" ||
      typeof mode.modelId !== "string" ||
      typeof mode.effort !== "string" ||
      typeof mode.permissionMode !== "string" ||
      (mode.serviceTier !== null && typeof mode.serviceTier !== "string")
    ) {
      throw new Error(`Happy daemon returned a mode this plugin does not understand (GET mode)`)
    }
    // send 는 이 다섯 필드만 받는다 (그 외 = 400)
    return { providerId: mode.providerId, modelId: mode.modelId, effort: mode.effort, serviceTier: mode.serviceTier, permissionMode: mode.permissionMode }
  }

  /* 이벤트 */

  const listeners = new Set<(event: AgentEvent) => void>()
  const emit = (event: AgentEvent): void => {
    for (const listener of listeners) {
      try {
        listener(event)
      } catch {
        // 구독자의 예외는 수신에 영향을 주지 않는다
      }
    }
  }
  const fail = (message: string): void => emit({ type: "error", message: safe(message) })

  /** 보냈지만 아직 run 이 받아들이지 않은 메시지 ID */
  const pending = new Set<string>()
  /** 가장 최근에 보낸 메시지 ID */
  let latest: string | undefined
  const runs = new Map<string, Run>()

  const accepted = (ids: unknown, runId: unknown): void => {
    if (!Array.isArray(ids) || typeof runId !== "string") return
    for (const id of ids) {
      if (typeof id !== "string" || !pending.delete(id)) continue
      const run = runs.get(runId) ?? { current: false, messages: new Map(), tools: new Set() }
      if (id === latest) run.current = true
      runs.set(runId, run)
    }
  }

  const reportTools = (run: Run, content: readonly Block[]): void => {
    if (!run.current) return
    for (const block of content) {
      if (block.type !== "tool_call" || typeof block.id !== "string" || run.tools.has(block.id)) continue
      if (block.status !== "completed" && block.status !== "failed") continue
      run.tools.add(block.id)
      const ok = block.status === "completed"
      // 실패했고 결과가 없으면 검토 결과 (거부 이유) 를 대신 보여 준다
      const output = block.result !== undefined ? block.result : !ok && block.review !== undefined ? { review: block.review } : undefined
      emit({
        type: "tool",
        name: typeof block.name === "string" ? safe(block.name) : "(unknown)",
        ...(block.arguments !== undefined ? { input: clip(safeValue(block.arguments)) } : {}),
        ...(output !== undefined ? { output: clip(safeValue(output)) } : {}),
        ok,
      })
    }
  }

  const finish = (runId: string, problem: string | undefined): void => {
    const run = runs.get(runId)
    if (!run) return
    runs.delete(runId)
    if (!run.current) return
    for (const content of run.messages.values()) {
      for (const block of content) {
        if (block.type === "text" && typeof block.text === "string" && block.text.trim() !== "") emit({ type: "text", text: safe(block.text) })
      }
    }
    if (problem === undefined) emit({ type: "idle" })
    else fail(problem)
  }

  /** 이벤트 하나 (envelope 의 type · payload). 설정한 에이전트의 것이 아니면 버린다 */
  const onEvent = (type: string, envelope: unknown): void => {
    const payload = isRecord(envelope) ? envelope.payload : undefined
    if (!isRecord(payload) || payload.agentId !== agentId) return
    if (options.trace) {
      try {
        options.trace(safe(shapeOf(type, payload)))
      } catch {
        // 진단 출력의 예외는 수신에 영향을 주지 않는다
      }
    }
    if (type === "run.started") {
      accepted(payload.acceptedMessageIds, isRecord(payload.run) ? payload.run.id : undefined)
    } else if (type === "run.boundary") {
      // 사람이 끼어들어 run 이 끝나고 다음 run 이 시작됐다
      const finished = isRecord(payload.finishedRun) ? payload.finishedRun.id : undefined
      if (typeof finished === "string") finish(finished, "the run was interrupted: someone steered the agent while it worked on this instruction")
      accepted(payload.acceptedMessageIds, isRecord(payload.startedRun) ? payload.startedRun.id : undefined)
    } else if (type === "run.finished") {
      const run = isRecord(payload.run) ? payload.run : undefined
      if (!run || typeof run.id !== "string") return
      finish(run.id, run.status === "completed" ? undefined : `the agent's run ended as ${String(run.status)} (reason: ${String(run.reason)})`)
    } else if (type === "message.created" || type === "message.updated") {
      const run = typeof payload.runId === "string" ? runs.get(payload.runId) : undefined
      const message = isRecord(payload.message) ? payload.message : undefined
      if (!run || !message || message.role !== "agent" || typeof message.id !== "string" || !Array.isArray(message.content)) return
      const content = (message.content as unknown[]).filter(isRecord).map((block) => ({ ...block }))
      run.messages.set(message.id, content)
      reportTools(run, content)
    } else if (type === "message.delta") {
      const run = typeof payload.runId === "string" ? runs.get(payload.runId) : undefined
      const content = run && typeof payload.messageId === "string" ? run.messages.get(payload.messageId) : undefined
      const block = content && typeof payload.blockIndex === "number" ? content[payload.blockIndex] : undefined
      if (!block || typeof block.text !== "string" || typeof payload.offset !== "number" || typeof payload.append !== "string") return
      block.text = applyDelta(block.text, payload.offset, payload.append)
    } else if (type === "message.deleted") {
      const run = typeof payload.runId === "string" ? runs.get(payload.runId) : undefined
      if (run && typeof payload.messageId === "string") run.messages.delete(payload.messageId)
    }
  }

  /* 이벤트 스트림 연결 */

  let closed = false
  let started = false
  /** 다시 연결할 때 이어 받을 위치 (마지막 이벤트의 cursor. 이벤트 전에는 hello 의 cursor) */
  let cursor: string | undefined
  let active: ClientRequest | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let silenceTimer: ReturnType<typeof setTimeout> | undefined
  let failures = 0
  let ready: { resolve: () => void; reject: (error: Error) => void } | undefined

  const working = (): boolean => pending.size > 0 || [...runs.values()].some((run) => run.current)

  const retry = (reason: string): void => {
    clearTimeout(silenceTimer)
    active?.destroy()
    active = undefined
    if (closed) return
    failures++
    // 처음 연결 (connect) 의 실패는 바로 알린다
    if (ready) {
      ready.reject(new Error(safe(reason)))
      ready = undefined
      closed = true
      return
    }
    if (failures === OUTAGE_AFTER && working()) fail(`lost the Happy event stream: ${reason}`)
    retryTimer = setTimeout(connectStream, Math.min(baseRetryMs * 2 ** (failures - 1), MAX_RETRY_MS))
  }

  /** 다시 연결하지 않는 실패 (인증 · 이벤트 유실) */
  const fatal = (reason: string): void => {
    clearTimeout(silenceTimer)
    active?.destroy()
    active = undefined
    closed = true
    if (ready) {
      ready.reject(new Error(safe(reason)))
      ready = undefined
    } else fail(reason)
  }

  function connectStream(): void {
    if (closed) return
    let opened: { req: ClientRequest; response: Promise<IncomingMessage> }
    try {
      opened = open("stream", "GET", { headers: { Accept: "text/event-stream", ...(cursor !== undefined ? { "Last-Event-ID": cursor } : {}) } })
    } catch (error) {
      return retry(messageOf(error))
    }
    const { req } = opened
    active = req
    const alive = (): void => {
      clearTimeout(silenceTimer)
      silenceTimer = setTimeout(() => {
        if (active === req) retry(`no data for ${silenceMs} ms`)
      }, silenceMs)
    }
    alive()
    opened.response.then(
      (res) => {
        if (active !== req) return void res.destroy()
        const status = res.statusCode ?? 0
        if (status !== 200) {
          void readBody(res).then((text) => {
            if (active !== req) return
            let parsed: unknown
            try {
              parsed = JSON.parse(text)
            } catch {
              parsed = undefined
            }
            const reason = `Happy daemon refused the event stream: ${describeFailure(status, parsed)}`
            if (status === 401 || status === 403) fatal(reason)
            else retry(reason)
          })
          return
        }
        let buffer = ""
        res.setEncoding("utf8")
        res.on("data", (chunk: string) => {
          if (active !== req) return
          alive()
          buffer += chunk.replaceAll("\r\n", "\n")
          let end: number
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            const frame = buffer.slice(0, end)
            buffer = buffer.slice(end + 2)
            onFrame(frame, req)
            if (active !== req) return
          }
        })
        const ended = (): void => {
          if (active === req) retry("the event stream closed")
        }
        res.on("end", ended)
        res.on("error", ended)
        res.on("close", ended)
      },
      (error: unknown) => {
        if (active === req) retry(messageOf(error))
      },
    )
  }

  /** SSE 프레임 하나: event · data (여러 줄) · id. 주석 (":" 로 시작) = heartbeat */
  function onFrame(frame: string, req: ClientRequest): void {
    let type = "message"
    let id: string | undefined
    const data: string[] = []
    for (const line of frame.split("\n")) {
      if (line === "" || line.startsWith(":")) continue
      const colon = line.indexOf(":")
      const field = colon < 0 ? line : line.slice(0, colon)
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "")
      if (field === "event") type = value
      else if (field === "data") data.push(value)
      else if (field === "id") id = value
    }
    if (data.length === 0) return
    let body: unknown
    try {
      body = JSON.parse(data.join("\n"))
    } catch {
      return
    }
    if (type === "hello") {
      const hello = isRecord(body) ? body : {}
      // gap = 넘겨 준 cursor 뒤의 이벤트가 유실됐다. 진행 중인 지시의 끝을 놓쳤을 수 있다
      if (cursor !== undefined && hello.gap === true && working()) {
        if (active === req) fatal("the Happy event stream lost events (gap) while the agent was working: the end of this instruction may have been missed")
        return
      }
      if (typeof hello.cursor === "string" && (cursor === undefined || hello.gap === true)) cursor = hello.cursor
      failures = 0
      ready?.resolve()
      ready = undefined
      return
    }
    if (id !== undefined && id !== "") cursor = id
    else if (isRecord(body) && typeof body.cursor === "string") cursor = body.cursor
    onEvent(type, body)
  }

  return {
    name: `happy:${agentId}`,
    mode: getMode,
    async connect(connectOptions = {}) {
      if (started) return
      const signal = connectOptions.signal
      if (signal?.aborted) throw new Error("cancelled")
      // 에이전트 · 토큰 확인 (mode 가 없으면 여기서 안내)
      await getMode()
      started = true
      closed = false
      try {
        await new Promise<void>((resolve, reject) => {
          ready = { resolve, reject }
          signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true })
          connectStream()
        })
      } catch (error) {
        started = false
        closed = true
        clearTimeout(silenceTimer)
        clearTimeout(retryTimer)
        active?.destroy()
        active = undefined
        ready = undefined
        throw error
      }
    },
    async send(message) {
      if (!started || closed) throw new Error("the Happy agent plugin is not connected (connect() first)")
      const mode = await getMode()
      // 메시지 ID = 소문자 + 숫자 (API.md Identifiers)
      const id = `mx${randomBytes(12).toString("hex")}`
      const previous = latest
      pending.add(id)
      latest = id
      // 예전 지시의 run 은 더 이상 내보내지 않는다
      for (const run of runs.values()) run.current = false
      try {
        await json("send", "POST", { id, text: message.text, delivery: "queue", mode })
      } catch (error) {
        pending.delete(id)
        latest = previous
        throw error
      }
    },
    onEvent(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    async close() {
      closed = true
      started = false
      clearTimeout(silenceTimer)
      clearTimeout(retryTimer)
      active?.destroy()
      active = undefined
      pending.clear()
      runs.clear()
    },
  }
}

/** 진단용 한 줄: 이벤트 종류와 모양 (본문 없음) */
function shapeOf(type: string, payload: Record<string, unknown>): string {
  const parts: string[] = [type]
  for (const key of ["run", "finishedRun", "startedRun"]) {
    const run = payload[key]
    if (isRecord(run)) parts.push(`${key}=${String(run.id)}:${String(run.status)}/${String(run.reason)}${typeof run.kind === "string" ? `/${run.kind}` : ""}`)
  }
  if (typeof payload.runId === "string" || payload.runId === null) parts.push(`runId=${String(payload.runId)}`)
  if (Array.isArray(payload.acceptedMessageIds)) parts.push(`accepted=${payload.acceptedMessageIds.length}`)
  const message = payload.message
  if (isRecord(message)) {
    const blocks = Array.isArray(message.content)
      ? (message.content as unknown[]).filter(isRecord).map((block) =>
          block.type === "tool_call"
            ? `tool_call(${String(block.name)}:${String(block.status)}${block.result !== undefined ? "+result" : ""}${isRecord(block.review) ? `,review=${String(block.review.outcome)}` : ""})`
            : block.type === "text" && typeof block.text === "string"
              ? `text(${block.text.length})`
              : String(block.type),
        )
      : []
    parts.push(`message=${String(message.id)}:${String(message.role)}[${blocks.join(",")}]`)
  }
  if (typeof payload.messageId === "string") parts.push(`messageId=${payload.messageId}`)
  if (typeof payload.blockIndex === "number") parts.push(`block=${payload.blockIndex}@${String(payload.offset)}+${typeof payload.append === "string" ? payload.append.length : "?"}`)
  return parts.join(" ")
}

/** message.delta 적용 (API.md Event types): 끝에 이어 붙임 · 이미 있는 부분은 무시 · 맞지 않으면 그대로 둔다 */
function applyDelta(current: string, offset: number, append: string): string {
  if (current.length === offset) return current + append
  if (current.length < offset) return current
  const have = current.slice(offset)
  if (have.startsWith(append)) return current
  if (append.startsWith(have)) return current + append.slice(have.length)
  return current
}

/** 큰 값 = 앞부분만 (도구 결과가 파일 전체일 수 있다) */
function clip(value: unknown): unknown {
  let text: string | undefined
  try {
    text = JSON.stringify(value)
  } catch {
    return "(unserializable)"
  }
  if (text === undefined || text.length <= VALUE_LIMIT) return value
  return { truncated: true, length: text.length, preview: text.slice(0, PREVIEW) }
}

function readBody(res: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let text = ""
    res.setEncoding("utf8")
    res.on("data", (chunk: string) => {
      if (text.length < BODY_LIMIT) text += chunk
    })
    const done = (): void => resolve(text)
    res.on("end", done)
    res.on("error", done)
    res.on("close", done)
  })
}

/** "401 unauthorized: Human-readable message." (오류 본문의 code · error 만) */
function describeFailure(status: number, body: unknown): string {
  const code = isRecord(body) && typeof body.code === "string" ? ` ${body.code}` : ""
  const message = isRecord(body) && typeof body.error === "string" ? `: ${body.error}` : ""
  return `${status}${code}${message}`
}

function codeOf(error: unknown): string {
  const code = isRecord(error) ? error.code : undefined
  return typeof code === "string" ? code : "error"
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
