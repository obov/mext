// 요청 기록 프록시: 호스트 → (이 프록시) → mext 서버. 요청마다 requests.ndjson 한 줄 (log.ts).
// 감사 이벤트 (mext 감사) 에 없는 것을 남긴다: clientInfo · capabilities (2026-07-28 = 요청 _meta, 2025 = initialize) ·
// 요청 _meta 의 키 (값 = 허용 목록만, 그 외 = 모양) · 화면 호출의 승인 표시 · 응답 요약 (오류 code · MRTR 요청 여부).
// 기록하지 않는 것: Authorization · Cookie 값, 도구 인자 값 (키만), 결과 내용.
//   node request-log.ts                    TODO_PROXY_PORT (기본 3311) → TODO_TARGET (기본 http://127.0.0.1:3310)
// Host 헤더는 그대로 넘긴다: mext 의 allowedHosts 가 호스트가 보낸 이름 (터널 주소) 으로 판정한다
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { logFile, ndjson } from "./log.ts"

/** 값을 그대로 남기는 _meta 키 (비밀 · 개인 정보가 아닌 프로토콜 값). 그 외 = 모양만 */
const META_VALUES = new Set(["io.modelcontextprotocol/protocolVersion", "dev.mext/approval", "traceparent", "tracestate"])
const CLIENT_INFO = "io.modelcontextprotocol/clientInfo"
const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities"
/** 그대로 남기는 요청 헤더 */
const HEADERS = ["host", "origin", "user-agent", "mcp-protocol-version", "mcp-method", "mcp-name", "mcp-param-command", "mcp-session-id", "content-type", "accept"]
/** 응답 요약을 위해 읽는 최대 크기 (넘으면 요약 없음, 응답은 그대로) */
const SUMMARY_LIMIT = 1 << 20

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)

/** 값 대신 모양: 문자열 길이 · 객체 키 · 배열 길이 */
export function shape(value: unknown): unknown {
  if (typeof value === "string") return `string(${value.length})`
  if (Array.isArray(value)) return `array(${value.length})`
  if (isObject(value)) return { keys: Object.keys(value).sort() }
  return typeof value
}

/** URL 의 호스트만 (스킴 · 경로 · 질의 제외). URL 이 아니면 모양 */
function callbackHost(url: unknown): unknown {
  if (typeof url !== "string") return shape(url)
  try {
    return new URL(url).host
  } catch {
    return shape(url)
  }
}

/** JSON-RPC 요청 본문 → 기록 필드 (값은 위 규칙대로 가린다) */
export function describeRequest(body: unknown): Json {
  if (!isObject(body)) return { body: shape(body) }
  const params = isObject(body.params) ? body.params : {}
  const record: Json = { rpc: body.method, id: body.id }
  const meta = isObject(params._meta) ? params._meta : undefined
  if (meta) {
    if (meta[CLIENT_INFO] !== undefined) record.clientInfo = meta[CLIENT_INFO]
    if (meta[CLIENT_CAPABILITIES] !== undefined) record.clientCapabilities = meta[CLIENT_CAPABILITIES]
    record.meta = Object.fromEntries(
      Object.entries(meta)
        .filter(([key]) => key !== CLIENT_INFO && key !== CLIENT_CAPABILITIES)
        .map(([key, value]) => [key, META_VALUES.has(key) ? value : shape(value)]),
    )
  }
  // 2025 initialize: clientInfo · capabilities · protocolVersion 이 params 에
  if (body.method === "initialize") {
    record.protocolVersion = params.protocolVersion
    record.clientInfo = params.clientInfo
    record.clientCapabilities = params.capabilities
  }
  if (body.method === "tools/call") {
    record.tool = params.name
    const args = isObject(params.arguments) ? params.arguments : {}
    // dispatcher (execute) = 인자 command 가 명령어
    if (typeof args.command === "string") {
      record.command = args.command
      record.argumentKeys = isObject(args.args) ? Object.keys(args.args).sort() : []
    } else record.argumentKeys = Object.keys(args).sort()
    if (params.inputResponses !== undefined) record.inputResponses = shape(params.inputResponses)
  }
  if (body.method === "resources/read") record.uri = params.uri
  // MCP Events 실험 (README L7): 이벤트 이름 · 인자 키 · callback 호스트만. secret · 경로 · 질의는 남기지 않는다
  if (body.method === "events/subscribe" || body.method === "events/unsubscribe") {
    record.event = params.name
    record.argumentKeys = isObject(params.arguments) ? Object.keys(params.arguments).sort() : []
    const delivery = isObject(params.delivery) ? params.delivery : {}
    record.delivery = { mode: delivery.mode, callbackHost: callbackHost(delivery.url), secret: shape(delivery.secret), keys: Object.keys(delivery).sort() }
    if (params.ttlMs !== undefined) record.ttlMs = params.ttlMs
  }
  return record
}

/** 응답 본문 (JSON · SSE 의 마지막 응답) → 요약 */
export function describeResponse(text: string, contentType: string): Json {
  const messages = contentType.includes("text/event-stream")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => safeJson(line.slice(5)))
    : [safeJson(text)]
  const response = messages.findLast((m) => isObject(m) && (m.result !== undefined || m.error !== undefined))
  if (!isObject(response)) return {}
  if (isObject(response.error)) return { rpcError: response.error.code }
  const result = isObject(response.result) ? response.result : {}
  const summary: Json = {}
  if (result.resultType !== undefined) summary.resultType = result.resultType
  if (isObject(result.inputRequests)) summary.inputRequests = Object.keys(result.inputRequests)
  if (result.isError === true) {
    summary.isError = true
    const error = isObject(result.structuredContent) && isObject(result.structuredContent.error) ? result.structuredContent.error : undefined
    if (error) {
      summary.errorCode = error.code
      if (error.reason !== undefined) summary.reason = error.reason
    }
  }
  return summary
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function pickHeaders(headers: IncomingHttpHeaders): Json {
  const picked: Json = Object.fromEntries(HEADERS.filter((h) => headers[h] !== undefined).map((h) => [h, headers[h]]))
  if (headers.authorization !== undefined) picked.authorization = /^Bearer\s/i.test(headers.authorization) ? "Bearer [redacted]" : "[redacted]"
  if (headers.cookie !== undefined) picked.cookie = "[redacted]"
  return picked
}

function readAll(stream: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    stream.on("data", (chunk: Buffer) => chunks.push(chunk))
    stream.on("end", () => resolve(Buffer.concat(chunks)))
    stream.on("error", reject)
  })
}

export interface RequestLogOptions {
  target: string
  port: number
  host?: string
  write: (record: unknown) => Promise<void>
}

export async function startRequestLog(options: RequestLogOptions): Promise<{ url: string; close(): Promise<void> }> {
  const target = new URL(options.target)
  const writes = new Set<Promise<void>>()
  const write = (record: Json): void => {
    const done = options.write(record).catch((error: unknown) => void process.stderr.write(`request-log: ${String(error)}\n`))
    writes.add(done)
    void done.then(() => writes.delete(done))
  }
  const server = createServer(async (req, res) => {
    const at = new Date().toISOString()
    const started = Date.now()
    const body = await readAll(req).catch(() => undefined)
    if (body === undefined) return void res.destroy()
    const record: Json = { at, http: `${req.method} ${req.url}`, headers: pickHeaders(req.headers) }
    if (body.length > 0) Object.assign(record, describeRequest(safeJson(body.toString("utf8"))))
    const upstream = httpRequest(
      { protocol: target.protocol, hostname: target.hostname, port: target.port, method: req.method, path: req.url, headers: req.headers },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers)
        const contentType = String(answer.headers["content-type"] ?? "")
        const chunks: Buffer[] = []
        let size = 0
        answer.on("data", (chunk: Buffer) => {
          res.write(chunk)
          size += chunk.length
          if (size <= SUMMARY_LIMIT) chunks.push(chunk)
        })
        answer.on("end", () => {
          res.end()
          const summary = size <= SUMMARY_LIMIT ? describeResponse(Buffer.concat(chunks).toString("utf8"), contentType) : { truncated: true }
          record.response = { status: answer.statusCode, contentType, ...summary }
          record.durationMs = Date.now() - started
          write(record)
        })
      },
    )
    upstream.on("error", (error) => {
      record.response = { proxyError: error.message }
      write(record)
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "upstream unavailable" }))
    })
    upstream.end(body)
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(options.port, options.host ?? "127.0.0.1", () => resolve())
  })
  const { port } = server.address() as AddressInfo
  return {
    url: `http://${options.host ?? "127.0.0.1"}:${port}/mcp`,
    // 닫기 = 연결 종료 + 남은 기록 쓰기까지
    async close() {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      server.closeIdleConnections()
      await closed
      await Promise.all(writes)
    },
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = process.env.TODO_TARGET ?? "http://127.0.0.1:3310"
  const file = logFile("requests.ndjson")
  const log = await startRequestLog({ target, port: Number(process.env.TODO_PROXY_PORT ?? 3311), write: ndjson(file) })
  process.stderr.write(`request-log: listening on ${log.url} → ${target} (log ${file})\n`)
}
