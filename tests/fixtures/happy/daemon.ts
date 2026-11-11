import { randomBytes } from "node:crypto"
import { chmodSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { join } from "node:path"

/**
 * 가짜 Happy 데몬 (테스트용): Happy Agent 의 API 문서 (docs/API.md) 대로 만든 세 경로와 인증.
 *   Transport        standalone = HTTP/1.1 over Unix socket
 *   Authentication   Authorization: Bearer <token> (토큰 파일, 0600). 없음 · 다름 = 401 unauthorized
 *   GET  /v0/agents/:agentId/mode    { mode } (메시지를 보낸 적 없으면 null). 없는 에이전트 = 404
 *   POST /v0/agents/:agentId/send    { id?, text, delivery?, mode, … }. 모르는 필드 · 형식 오류 = 400 invalid_request
 *   GET  /v0/events/stream           SSE: hello ({ cursor, gap, resumed }) → 이벤트 (id: cursor · event: type · data: envelope). Last-Event-ID 로 이어 받기
 * 그 외 경로 = 404 (요청은 기록한다: plugin 이 다른 경로를 부르지 않는지 본다). 봇의 동작 (run · 메시지) 은 테스트가 정한다.
 * 이벤트 순서 = 실제 데몬에서 본 대로 (specs/inspector.md §7.1): run id = 받아들인 메시지 ID, agent 메시지는 빈 content 로 만들어진 뒤
 * message.updated 로 채워진다 (tool_call running → review → completed, text 빈 블록 → delta → 전체). 사이사이 agent.updated
 */

export interface FakeMode {
  providerId: string
  modelId: string
  effort: string
  serviceTier: string | null
  permissionMode: string
}

export const MODE: FakeMode = { providerId: "claude", modelId: "anthropic/sonnet-5", effort: "medium", serviceTier: null, permissionMode: "auto" }

export interface RecordedRequest {
  method: string
  path: string
  status: number
  lastEventId?: string
}

export interface FakeRun {
  id: string
  /** agent 메시지 하나: 빈 content → reasoning · 빈 text 블록 → message.delta → 전체 text 의 message.updated */
  say(text: string): void
  /** agent 메시지 하나: 빈 content → tool_call running → (review) → completed · failed */
  tool(name: string, args: unknown, result: unknown, status?: "completed" | "failed", more?: Record<string, unknown>): void
  finish(status?: "completed" | "failed" | "aborted", reason?: string): void
}

export interface FakeDaemon {
  socketPath: string
  tokenFile: string
  token: string
  requests: RecordedRequest[]
  /** send 로 받은 본문 */
  sent: { agentId: string; body: Record<string, unknown> }[]
  /** 에이전트별 mode (없는 키 = 없는 에이전트, null = 메시지를 보낸 적 없음) */
  modes: Map<string, FakeMode | null>
  /** send 를 받은 뒤 (응답 뒤) 부른다: 봇의 동작 */
  onSend?: (agentId: string, body: Record<string, unknown>) => void | Promise<void>
  /** heartbeat 주석 (20ms 마다. 실제 데몬 = 15초마다). false = 보내지 않는다 */
  heartbeat: boolean
  /** say 가 끝에 전체 text 의 message.updated 를 보낸다 (실제 데몬). false = delta 만 (그래도 같은 text 가 나와야 한다) */
  finalText: boolean
  emit(type: string, payload: Record<string, unknown>): string
  startRun(agentId: string, messageIds: string[]): FakeRun
  /** 연결된 스트림을 모두 끊는다 */
  dropStreams(): void
  /** journal 을 비운다 (그 전의 cursor 로 다시 연결 = gap) */
  forgetJournal(): void
  streams(): number
  close(): Promise<void>
}

const SEND_FIELDS = new Set(["id", "text", "clientMetadata", "quickReply", "content", "delivery", "profile", "mode"])
const MODE_FIELDS = ["providerId", "modelId", "effort", "serviceTier", "permissionMode"]
const ID = /^[a-z][a-z0-9]{1,95}$/

export async function startFakeDaemon(dir: string): Promise<FakeDaemon> {
  const socketPath = join(dir, "d.sock")
  const tokenFile = join(dir, "daemon.token")
  // 43자 base64url (API.md Authentication)
  const token = randomBytes(32).toString("base64url")
  writeFileSync(tokenFile, `${token}\n`)
  chmodSync(tokenFile, 0o600)

  const journal: { cursor: string; type: string; frame: string }[] = []
  const streams = new Set<ServerResponse>()
  let seq = 0
  const nextCursor = (): string => `01991f3a-0000-7000-8000-${String(++seq).padStart(12, "0")}`
  const cuid = (): string => `c${randomBytes(11).toString("hex")}`
  let timer: ReturnType<typeof setInterval> | undefined

  const daemon: FakeDaemon = {
    socketPath,
    tokenFile,
    token,
    requests: [],
    sent: [],
    modes: new Map(),
    heartbeat: true,
    finalText: true,
    emit(type, payload) {
      const cursor = nextCursor()
      const frame = `id: ${cursor}\nevent: ${type}\ndata: ${JSON.stringify({ cursor, type, occurredAt: Date.now(), payload })}\n\n`
      journal.push({ cursor, type, frame })
      for (const res of streams) res.write(frame)
      return cursor
    },
    startRun(agentId, messageIds) {
      const noise = (): void => void daemon.emit("agent.updated", { agentId, changes: { lastActivityAt: Date.now() } })
      const run = { id: messageIds[0] ?? cuid(), status: "running", reason: null as string | null, startedAt: Date.now(), endedAt: null as number | null, usage: {}, costUsd: null }
      daemon.emit("run.started", { agentId, run: { ...run }, acceptedMessageIds: messageIds })
      const message = (content: unknown[]): { id: string; role: string; createdAt: number; metadata: Record<string, unknown>; content: unknown[] } => ({
        id: cuid(),
        role: "agent",
        createdAt: Date.now(),
        metadata: {},
        content,
      })
      return {
        id: run.id,
        say(text) {
          const m = message([])
          daemon.emit("message.created", { agentId, runId: run.id, message: m })
          const reasoning = { type: "reasoning", text: "thinking about what to say" }
          daemon.emit("message.updated", { agentId, runId: run.id, message: { ...m, content: [reasoning] } })
          daemon.emit("message.updated", { agentId, runId: run.id, message: { ...m, content: [reasoning, { type: "text", text: "" }] } })
          const half = Math.ceil(text.length / 2)
          daemon.emit("message.delta", { agentId, runId: run.id, messageId: m.id, blockIndex: 1, offset: 0, append: text.slice(0, half) })
          noise()
          // 같은 delta 가 다시 와도 (재전송) 한 번만 붙는다
          daemon.emit("message.delta", { agentId, runId: run.id, messageId: m.id, blockIndex: 1, offset: 0, append: text.slice(0, half) })
          daemon.emit("message.delta", { agentId, runId: run.id, messageId: m.id, blockIndex: 1, offset: half, append: text.slice(half) })
          if (daemon.finalText) daemon.emit("message.updated", { agentId, runId: run.id, message: { ...m, content: [reasoning, { type: "text", text }] } })
        },
        tool(name, args, result, status = "completed", more = {}) {
          const call = { type: "tool_call", id: cuid(), name, status: "running", arguments: args }
          const m = message([])
          daemon.emit("message.created", { agentId, runId: run.id, message: m })
          daemon.emit("message.updated", { agentId, runId: run.id, message: { ...m, content: [call] } })
          noise()
          // 검토 결과는 실행 전에 붙는다 (아직 running)
          daemon.emit("message.updated", { agentId, runId: run.id, message: { ...m, content: [{ ...call, ...more }] } })
          daemon.emit("message.updated", {
            agentId,
            runId: run.id,
            message: { ...m, content: [{ ...call, status, ...(result !== undefined ? { result } : {}), ...more }] },
          })
        },
        finish(status = "completed", reason = status === "completed" ? "completed" : status === "failed" ? "error" : "abort") {
          daemon.emit("agent.context.updated", { agentId })
          daemon.emit("run.finished", { agentId, run: { ...run, status, reason, endedAt: Date.now() } })
        },
      }
    },
    dropStreams() {
      for (const res of streams) res.destroy()
      streams.clear()
    },
    forgetJournal() {
      journal.length = 0
    },
    streams: () => streams.size,
    async close() {
      clearInterval(timer)
      daemon.dropStreams()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      server.closeAllConnections()
      rmSync(socketPath, { force: true })
    },
  }

  const reply = (res: ServerResponse, status: number, body: unknown): number => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
    res.end(JSON.stringify(body))
    return status
  }
  const failure = (res: ServerResponse, status: number, code: string, error: string): number => reply(res, status, { error, code })

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<number> => {
    const path = req.url ?? ""
    if (req.headers.authorization !== `Bearer ${token}`) return failure(res, 401, "unauthorized", "Authentication is required.")
    if (path.split("?")[0] === "/v0/events/stream" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" })
      const supplied = req.headers["last-event-id"]
      const at = typeof supplied === "string" ? journal.findIndex((e) => e.cursor === supplied) : -1
      const gap = typeof supplied === "string" && at < 0
      const cursor = gap || typeof supplied !== "string" ? (journal.at(-1)?.cursor ?? nextCursor()) : supplied
      res.write(`event: hello\ndata: ${JSON.stringify({ cursor, gap, resumed: typeof supplied === "string" && !gap, connectedAt: Date.now(), daemonId: "fake", daemonStartedAt: 0, draining: false })}\n\n`)
      if (at >= 0) for (const e of journal.slice(at + 1)) res.write(e.frame)
      streams.add(res)
      res.on("close", () => streams.delete(res))
      return 200
    }
    const match = /^\/v0\/agents\/([^/]+)\/(mode|send)$/.exec(path)
    if (!match) return failure(res, 404, "not_found", "No such route.")
    const [, agentId, action] = match as unknown as [string, string, string]
    if (!daemon.modes.has(agentId)) return failure(res, 404, "not_found", "No such agent.")
    if (action === "mode") {
      if (req.method !== "GET") return failure(res, 405, "method_not_allowed", "Method not allowed.")
      return reply(res, 200, { mode: daemon.modes.get(agentId) })
    }
    if (req.method !== "POST") return failure(res, 405, "method_not_allowed", "Method not allowed.")
    let text = ""
    for await (const chunk of req) text += String(chunk)
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return failure(res, 400, "invalid_request", "The body is not JSON.")
    }
    const invalid = (why: string): number => failure(res, 400, "invalid_request", why)
    if (typeof body !== "object" || body === null || Array.isArray(body)) return invalid("The body must be an object.")
    const b = body as Record<string, unknown>
    for (const key of Object.keys(b)) if (!SEND_FIELDS.has(key)) return invalid(`Unknown field ${key}.`)
    if (typeof b.text !== "string" || b.text.length < 1) return invalid("text is required.")
    if (b.id !== undefined && (typeof b.id !== "string" || !ID.test(b.id))) return invalid("id is not a valid identifier.")
    if (b.delivery !== undefined && b.delivery !== "queue" && b.delivery !== "steer") return invalid("delivery must be queue or steer.")
    const mode = b.mode
    if (typeof mode !== "object" || mode === null) return invalid("mode is required.")
    const m = mode as Record<string, unknown>
    for (const key of Object.keys(m)) if (!MODE_FIELDS.includes(key) && key !== "account" && key !== "providerType") return invalid(`Unknown mode field ${key}.`)
    for (const key of MODE_FIELDS) {
      if (key === "serviceTier" ? m[key] !== null && typeof m[key] !== "string" : typeof m[key] !== "string") return invalid(`mode.${key} is required.`)
    }
    daemon.sent.push({ agentId, body: b })
    daemon.modes.set(agentId, m as unknown as FakeMode)
    const id = typeof b.id === "string" ? b.id : cuid()
    b.id = id
    reply(res, 200, { message: { id, role: "user", createdAt: Date.now(), content: [{ type: "text", text: b.text }], metadata: {}, profile: null, mode } })
    daemon.emit("message.created", { agentId, runId: null, message: { id, role: "user", createdAt: Date.now(), content: [{ type: "text", text: b.text }], metadata: {} } })
    setTimeout(() => void Promise.resolve(daemon.onSend?.(agentId, b)).catch(() => {}), 0)
    return 200
  }

  const server = createServer((req, res) => {
    const entry: RecordedRequest = { method: req.method ?? "", path: req.url ?? "", status: 0 }
    const lastEventId = req.headers["last-event-id"]
    if (typeof lastEventId === "string") entry.lastEventId = lastEventId
    daemon.requests.push(entry)
    handle(req, res).then(
      (status) => (entry.status = status),
      () => {
        entry.status = 500
        if (!res.headersSent) failure(res, 500, "internal", "Internal error.")
      },
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, resolve)
  })
  timer = setInterval(() => {
    if (!daemon.heartbeat) return
    for (const res of streams) res.write(": keepalive\n\n")
  }, 20)
  return daemon
}
