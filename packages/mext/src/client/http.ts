import type { ContentBlock } from "../content.ts"
import { parentNamespace } from "../ids.ts"
import type { InputRequestObject } from "../remote/client.ts"
import { CallError } from "./typed.ts"
import type { CallOptions, CommandInfo, CommandList, CommandSummary, InputAnswer, InputRequestInfo, JsonSchema, RequestOptions } from "./types.ts"

/**
 * 타입 client 의 HTTP 모드 (specs/http.md §11): POST {url}/<version>/actions/<id>. 입력 요청 (428) 라운드 · SSE 진행률 · 결과 콘텐츠 봉투.
 * 목록 · 스키마 = {url}/<version>/openapi.json 1회 조회. 이 모듈은 브라우저 번들에 들어간다: Node 내장 모듈 · Zod · MCP SDK import 금지
 */

/** 입력 요청 라운드 상한 (§11) */
export const MAX_INPUT_ROUNDS = 8

export interface HttpModeOptions {
  /** HTTP API 기준 (basePath 까지) */
  url: string
  version: string
  /** 추가 헤더 · token 을 붙이는 fetch (createClient 가 감싼 것) */
  fetch: typeof fetch
  token?: () => string | undefined | Promise<string | undefined>
  clientInfo: { name: string; version: string }
  /** 개발 모드 경고 (같은 key = 1회) */
  warn: (key: string, message: string) => void
}

export interface HttpCallResult {
  value: unknown
  /** 응답 Mext-Contract (불일치 경고) */
  contract?: string
}

export interface HttpMode {
  call(id: string, input: Record<string, unknown>, o: CallOptions): Promise<HttpCallResult>
  commands(o: RequestOptions): Promise<CommandList>
  describe(id: string, o: RequestOptions): Promise<CommandInfo>
  refresh(): void
}

export function createHttpMode(options: HttpModeOptions): HttpMode {
  const base = `${options.url.replace(/\/+$/, "")}/${options.version}`
  let doc: Promise<Record<string, unknown>> | undefined

  const call = async (id: string, input: Record<string, unknown>, o: CallOptions): Promise<HttpCallResult> => {
    let answers: Record<string, unknown> = {}
    let state: string | undefined
    for (let round = 0; round <= MAX_INPUT_ROUNDS; round++) {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: o.onProgress ? "text/event-stream" : "application/json",
        "Mext-Request": "1",
        "Mext-Client": `${options.clientInfo.name}/${options.clientInfo.version}`,
      }
      const token = await options.token?.()
      if (token) headers.Authorization = `Bearer ${token}`
      if (o.confirmed === true) headers["Mext-Approval"] = "confirmed"
      if (o.onContent) headers["Mext-Content"] = "blocks"
      if (Object.keys(answers).length > 0) headers["Mext-Input-Responses"] = base64url(JSON.stringify(answers))
      if (state !== undefined) headers["Mext-Input-State"] = state
      const response = await send(id, o, `${base}/actions/${id}`, {
        method: "POST",
        headers,
        body: JSON.stringify(input),
        ...(o.signal ? { signal: o.signal } : {}),
      })
      deprecation(id, response.headers)
      const contract = response.headers.get("mext-contract") ?? undefined
      const { status, body } = isEventStream(response) ? await readEvents(response, o) : { status: response.status, body: await readJson(response) }
      if (status === 200) {
        if (o.onContent && response.headers.get("mext-content") === "blocks" && isRecord(body)) {
          const blocks = Array.isArray(body.content) ? (body.content as ContentBlock[]) : []
          if (blocks.length > 0) o.onContent(blocks)
          return { value: body.value ?? null, ...(contract ? { contract } : {}) }
        }
        return { value: body ?? null, ...(contract ? { contract } : {}) }
      }
      if (status === 428 && isRecord(body) && isRecord(body.inputRequired)) {
        const required = body.inputRequired
        if (typeof required.state === "string") state = required.state
        answers = await answer(id, isRecord(required.requests) ? required.requests : {}, o)
        continue
      }
      throw errorOf(id, status, body)
    }
    throw new CallError({ code: "REMOTE_ERROR", message: `${id}: more than ${MAX_INPUT_ROUNDS} input request rounds.` }, id)
  }

  /** fetch 실패 (네트워크 · CORS) = CallError REMOTE_ERROR. 취소 = signal.reason 그대로 */
  const send = async (id: string, o: RequestOptions, url: string, init: RequestInit): Promise<Response> => {
    try {
      return await options.fetch(url, init)
    } catch (error) {
      if (o.signal?.aborted) throw o.signal.reason
      const message = error instanceof Error ? error.message : "fetch failed"
      throw new CallError({ code: "REMOTE_ERROR", message: `Request to ${url} failed: ${message}` }, id, { cause: error })
    }
  }

  /** Deprecation · Sunset (§6) = 개발 모드 경고 1회 (버전 · 명령어별) */
  const deprecation = (id: string, headers: Headers): void => {
    const deprecated = headers.get("deprecation")
    const sunset = headers.get("sunset")
    if (deprecated === null && sunset === null) return
    const link = headers.get("link")
    const successor = link ? /<([^>]+)>;\s*rel="successor-version"/.exec(link)?.[1] : undefined
    options.warn(
      `deprecation:${options.version}:${id}`,
      `mext: ${id} (API ${options.version}) is deprecated${sunset ? `, sunset ${sunset}` : ""}.${successor ? ` Successor: ${successor}.` : ""}`,
    )
  }

  const openapi = (o: RequestOptions): Promise<Record<string, unknown>> => {
    if (!doc) {
      const p = (async () => {
        const response = await send("", o, `${base}/openapi.json`, { headers: { Accept: "application/json" }, ...(o.signal ? { signal: o.signal } : {}) })
        const body = await readJson(response)
        if (response.status !== 200 || !isRecord(body)) throw errorOf("", response.status, body)
        return body
      })()
      doc = p
      p.catch(() => {
        if (doc === p) doc = undefined
      })
    }
    return doc
  }

  const operations = async (o: RequestOptions): Promise<Map<string, CommandInfo>> => operationsOf(await openapi(o))

  return {
    call,
    async commands(o) {
      const ops = await operations(o)
      const namespaces = new Set<string>()
      const commands: CommandSummary[] = []
      for (const info of ops.values()) {
        for (let ns = parentNamespace(info.id); ns !== ""; ns = parentNamespace(ns)) namespaces.add(ns)
        const { aliases: _a, scopes: _s, positional: _p, examples: _e, inputSchema: _i, outputSchema: _o, errors: _r, task: _t, ...summary } = info
        commands.push(summary)
      }
      return { namespaces: [...namespaces].sort().map((id) => ({ id })), commands: commands.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) }
    },
    async describe(id, o) {
      const info = (await operations(o)).get(id)
      if (info) return info
      throw new CallError({ code: "UNKNOWN_COMMAND", message: `Unknown command "${id}" in API ${options.version}.`, command: id, suggested: [], usage: "help" }, id)
    },
    refresh() {
      doc = undefined
    },
  }
}

/** 428 inputRequired.requests → 답 (MCP 모드 inputHandler 와 같은 규칙) */
async function answer(command: string, requests: Record<string, unknown>, o: CallOptions): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(requests)) {
    const request = isRecord(raw) ? raw : {}
    const kind = request.kind === "confirm" || request.kind === "form" || request.kind === "url" ? request.kind : undefined
    const message = typeof request.message === "string" ? request.message : "Input required"
    if (kind === undefined) throw unavailable(command, requests, `sent an unsupported input request (${JSON.stringify(request.kind)})`)
    if (kind === "confirm" && o.confirmed === true) {
      out[key] = { action: "accept", content: { confirm: true } }
      continue
    }
    if (!o.onInput) throw unavailable(command, requests, `asked "${message}"`)
    const info: InputRequestInfo = {
      key,
      kind,
      message,
      ...(isRecord(request.schema) ? { schema: request.schema } : {}),
      ...(typeof request.url === "string" ? { url: request.url } : {}),
      command,
      raw: request as unknown as InputRequestObject,
    }
    const reply: InputAnswer = await o.onInput(info)
    if (reply === true) out[key] = kind === "confirm" ? { action: "accept", content: { confirm: true } } : { action: "accept" }
    else if (reply === false) out[key] = { action: "decline" }
    else out[key] = reply
  }
  return out
}

function unavailable(command: string, requests: Record<string, unknown>, why: string): CallError {
  return new CallError(
    { code: "INPUT_UNAVAILABLE", message: `${command} ${why}, but this call has no handler for it. Pass onInput (or confirmed: true for confirmations).`, command, requests },
    command,
  )
}

/** 오류 본문 { error: { code, message, ... } } → CallError. 그 외 = REMOTE_ERROR */
function errorOf(command: string, status: number, body: unknown): CallError {
  const error = isRecord(body) && isRecord(body.error) ? body.error : undefined
  if (error && typeof error.code === "string") {
    return new CallError({ ...error, code: error.code, message: typeof error.message === "string" ? error.message : error.code }, command, { status })
  }
  return new CallError({ code: "REMOTE_ERROR", message: `HTTP ${status} without an error body.`, status }, command, { status })
}

function isEventStream(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").startsWith("text/event-stream")
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text()
  if (text === "") return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** SSE (§4.5): event: progress → onProgress, event: result = { status, body } (마지막 1건) */
async function readEvents(response: Response, o: CallOptions): Promise<{ status: number; body: unknown }> {
  const reader = response.body?.getReader()
  if (!reader) return { status: 502, body: undefined }
  const decoder = new TextDecoder()
  let buffer = ""
  let result: { status: number; body: unknown } | undefined
  const handle = (block: string): void => {
    let event = "message"
    const data: string[] = []
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim()
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
    }
    if (data.length === 0) return
    let value: unknown
    try {
      value = JSON.parse(data.join("\n"))
    } catch {
      return
    }
    if (event === "progress" && isRecord(value)) {
      o.onProgress?.({
        ...(typeof value.progress === "number" ? { progress: value.progress } : {}),
        ...(typeof value.total === "number" ? { total: value.total } : {}),
        ...(typeof value.message === "string" ? { message: value.message } : {}),
      })
    } else if (event === "result" && isRecord(value) && typeof value.status === "number") {
      result = { status: value.status, body: value.body }
    }
  }
  for (;;) {
    const { done, value } = await reader.read()
    if (value) buffer += decoder.decode(value, { stream: true })
    let at: number
    while ((at = buffer.search(/\r?\n\r?\n/)) !== -1) {
      handle(buffer.slice(0, at))
      buffer = buffer.slice(at).replace(/^\r?\n\r?\n/, "")
    }
    if (done) break
  }
  if (buffer.trim() !== "") handle(buffer)
  return result ?? { status: 502, body: { error: { code: "REMOTE_ERROR", message: "The event stream ended without a result." } } }
}

/** OpenAPI 문서 → 명령어 정보 (MCP 모드 describe 와 같은 모양). 입력 = path · query · 본문 합침 */
function operationsOf(doc: Record<string, unknown>): Map<string, CommandInfo> {
  const out = new Map<string, CommandInfo>()
  const paths = isRecord(doc.paths) ? doc.paths : {}
  for (const item of Object.values(paths)) {
    if (!isRecord(item)) continue
    for (const op of Object.values(item)) {
      if (!isRecord(op) || typeof op["x-mext-command"] !== "string") continue
      const id = op["x-mext-command"]
      if (out.has(id)) continue
      const properties: Record<string, JsonSchema> = {}
      const required: string[] = []
      for (const p of Array.isArray(op.parameters) ? op.parameters : []) {
        if (!isRecord(p) || typeof p.name !== "string") continue
        properties[p.name] = isRecord(p.schema) ? p.schema : {}
        if (p.required === true) required.push(p.name)
      }
      const content = isRecord(op.requestBody) && isRecord(op.requestBody.content) ? op.requestBody.content["application/json"] : undefined
      const body = isRecord(content) && isRecord(content.schema) ? content.schema : undefined
      let inputSchema: JsonSchema = { type: "object", properties }
      if (body) {
        inputSchema = { ...body, properties: { ...properties, ...(isRecord(body.properties) ? body.properties : {}) } }
        required.push(...(Array.isArray(body.required) ? (body.required as string[]) : []))
      }
      if (required.length > 0) inputSchema.required = [...new Set(required)]
      const responses = isRecord(op.responses) ? op.responses : {}
      const ok = isRecord(responses["200"]) && isRecord(responses["200"].content) ? responses["200"].content["application/json"] : undefined
      const output = isRecord(ok) && isRecord(ok.schema) && Object.keys(ok.schema).length > 0 ? ok.schema : undefined
      const safety = isRecord(op["x-mext-safety"]) ? op["x-mext-safety"] : {}
      const approval = op["x-mext-approval"]
      const errors = new Set<string>(["INVALID_ARGUMENT"])
      for (const response of Object.values(responses)) {
        const schema = isRecord(response) && isRecord(response.content) && isRecord(response.content["application/json"]) ? response.content["application/json"].schema : undefined
        const codes = isRecord(schema) && isRecord(schema.properties) && isRecord(schema.properties.error) && isRecord(schema.properties.error.properties)
          ? schema.properties.error.properties.code
          : undefined
        if (isRecord(codes) && Array.isArray(codes.enum)) for (const code of codes.enum) if (typeof code === "string") errors.add(code)
      }
      const info: CommandInfo = {
        id,
        description: typeof op.summary === "string" ? op.summary : "",
        readOnly: safety.readOnly === true,
        destructive: safety.destructive === true,
        requiresConfirmation: approval === "required",
        ...(approval === "conditional" ? { needsApproval: "conditional" as const } : {}),
        ...(op.deprecated === true ? { deprecated: true } : {}),
        aliases: [],
        scopes: Array.isArray(op["x-mext-scopes"]) ? (op["x-mext-scopes"] as string[]) : [],
        positional: [],
        examples: [],
        inputSchema,
        ...(output ? { outputSchema: output } : {}),
        errors: [...errors].sort(),
      }
      out.set(id, info)
    }
  }
  return out
}

function base64url(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ""
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
