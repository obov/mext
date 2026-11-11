import assert from "node:assert/strict"
import { PassThrough } from "node:stream"
import { startMcpHttpServer, type McpHttpOptions, type McpHttpServer } from "@obov/mext"

// 호출자 맥락 · 감사 · expose · authorize 가드 테스트 공용: 2026-07-28 HTTP 요청 · 2025 요청 · 프로세스 내 stdio 클라이언트

export const VERSION = "2026-07-28"
export const CLIENT_INFO_KEY = "io.modelcontextprotocol/clientInfo"
export const CLIENT_CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities"

export interface CallResult {
  content: { type: string; text: string }[]
  structuredContent?: unknown
  isError?: boolean
  resultType?: string
  _meta?: Record<string, unknown>
  [key: string]: unknown
}

export interface RpcOptions {
  token?: string
  /** 헤더 추가 · 덮어쓰기 */
  headers?: Record<string, string>
  /** params._meta 추가 (clientInfo · clientCapabilities · progressToken) */
  meta?: Record<string, unknown>
}

export function envelope(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { "io.modelcontextprotocol/protocolVersion": VERSION, [CLIENT_CAPABILITIES_KEY]: {}, ...extra }
}

let rpcId = 0

/** 2026-07-28 요청: _meta envelope + MCP-Protocol-Version · Mcp-Method · Mcp-Name · Mcp-Param-Command 헤더 */
export function rpc(url: string, method: string, params: Record<string, unknown> = {}, options: RpcOptions = {}): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": VERSION,
    "Mcp-Method": method,
  }
  if (method === "tools/call") {
    headers["Mcp-Name"] = String(params.name)
    const command = (params.arguments as { command?: unknown } | undefined)?.command
    if (typeof command === "string") headers["Mcp-Param-Command"] = command
  } else if (typeof params.taskId === "string") headers["Mcp-Name"] = params.taskId
  if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`
  Object.assign(headers, options.headers)
  return fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: { ...params, _meta: envelope(options.meta) } }),
  })
}

/** JSON-RPC result (HTTP 200 · JSON 응답) */
export async function result<T = Record<string, unknown>>(response: Response): Promise<T> {
  assert.equal(response.status, 200, await response.clone().text())
  const body = (await response.json()) as { result?: T; error?: unknown }
  assert.equal(body.error, undefined, JSON.stringify(body))
  return body.result as T
}

/** tools/call → CallToolResult */
export async function call(url: string, tool: string, args: Record<string, unknown>, options: RpcOptions = {}): Promise<CallResult> {
  return result<CallResult>(await rpc(url, "tools/call", { name: tool, arguments: args }, options))
}

/** dispatcher 도구 호출: execute({ command, args }) */
export function exec(url: string, command: string, args: Record<string, unknown> = {}, options: RpcOptions & { tool?: string } = {}) {
  return call(url, options.tool ?? "execute", { command, args }, options)
}

/** isError 결과의 structuredContent.error */
export function errorOf(value: CallResult): { code: string; message: string } & Record<string, unknown> {
  assert.equal(value.isError, true, JSON.stringify(value))
  return (value.structuredContent as { error: { code: string; message: string } }).error
}

/** 2025-11-25 요청 (envelope 없음) */
export function legacyRpc(url: string, method: string, params: Record<string, unknown>, options: RpcOptions = {}): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
      ...(options.token !== undefined ? { Authorization: `Bearer ${options.token}` } : {}),
      ...options.headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  })
}

/** JSON 또는 SSE 응답의 첫 JSON-RPC 응답 메시지 */
export async function readRpc(response: Response): Promise<{ result?: any; error?: any }> {
  const text = await response.text()
  if (!(response.headers.get("content-type") ?? "").includes("text/event-stream")) return JSON.parse(text)
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue
    const message = JSON.parse(line.slice(5))
    if ("result" in message || "error" in message) return message
  }
  throw new Error(`no JSON-RPC response in SSE body: ${text}`)
}

export async function withHttp(options: McpHttpOptions, run: (server: McpHttpServer) => Promise<void>): Promise<void> {
  const server = await startMcpHttpServer({ ...options, server: { port: 0, ...options.server } })
  try {
    await run(server)
  } finally {
    await server.close()
  }
}

/** 프로세스 내 stdio 클라이언트 (serveMcpStdio 의 stdin · stdout) */
export class StdioClient {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  private buffer = ""
  private readonly queue: any[] = []
  private waiter: (() => void) | undefined
  private id = 0

  constructor() {
    this.stdout.setEncoding("utf8")
    this.stdout.on("data", (chunk: string) => {
      this.buffer += chunk
      let i: number
      while ((i = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, i)
        this.buffer = this.buffer.slice(i + 1)
        if (line.trim() !== "") this.queue.push(JSON.parse(line))
      }
      this.waiter?.()
    })
  }

  send(message: Record<string, unknown>): void {
    this.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
  }

  /** 2026-07-28 요청 (envelope 포함) → result */
  async request<T = any>(method: string, params: Record<string, unknown> = {}, meta: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.id
    this.send({ id, method, params: { ...params, _meta: envelope(meta) } })
    return this.settle<T>(id)
  }

  /** 2025 요청 (envelope 없음) → result */
  async legacy<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.id
    this.send({ id, method, params })
    return this.settle<T>(id)
  }

  private async settle<T>(id: number): Promise<T> {
    const response = await this.next((m) => m.id === id && ("result" in m || "error" in m))
    assert.equal(response.error, undefined, JSON.stringify(response))
    return response.result as T
  }

  /** 조건에 맞는 다음 메시지 (다른 메시지는 남겨 둔다) */
  async next(match: (message: any) => boolean = () => true, ms = 3_000): Promise<any> {
    const deadline = Date.now() + ms
    for (;;) {
      const index = this.queue.findIndex(match)
      if (index >= 0) return this.queue.splice(index, 1)[0]
      const left = deadline - Date.now()
      if (left <= 0) throw new Error("timeout waiting for a stdio message")
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left)
        this.waiter = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  }
}
