import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import {
  createRequestStateSigner,
  invoke,
  isMextError,
  loadRegistry,
  startMcpHttpServer,
  unauthenticated,
  type McpHttpServer,
  type Principal,
  type Registry,
} from "@obov/mext"
import { mcpDeclarations } from "../packages/mext/src/config.ts"
import { state } from "./fixtures/mrtr/state.ts"

const VERSION = "2026-07-28"
const commandsDir = join(import.meta.dirname, "fixtures/mrtr/commands")

let registry: Registry
before(async () => {
  registry = await loadRegistry(commandsDir)
})

const TOKENS: Record<string, Principal> = {
  admin: { id: "user_admin", kind: "token", scopes: ["*"] },
  other: { id: "user_other", kind: "token", scopes: ["*"] },
}

function bearerAuth({ authorization }: { authorization: string | undefined }): Principal {
  const principal = TOKENS[(authorization ?? "").replace(/^Bearer\s+/i, "")]
  if (!principal) throw unauthenticated(authorization ? "invalid_token" : "missing_token")
  return principal
}

interface CallOptions {
  token?: string
  /** 요청 _meta 의 clientCapabilities. 기본 = elicitation 선언 */
  capabilities?: Record<string, unknown>
  progressToken?: string
  inputResponses?: Record<string, unknown>
  requestState?: string
  signal?: AbortSignal
}

let nextId = 1

/** 2026-07-28 tools/call (execute). 재시도 = 같은 arguments + inputResponses · requestState, 새 id */
function post(url: string, args: { command: string; args?: Record<string, unknown> }, options: CallOptions = {}) {
  const meta: Record<string, unknown> = {
    "io.modelcontextprotocol/protocolVersion": VERSION,
    "io.modelcontextprotocol/clientCapabilities": options.capabilities ?? { elicitation: {} },
  }
  if (options.progressToken !== undefined) meta.progressToken = options.progressToken
  const params: Record<string, unknown> = { name: "execute", arguments: args, _meta: meta }
  if (options.inputResponses) params.inputResponses = options.inputResponses
  if (options.requestState !== undefined) params.requestState = options.requestState
  return fetch(url, {
    method: "POST",
    ...(options.signal ? { signal: options.signal } : {}),
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "execute",
      "Mcp-Param-Command": args.command,
      Authorization: `Bearer ${options.token ?? "admin"}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params }),
  })
}

interface Result {
  resultType?: string
  inputRequests?: Record<
    string,
    { method: string; params: { mode: string; message: string; requestedSchema: any; url?: string; elicitationId?: string } }
  >
  requestState?: string
  structuredContent?: any
  isError?: boolean
}

async function call(url: string, args: { command: string; args?: Record<string, unknown> }, options: CallOptions = {}) {
  const res = await post(url, args, options)
  assert.equal(res.status, 200, await res.clone().text())
  const body = (await readRpc(res)) as { result?: Result; error?: unknown }
  assert.ok(body.result, JSON.stringify(body))
  return body.result
}

function errorOf(result: Result): { code: string; [key: string]: unknown } {
  assert.equal(result.isError, true, JSON.stringify(result))
  return result.structuredContent.error
}

const ACCEPT = { action: "accept", content: { confirm: true } }

describe("MRTR (ctx.ask · requiresConfirmation)", () => {
  let server: McpHttpServer
  before(async () => {
    server = await startMcpHttpServer({ registry, auth: bearerAuth, server: { port: 0 } })
  })
  after(() => server.close())

  test("requiresConfirmation: 첫 호출 input_required → inputResponses 재시도에서만 실행", async () => {
    const args = { command: "users.delete", args: { id: "u1" } }
    const first = await call(server.url, args)
    assert.equal(first.resultType, "input_required")
    assert.equal(first.requestState, undefined)
    const request = first.inputRequests?.["ask-0"]
    assert.equal(request?.method, "elicitation/create")
    assert.equal(request?.params.mode, "form")
    assert.match(request?.params.message ?? "", /users\.delete.*"id":"u1".*destructive/)
    assert.deepEqual(request?.params.requestedSchema.required, ["confirm"])
    assert.deepEqual(state.deleted, [])

    const retry = await call(server.url, args, { inputResponses: { "ask-0": ACCEPT } })
    assert.equal(retry.resultType, "complete")
    assert.deepEqual(retry.structuredContent, { deleted: "u1" })
    assert.deepEqual(state.deleted, ["u1"])
  })

  test("확인 거절 · 취소 · confirm false = INPUT_DECLINED, 실행 안 함", async () => {
    const before = state.deleted.length
    const responses = [{ action: "decline" }, { action: "cancel" }, { action: "accept", content: { confirm: false } }]
    for (const response of responses) {
      const result = await call(server.url, { command: "users.delete", args: { id: "u2" } }, { inputResponses: { "ask-0": response } })
      const error = errorOf(result)
      assert.equal(error.code, "INPUT_DECLINED", JSON.stringify(response))
      assert.equal(error.kind, "confirm")
    }
    assert.equal(state.deleted.length, before)
  })

  test("형식이 맞지 않는 응답 = 다시 input_required", async () => {
    const result = await call(server.url, { command: "users.delete", args: { id: "u3" } }, {
      inputResponses: { "ask-0": { confirm: true } },
    })
    assert.equal(result.resultType, "input_required")
    assert.ok(result.inputRequests?.["ask-0"])
  })

  test("elicitation 미선언 클라이언트 = INPUT_UNAVAILABLE, 실행 안 함", async () => {
    const before = state.deleted.length
    const result = await call(server.url, { command: "users.delete", args: { id: "u4" } }, {
      capabilities: {},
      inputResponses: { "ask-0": ACCEPT },
    })
    assert.equal(errorOf(result).code, "INPUT_UNAVAILABLE")
    assert.equal(state.deleted.length, before)
  })

  test("ctx.ask input → confirm 왕복: 두 번째 라운드는 서명된 requestState 로 이전 답을 넘긴다", async () => {
    const args = { command: "users.invite", args: { team: "core" } }
    const first = await call(server.url, args)
    assert.equal(first.resultType, "input_required")
    const input = first.inputRequests?.["ask-0"]
    assert.equal(input?.params.message, "Email to invite to core?")
    assert.equal(input?.params.requestedSchema.type, "object")
    assert.equal(input?.params.requestedSchema.properties.email.type, "string")
    assert.equal(input?.params.requestedSchema.$schema, undefined)

    const second = await call(server.url, args, {
      inputResponses: { "ask-0": { action: "accept", content: { email: "ada@example.com" } } },
    })
    assert.equal(second.resultType, "input_required")
    assert.deepEqual(Object.keys(second.inputRequests ?? {}), ["ask-1"])
    assert.equal(second.inputRequests?.["ask-1"]?.params.message, "Send invite to ada@example.com?")
    assert.equal(typeof second.requestState, "string")
    assert.deepEqual(state.invited, [])

    const done = await call(server.url, args, { inputResponses: { "ask-1": ACCEPT }, requestState: second.requestState! })
    assert.deepEqual(done.structuredContent, { invited: "ada@example.com", team: "core" })
    assert.deepEqual(state.invited, ["ada@example.com"])

    // requestState 는 다른 주체 · 다른 args · 변조에서 거부
    const state2 = second.requestState!
    const tampered = state2.slice(0, -2) + (state2.endsWith("A") ? "BB" : "AA")
    const rejects: [typeof args, CallOptions][] = [
      [args, { token: "other", requestState: state2, inputResponses: { "ask-1": ACCEPT } }],
      [{ command: "users.invite", args: { team: "ops" } }, { requestState: state2, inputResponses: { "ask-1": ACCEPT } }],
      [args, { requestState: tampered, inputResponses: { "ask-1": ACCEPT } }],
    ]
    for (const [a, options] of rejects) {
      const error = errorOf(await call(server.url, a, options))
      assert.equal(error.code, "INVALID_ARGUMENT")
      assert.equal((error.issues as { path: string }[])[0]?.path, "requestState")
    }
    assert.equal(state.invited.length, 1)
  })

  test("input 거절 = INPUT_DECLINED (input) · 스키마에 맞지 않는 답 = INVALID_ARGUMENT", async () => {
    const args = { command: "users.invite", args: { team: "core" } }
    const declined = errorOf(await call(server.url, args, { inputResponses: { "ask-0": { action: "decline" } } }))
    assert.equal(declined.code, "INPUT_DECLINED")
    assert.equal(declined.kind, "input")
    const invalid = errorOf(
      await call(server.url, args, { inputResponses: { "ask-0": { action: "accept", content: { email: "nope" } } } }),
    )
    assert.equal(invalid.code, "INVALID_ARGUMENT")
  })

  test("SSE 스트림 종료 = ctx.signal aborted", async () => {
    const before = { ...state }
    const controller = new AbortController()
    const res = await post(server.url, { command: "jobs.wait", args: { ms: 10_000, report: true } }, {
      progressToken: "p-abort",
      signal: controller.signal,
    })
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let text = ""
    while (!text.includes("notifications/progress")) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
    }
    assert.equal(state.started, before.started + 1)
    controller.abort()
    await reader.cancel().catch(() => {})
    await waitFor(() => state.aborted === before.aborted + 1)
  })
})

describe("주기 progress", () => {
  let server: McpHttpServer
  before(async () => {
    server = await startMcpHttpServer({ registry, auth: bearerAuth, progressInterval: 40, server: { port: 0 } })
  })
  after(() => server.close())

  test("핸들러 보고 없이도 간격마다 notifications/progress · 값은 증가", async () => {
    const res = await post(server.url, { command: "jobs.wait", args: { ms: 300 } }, { progressToken: "p-keep" })
    const messages = sseMessages(await res.text())
    const progress = messages.filter((m) => m.method === "notifications/progress").map((m) => m.params)
    assert.ok(progress.length >= 3, `progress notifications: ${progress.length}`)
    for (const p of progress) assert.equal(p.progressToken, "p-keep")
    assertIncreasing(progress.map((p) => p.progress))
    const response = messages.find((m) => m.id !== undefined)
    assert.deepEqual(response?.result?.structuredContent, { waited: true })
  })

  test("핸들러 progress 이후 keepalive 는 마지막 total · message 를 유지하고 값을 올린다", async () => {
    const res = await post(server.url, { command: "jobs.wait", args: { ms: 200, report: true } }, { progressToken: "p-report" })
    const progress = sseMessages(await res.text())
      .filter((m) => m.method === "notifications/progress")
      .map((m) => m.params)
    assert.ok(progress.length >= 2, `progress notifications: ${progress.length}`)
    assert.deepEqual(progress[0], { progressToken: "p-report", progress: 1, total: 2, message: "started" })
    for (const p of progress.slice(1)) {
      assert.equal(p.total, 2)
      assert.equal(p.message, "started")
      assert.ok(p.progress > 1 && p.progress < 1.001)
    }
    assertIncreasing(progress.map((p) => p.progress))
  })

  test("progressToken 없는 요청 = JSON 응답, 알림 없음", async () => {
    const res = await post(server.url, { command: "jobs.wait", args: { ms: 100 } })
    assert.match(res.headers.get("content-type") ?? "", /application\/json/)
    const body = (await res.json()) as { result: Result }
    assert.deepEqual(body.result.structuredContent, { waited: true })
  })
})

describe("URL 모드 ctx.ask (elicitation/create mode url)", () => {
  let server: McpHttpServer
  before(async () => {
    server = await startMcpHttpServer({ registry, auth: bearerAuth, server: { port: 0 } })
  })
  after(() => server.close())
  const URL_ONLY = { elicitation: { url: {} } }
  const BOTH = { elicitation: { form: {}, url: {} } }
  const connect = { command: "github.connect" }

  test("elicitation.url 선언 = mode url InputRequiredResult (requestedSchema 없음)", async () => {
    for (const capabilities of [URL_ONLY, BOTH]) {
      const first = await call(server.url, connect, { capabilities })
      assert.equal(first.resultType, "input_required")
      const request = first.inputRequests?.["ask-0"]
      assert.equal(request?.method, "elicitation/create")
      assert.equal(request?.params.mode, "url")
      assert.equal(request?.params.message, "Connect GitHub")
      assert.equal(request?.params.url, "https://example.test/connect/github")
      assert.equal(request?.params.elicitationId, undefined) // 2026-07-28 = elicitationId 없음
      assert.equal(request?.params.requestedSchema, undefined)
    }
  })

  test("accept 재시도 = true · decline · cancel = false", async () => {
    const answer = async (response: unknown) =>
      (await call(server.url, connect, { capabilities: URL_ONLY, inputResponses: { "ask-0": response } })).structuredContent
    assert.deepEqual(await answer({ action: "accept" }), { accepted: true })
    assert.deepEqual(await answer({ action: "decline" }), { accepted: false })
    assert.deepEqual(await answer({ action: "cancel" }), { accepted: false })
  })

  test("elicitation.url 미선언 = INPUT_UNAVAILABLE (details.url)", async () => {
    for (const capabilities of [{ elicitation: {} }, { elicitation: { form: {} } }, {}]) {
      const error = errorOf(await call(server.url, connect, { capabilities }))
      assert.equal(error.code, "INPUT_UNAVAILABLE", JSON.stringify(capabilities))
      assert.equal(error.url, "https://example.test/connect/github")
    }
    // url 만 선언 = form 요청 (requiresConfirmation) 불가
    const before = state.deleted.length
    const confirm = errorOf(await call(server.url, { command: "users.delete", args: { id: "u5" } }, { capabilities: URL_ONLY }))
    assert.equal(confirm.code, "INPUT_UNAVAILABLE")
    assert.equal(state.deleted.length, before)
  })

  test("http(s) 절대 URL 아님 = EXECUTION_ERROR (TypeError)", async () => {
    for (const url of ["/connect/github", "ftp://example.test/x", "javascript:alert(1)"]) {
      const error = errorOf(await call(server.url, { command: "github.connect", args: { url } }, { capabilities: URL_ONLY }))
      assert.equal(error.code, "EXECUTION_ERROR", url)
      assert.match(String(error.message), /absolute http\(s\) URL/)
    }
  })
})

test("invoke: requiresConfirmation 은 ctx.ask confirm 경유 (CLI 와 공통). 거절 = INPUT_DECLINED · ask 없음 = INPUT_UNAVAILABLE", async () => {
  const principal = TOKENS.admin!
  const asked: string[] = []
  const before = state.deleted.length
  await assert.rejects(
    invoke(registry, "users.delete", { id: "c1" }, { principal, ask: async (r) => (asked.push(r.kind), false) }),
    (e) => isMextError(e, "INPUT_DECLINED") && e.details.kind === "confirm",
  )
  await assert.rejects(invoke(registry, "users.delete", { id: "c1" }, { principal }), (e) => isMextError(e, "INPUT_UNAVAILABLE"))
  // 입력 검증이 확인보다 먼저
  await assert.rejects(
    invoke(registry, "users.delete", {}, { principal, ask: async () => true }),
    (e) => isMextError(e, "INVALID_ARGUMENT"),
  )
  assert.equal(state.deleted.length, before)
  const ok = await invoke(registry, "users.delete", { id: "c1" }, { principal, ask: async (r) => (asked.push(r.kind), true) })
  assert.deepEqual(ok.value, { deleted: "c1" })
  assert.deepEqual(asked, ["confirm", "confirm"])
})

describe("secret: 인스턴스 간 requestState", () => {
  const SECRET = "s".repeat(32)
  const servers: McpHttpServer[] = []
  after(() => Promise.all(servers.map((s) => s.close())))
  async function pair(a: ReturnType<typeof mcpDeclarations>, b: ReturnType<typeof mcpDeclarations>): Promise<[string, string]> {
    const one = await startMcpHttpServer({ registry, auth: bearerAuth, server: { port: 0 }, ...a })
    const two = await startMcpHttpServer({ registry, auth: bearerAuth, server: { port: 0 }, ...b })
    servers.push(one, two)
    return [one.url, two.url]
  }
  /** 인스턴스 1 에서 2번째 ask 까지, 인스턴스 2 에서 마지막 재시도 */
  async function across(first: string, second: string): Promise<Result> {
    const args = { command: "users.invite", args: { team: "edge" } }
    const round = await call(first, args, { inputResponses: { "ask-0": { action: "accept", content: { email: "x@example.com" } } } })
    assert.equal(round.resultType, "input_required")
    return call(second, args, { inputResponses: { "ask-1": ACCEPT }, requestState: round.requestState! })
  }

  test("config.secret · MEXT_SECRET 공유 = 다른 인스턴스에서 재시도 성공", async () => {
    const [a, b] = await pair(mcpDeclarations({ secret: SECRET }, {}), mcpDeclarations({}, { MEXT_SECRET: SECRET }))
    const done = await across(a, b)
    assert.deepEqual(done.structuredContent, { invited: "x@example.com", team: "edge" })
  })

  test("secret 없음 = 인스턴스별 키 → 다른 인스턴스의 requestState 거부", async () => {
    const [a, b] = await pair(mcpDeclarations({}, {}), mcpDeclarations({}, {}))
    const error = errorOf(await across(a, b))
    assert.equal(error.code, "INVALID_ARGUMENT")
    assert.equal((error.issues as { path: string }[])[0]?.path, "requestState")
  })

  test("우선순위 config.secret > MEXT_SECRET · 짧은 MEXT_SECRET = TypeError", () => {
    assert.equal(mcpDeclarations({ secret: SECRET }, { MEXT_SECRET: "e".repeat(32) }).requestStateKey, SECRET)
    assert.equal(mcpDeclarations({}, { MEXT_SECRET: "" }).requestStateKey, undefined)
    assert.throws(() => mcpDeclarations({}, { MEXT_SECRET: "short" }), /MEXT_SECRET must be at least 32 bytes/)
  })
})

test("requestState signer: 만료 · 바인딩 불일치 = 거부", () => {
  let now = 1_000
  const signer = createRequestStateSigner({ key: "k".repeat(32), ttlMs: 100, now: () => now })
  const binding = { principal: "token:u", tool: "execute", command: "users.invite", args: { team: "a" } }
  const token = signer.mint({ "ask-0": { action: "accept" } }, binding)
  assert.deepEqual(signer.verify(token, { ...binding, args: { team: "a" } }), { "ask-0": { action: "accept" } })
  assert.equal(signer.verify(token, { ...binding, tool: "mutate" }), undefined)
  assert.equal(createRequestStateSigner({ key: "x".repeat(32) }).verify(token, binding), undefined)
  now += 101
  assert.equal(signer.verify(token, binding), undefined)
  assert.throws(() => createRequestStateSigner({ key: "short" }), RangeError)
})

/** JSON 또는 SSE 응답에서 JSON-RPC 응답 메시지 */
async function readRpc(res: Response): Promise<{ result?: unknown; error?: unknown }> {
  const text = await res.text()
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) return JSON.parse(text)
  const message = sseMessages(text).find((m) => m.id !== undefined)
  if (!message) throw new Error(`no JSON-RPC response in SSE: ${text}`)
  return message
}

function sseMessages(text: string): any[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)))
}

function assertIncreasing(values: number[]): void {
  for (let i = 1; i < values.length; i++) assert.ok(values[i]! > values[i - 1]!, `not increasing: ${values.join(", ")}`)
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) assert.fail("timed out")
    await new Promise((r) => setTimeout(r, 10))
  }
}
