import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { trace } from "@opentelemetry/api"
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base"
import { z } from "zod"
import {
  createMcpFetchHandler,
  createTaskRuntime,
  defineCommand,
  describeCommand,
  invoke,
  loadInstrumentation,
  loadRegistry,
  memoryState,
  startMcpHttpServer,
  TASKS_EXTENSION,
  unauthenticated,
  type AbortReason,
  type McpHttpOptions,
  type McpHttpServer,
  type MextState,
  type MextStore,
  type Principal,
  type Registry,
} from "@obov/mext"
import { registryFromManifest } from "@obov/mext/start"
import { buildManifest, createRegistry, hasTaskCommands, type BuildManifest } from "@obov/mext"
import { state } from "./fixtures/tasks/state.ts"

const VERSION = "2026-07-28"
const commandsDir = join(import.meta.dirname, "fixtures/tasks/commands")
const TASKS = { [TASKS_EXTENSION]: {} }
/** 테스트 시간 간격 (30초 대기 없이) */
const TIMING = { heartbeatMs: 30, lostAfterMs: 2_000, storePollMs: 20, shutdownMs: 500 }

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

interface RpcOptions {
  token?: string
  /** 요청 _meta 의 clientCapabilities. 기본 = elicitation + tasks 확장 선언 */
  capabilities?: Record<string, unknown>
  progressToken?: string
}

let nextId = 1

function rpcRequest(url: string, method: string, params: Record<string, unknown>, options: RpcOptions = {}): Request {
  const meta: Record<string, unknown> = {
    "io.modelcontextprotocol/protocolVersion": VERSION,
    "io.modelcontextprotocol/clientCapabilities": options.capabilities ?? { elicitation: {}, extensions: TASKS },
  }
  if (options.progressToken !== undefined) meta.progressToken = options.progressToken
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": VERSION,
    "Mcp-Method": method,
    Authorization: `Bearer ${options.token ?? "admin"}`,
  }
  if (method === "tools/call") {
    headers["Mcp-Name"] = String(params.name)
    const command = (params.arguments as { command?: unknown } | undefined)?.command
    if (typeof command === "string") headers["Mcp-Param-Command"] = command
  } else if (typeof params.taskId === "string") headers["Mcp-Name"] = params.taskId
  return new Request(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: meta } }),
  })
}

type Fetcher = (request: Request) => Promise<Response>

async function rpc(fetcher: Fetcher, url: string, method: string, params: Record<string, unknown>, options: RpcOptions = {}) {
  const res = await fetcher(rpcRequest(url, method, params, options))
  const text = await res.text()
  const contentType = res.headers.get("content-type") ?? ""
  const body = contentType.includes("text/event-stream")
    ? text
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => JSON.parse(l.slice(5)))
        .find((m) => m.id !== undefined)
    : JSON.parse(text)
  return { status: res.status, contentType, body: body as { result?: any; error?: { code: number; message: string; data?: any } } }
}

const httpFetch: Fetcher = (request) => fetch(request)

/** tools/call (execute dispatcher) */
async function callTool(url: string, command: string, args: Record<string, unknown>, options: RpcOptions & { inputResponses?: unknown } = {}) {
  const params: Record<string, unknown> = { name: "execute", arguments: { command, args } }
  if (options.inputResponses) params.inputResponses = options.inputResponses
  const { body, status, contentType } = await rpc(httpFetch, url, "tools/call", params, options)
  assert.equal(status, 200, JSON.stringify(body))
  assert.ok(body.result, JSON.stringify(body))
  return { result: body.result, contentType }
}

async function taskRpc(url: string, method: "tasks/get" | "tasks/update" | "tasks/cancel", params: Record<string, unknown>, options: RpcOptions = {}) {
  const { body } = await rpc(httpFetch, url, method, params, options)
  return body
}

async function getTask(url: string, taskId: string, options: RpcOptions = {}) {
  const body = await taskRpc(url, "tasks/get", { taskId }, options)
  assert.ok(body.result, JSON.stringify(body))
  return body.result
}

/** tasks/get 을 조건이 맞을 때까지 폴링 */
async function pollTask(url: string, taskId: string, until: (task: any) => boolean, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const task = await getTask(url, taskId)
    if (until(task)) return task
    if (Date.now() > deadline) throw new Error(`task ${taskId} did not reach the expected state: ${JSON.stringify(task)}`)
    await sleep(10)
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function startServer(options: Partial<McpHttpOptions> = {}): Promise<McpHttpServer> {
  return startMcpHttpServer({ registry, auth: bearerAuth, server: { port: 0 }, taskTiming: TIMING, ...options })
}

describe("tasks 확장: 선언 · 생성 · 결과", () => {
  let server: McpHttpServer
  before(async () => {
    server = await startServer({ state: memoryState() })
  })
  after(() => server.close())

  test("server/discover: state.store + task 명령어 = capabilities.extensions 선언", async () => {
    const { body } = await rpc(httpFetch, server.url, "server/discover", {})
    assert.deepEqual(body.result.capabilities.extensions, TASKS)
    const stateless = await startServer()
    try {
      const { body: none } = await rpc(httpFetch, stateless.url, "server/discover", {})
      assert.equal(none.result.capabilities.extensions, undefined)
    } finally {
      await stateless.close()
    }
  })

  test("2025 initialize: tasks 확장 선언 없음 (같은 서버의 2026 server/discover 에는 있다)", async () => {
    const res = await fetch(server.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
        Authorization: "Bearer admin",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "old-client", version: "1.0.0" } },
      }),
    })
    assert.equal(res.status, 200)
    const text = await res.text()
    const message = JSON.parse(text.includes("data:") ? text.split("\n").find((l) => l.startsWith("data:"))!.slice(5) : text)
    const capabilities = message.result.capabilities as Record<string, any>
    assert.equal(message.result.protocolVersion, "2025-11-25")
    assert.equal(capabilities.extensions?.[TASKS_EXTENSION], undefined, JSON.stringify(capabilities))
    assert.equal(capabilities.experimental?.[TASKS_EXTENSION], undefined, JSON.stringify(capabilities))
    const { body } = await rpc(httpFetch, server.url, "server/discover", {})
    assert.deepEqual(body.result.capabilities.extensions, TASKS)
  })

  test("task 명령어: CreateTaskResult (JSON 응답) → tasks/get completed 결과 = 동기 tools/call 결과", async () => {
    const { result: created, contentType } = await callTool(server.url, "jobs.deploy", { env: "prod" }, { progressToken: "p1" })
    assert.match(contentType, /application\/json/)
    assert.equal(created.resultType, "task")
    assert.match(created.taskId, /^[A-Za-z0-9_-]{22}$/)
    assert.equal(created.status, "working")
    assert.equal(created.ttlMs, 3_600_000)
    assert.equal(created.pollIntervalMs, 2_000)
    assert.ok(!Number.isNaN(Date.parse(created.createdAt)))

    const done = await pollTask(server.url, created.taskId, (t) => t.status === "completed")
    const { result: sync } = await callTool(server.url, "jobs.deploy", { env: "prod" }, { capabilities: { elicitation: {} } })
    assert.equal(sync.resultType, "complete")
    const { _meta: taskMeta, ...taskResult } = done.result
    const { _meta: syncMeta, ...syncResult } = sync
    assert.deepEqual(taskResult, syncResult)
    assert.deepEqual(taskResult.structuredContent, { env: "prod", deployed: true })
    assert.equal(taskMeta["dev.mext/manifestHash"], syncMeta["dev.mext/manifestHash"])
  })

  test("CommandError = completed + isError 결과 (동기와 같음). failed 는 프로토콜 오류만", async () => {
    const { result: created } = await callTool(server.url, "jobs.deploy", { env: "dev", fail: true })
    const done = await pollTask(server.url, created.taskId, (t) => t.status !== "working")
    assert.equal(done.status, "completed")
    const { result: sync } = await callTool(server.url, "jobs.deploy", { env: "dev", fail: true }, { capabilities: {} })
    assert.equal(done.result.isError, true)
    assert.deepEqual(done.result.structuredContent, sync.structuredContent)
    assert.equal(done.result.structuredContent.error.code, "DEPLOY_FAILED")
  })

  test("command 노출 + outputSchema: CreateTaskResult 는 SDK output 검증 대상 아님, 완료 result = 동기 결과", async () => {
    const command = await startServer({ state: memoryState(), tools: "command" })
    try {
      const call = (capabilities?: Record<string, unknown>) =>
        rpc(httpFetch, command.url, "tools/call", { name: "jobs.deploy", arguments: { env: "prod" } }, capabilities ? { capabilities } : {})
      const { body } = await call()
      assert.equal(body.result.resultType, "task", JSON.stringify(body))
      assert.equal(body.result.isError, undefined)
      const done = await pollTask(command.url, body.result.taskId, (t) => t.status === "completed")
      const { body: sync } = await call({ elicitation: {} })
      const { _meta: _t, ...taskResult } = done.result
      const { _meta: _s, ...syncResult } = sync.result
      assert.deepEqual(taskResult, syncResult)
      assert.deepEqual(taskResult.structuredContent, { env: "prod", deployed: true })
    } finally {
      await command.close()
    }
  })

  test("ctx.progress = statusMessage (message 없으면 progress)", async () => {
    const { result: created } = await callTool(server.url, "jobs.hang", {})
    const running = await pollTask(server.url, created.taskId, (t) => t.statusMessage !== undefined)
    assert.equal(running.status, "working")
    assert.equal(running.statusMessage, "3")
    state.release!()
    const done = await pollTask(server.url, created.taskId, (t) => t.status === "completed")
    assert.deepEqual(done.result.structuredContent, { released: true })
  })

  test("ctx.task: task 실행 = CreateTaskResult 의 taskId, 동기 (확장 미선언) · CLI 로컬 (invoke) = undefined", async () => {
    const { result: created } = await callTool(server.url, "jobs.whoami", {})
    assert.equal(created.resultType, "task")
    const done = await pollTask(server.url, created.taskId, (t) => t.status === "completed")
    assert.deepEqual(done.result.structuredContent, { taskId: created.taskId })

    const { result: sync } = await callTool(server.url, "jobs.whoami", {}, { capabilities: { elicitation: {} } })
    assert.equal(sync.resultType, "complete")
    assert.deepEqual(sync.structuredContent, { taskId: null })

    const local = await invoke(registry, "jobs.whoami", {}, { principal: { id: "local", kind: "local", scopes: ["*"] } })
    assert.deepEqual(local.value, { taskId: null })
  })

  test("확장 미선언 클라이언트 · task 아닌 명령어 = 동기", async () => {
    const { result } = await callTool(server.url, "jobs.deploy", { env: "qa" }, { capabilities: { elicitation: {} } })
    assert.equal(result.resultType, "complete")
    assert.deepEqual(result.structuredContent, { env: "qa", deployed: true })
    const { result: status } = await callTool(server.url, "jobs.status", { id: "j1" })
    assert.equal(status.resultType, "complete")
    assert.deepEqual(status.structuredContent, { id: "j1", status: "ok" })
  })

  test("생성 시점 = 검증 · 권한 · requiresConfirmation 통과 후. 그 전 실패 = 동기 응답", async () => {
    const { result: invalid } = await callTool(server.url, "jobs.deploy", {})
    assert.equal(invalid.isError, true)
    assert.equal(invalid.structuredContent.error.code, "INVALID_ARGUMENT")

    const { result: confirm } = await callTool(server.url, "jobs.remove", { id: "j9" })
    assert.equal(confirm.resultType, "input_required")
    const { result: created } = await callTool(server.url, "jobs.remove", { id: "j9" }, {
      inputResponses: { "ask-0": { action: "accept", content: { confirm: true } } },
    })
    assert.equal(created.resultType, "task")
    const done = await pollTask(server.url, created.taskId, (t) => t.status === "completed")
    assert.deepEqual(done.result.structuredContent, { removed: "j9" })
  })

  test("principal 바인딩: 다른 주체 · 없는 taskId = -32602", async () => {
    const { result: created } = await callTool(server.url, "jobs.deploy", { env: "stage" })
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"] as const) {
      const body = await taskRpc(server.url, method, { taskId: created.taskId, inputResponses: {} }, { token: "other" })
      assert.equal(body.error?.code, -32602, `${method}: ${JSON.stringify(body)}`)
    }
    const unknown = await taskRpc(server.url, "tasks/get", { taskId: "AAAAAAAAAAAAAAAAAAAAAA" })
    assert.equal(unknown.error?.code, -32602)
    await pollTask(server.url, created.taskId, (t) => t.status === "completed")
  })

  test("state 없음 = 동기 실행 (확장을 선언한 클라이언트라도)", async () => {
    const stateless = await startServer()
    try {
      const { result } = await callTool(stateless.url, "jobs.deploy", { env: "prod" })
      assert.equal(result.resultType, "complete")
      assert.deepEqual(result.structuredContent, { env: "prod", deployed: true })
    } finally {
      await stateless.close()
    }
  })
})

describe("tasks 확장: ctx.ask · cancel · heartbeat · ttl", () => {
  for (const [label, makeState] of [
    ["bus", () => memoryState()],
    ["bus 없음 (store 폴링)", () => ({ store: memoryState().store })],
  ] as const) {
    test(`ask → input_required → tasks/update → completed, 재실행 없음 (${label})`, async () => {
      const shared = makeState()
      // 실행 프로세스 · 조회 · 답을 받는 프로세스가 다른 인스턴스
      const executor = await startServer({ state: shared })
      const server = await startServer({ state: shared })
      try {
        const before = state.waitStarted
        const { result: created } = await callTool(executor.url, "jobs.wait", {})
        assert.equal(created.ttlMs, 60_000)
        const first = await pollTask(server.url, created.taskId, (t) => t.status === "input_required")
        assert.deepEqual(Object.keys(first.inputRequests), ["ask-0"])
        assert.equal(first.inputRequests["ask-0"].method, "elicitation/create")
        assert.equal(first.inputRequests["ask-0"].params.mode, "form")
        assert.deepEqual(first.inputRequests["ask-0"].params.requestedSchema.required, ["name"])

        const ack = await taskRpc(server.url, "tasks/update", {
          taskId: created.taskId,
          inputResponses: { "ask-0": { action: "accept", content: { name: "Luca" } }, "ask-9": { action: "accept" } },
        })
        assert.equal(ack.result?.resultType, "complete")
        const second = await pollTask(server.url, created.taskId, (t) => t.inputRequests?.["ask-1"] !== undefined)
        assert.equal(second.status, "input_required")
        assert.deepEqual(Object.keys(second.inputRequests), ["ask-1"])
        // 이미 답한 키 = 무시
        await taskRpc(server.url, "tasks/update", {
          taskId: created.taskId,
          inputResponses: { "ask-0": { action: "accept", content: { name: "Other" } } },
        })
        await taskRpc(server.url, "tasks/update", {
          taskId: created.taskId,
          inputResponses: { "ask-1": { action: "accept", content: { confirm: true } } },
        })
        const done = await pollTask(server.url, created.taskId, (t) => t.status === "completed")
        assert.deepEqual(done.result.structuredContent, { greeting: "hello Luca" })
        assert.equal(done.inputRequests, undefined)
        assert.equal(state.waitStarted, before + 1)
      } finally {
        await executor.close()
        await server.close()
      }
    })
  }

  test("ask: elicitation 미선언 클라이언트 = INPUT_UNAVAILABLE (completed isError, MRTR 과 같음)", async () => {
    const server = await startServer({ state: memoryState() })
    try {
      const { result: created } = await callTool(server.url, "jobs.wait", {}, { capabilities: { extensions: TASKS } })
      const done = await pollTask(server.url, created.taskId, (t) => t.status === "completed")
      assert.equal(done.result.structuredContent.error.code, "INPUT_UNAVAILABLE")
    } finally {
      await server.close()
    }
  })

  for (const [label, makeState] of [
    ["bus", () => memoryState()],
    ["bus 없음 (store 폴링)", () => ({ store: memoryState().store })],
  ] as const) {
    test(`tasks/cancel → ctx.signal abort → cancelled (${label})`, async () => {
      const shared = makeState()
      // 실행 프로세스 · 취소 요청을 받는 프로세스가 다른 인스턴스
      const executor = await startServer({ state: shared })
      const other = await startServer({ state: shared })
      try {
        const aborted = state.aborted
        const { result: created } = await callTool(executor.url, "jobs.hang", {})
        await pollTask(other.url, created.taskId, (t) => t.statusMessage === "3")
        const ack = await taskRpc(other.url, "tasks/cancel", { taskId: created.taskId })
        assert.equal(ack.result?.resultType, "complete")
        const done = await pollTask(other.url, created.taskId, (t) => t.status !== "working")
        assert.equal(done.status, "cancelled")
        assert.equal(done.result, undefined)
        assert.equal(state.aborted, aborted + 1)
        // 종료 후 cancel · update = 무시
        assert.ok((await taskRpc(other.url, "tasks/cancel", { taskId: created.taskId })).result)
      } finally {
        await executor.close()
        await other.close()
      }
    })
  }

  test("heartbeat 중단 = failed (TASK_LOST)", async () => {
    const shared = memoryState()
    let frozen = false
    // 실행 프로세스 유실 흉내: 그 프로세스의 쓰기만 사라진다
    const store: MextStore = {
      get: (key) => shared.store.get(key),
      set: async (key, value, options) => (frozen ? undefined : shared.store.set(key, value, options)),
      delete: (key) => shared.store.delete(key),
    }
    const timing = { ...TIMING, heartbeatMs: 20, lostAfterMs: 150 }
    const executor = await startServer({ state: { store, bus: shared.bus }, taskTiming: timing })
    const reader = await startServer({ state: shared, taskTiming: timing })
    try {
      const { result: created } = await callTool(executor.url, "jobs.hang", {})
      await sleep(300)
      assert.equal((await getTask(reader.url, created.taskId)).status, "working")
      frozen = true
      await sleep(300)
      const lost = await getTask(reader.url, created.taskId)
      assert.equal(lost.status, "failed")
      assert.equal(lost.error.code, -32603)
      assert.equal(lost.error.data.code, "TASK_LOST")
      assert.equal(lost.result, undefined)
      state.release!()
    } finally {
      frozen = false
      await executor.close()
      await reader.close()
    }
  })

  test("ttl: 종료 후 ttlMs 동안 tasks/get, 이후 없는 task (-32602)", async () => {
    let now = Date.now()
    const server = await startServer({ state: memoryState({ now: () => now }) })
    try {
      const { result: created } = await callTool(server.url, "jobs.deploy", { env: "prod" })
      await pollTask(server.url, created.taskId, (t) => t.status === "completed")
      now += 3_600_000 - 1
      assert.equal((await getTask(server.url, created.taskId)).status, "completed")
      now += 2
      assert.equal((await taskRpc(server.url, "tasks/get", { taskId: created.taskId })).error?.code, -32602)
    } finally {
      await server.close()
    }
  })

  test("종료 (SIGTERM · SIGINT → close) = 실행 중 task cancelled 기록", async () => {
    const shared = memoryState()
    const executor = await startServer({ state: shared })
    const reader = await startServer({ state: shared })
    try {
      const { result: created } = await callTool(executor.url, "jobs.hang", {})
      await pollTask(reader.url, created.taskId, (t) => t.statusMessage === "3")
      await executor.close()
      assert.equal((await getTask(reader.url, created.taskId)).status, "cancelled")
    } finally {
      await reader.close()
    }
  })

  test("ctx.signal.reason: tasks/cancel = cancelled, 서버 종료 (close) = shutdown. Error · name AbortError", async () => {
    const shared = memoryState()
    const executor = await startServer({ state: shared })
    const reader = await startServer({ state: shared })
    try {
      const before = state.reasons.length
      const { result: first } = await callTool(executor.url, "jobs.hang", {})
      await pollTask(reader.url, first.taskId, (t) => t.statusMessage === "3")
      await taskRpc(reader.url, "tasks/cancel", { taskId: first.taskId })
      await pollTask(reader.url, first.taskId, (t) => t.status === "cancelled")
      const cancelled = state.reasons[before] as AbortReason
      assert.ok(cancelled instanceof Error)
      assert.equal(cancelled.name, "AbortError")
      assert.equal(cancelled.kind, "cancelled")

      const { result: second } = await callTool(executor.url, "jobs.hang", {})
      await pollTask(reader.url, second.taskId, (t) => t.statusMessage === "3")
      await executor.close()
      const shutdown = state.reasons[before + 1] as AbortReason
      assert.ok(shutdown instanceof Error)
      assert.equal(shutdown.name, "AbortError")
      assert.equal(shutdown.kind, "shutdown")
    } finally {
      await reader.close()
    }
  })

  test("종료 cleanup 상한: signal 을 무시하는 핸들러 = shutdownMs 후 cancelled, 늦은 결과는 버린다", async () => {
    const stubborn = createRegistry({
      commands: [
        {
          id: "jobs.stubborn",
          command: defineCommand({
            description: "Ignores ctx.signal",
            input: z.object({}),
            task: true,
            execute: () => new Promise((resolve) => setTimeout(() => resolve({ late: true }), 150)),
          }),
        },
      ],
    })
    const runtime = createTaskRuntime({ state: memoryState(), timing: { ...TIMING, shutdownMs: 30 } })
    const principal = TOKENS.admin!
    const created = await invoke(stubborn, "jobs.stubborn", {}, { principal, detach: runtime.request({ principal, modes: { form: true, url: false } }).detach })
    const taskId = (created.detached as { taskId: string }).taskId
    const started = Date.now()
    await runtime.close()
    assert.ok(Date.now() - started < 140)
    assert.equal((await runtime.get(taskId, principal)).status, "cancelled")
    await sleep(200)
    assert.equal((await runtime.get(taskId, principal)).status, "cancelled")
  })

  test("store 예외 = 그 요청 -32603 + stderr 1줄", async () => {
    const broken: MextState = {
      store: {
        get: async () => undefined,
        set: async () => {
          throw new Error("redis down")
        },
        delete: async () => {},
      },
    }
    const server = await startServer({ state: broken })
    // oxlint-disable-next-line typescript/unbound-method -- 원본 참조 보관 · 복원
    const write = process.stderr.write
    const lines: string[] = []
    process.stderr.write = ((chunk: string) => (lines.push(String(chunk)), true)) as typeof process.stderr.write
    try {
      const { body } = await rpc(httpFetch, server.url, "tools/call", { name: "execute", arguments: { command: "jobs.deploy", args: { env: "x" } } })
      assert.equal(body.error?.code, -32603, JSON.stringify(body))
      assert.deepEqual(lines, ["mext: state store error: redis down\n"])
    } finally {
      process.stderr.write = write
      await server.close()
    }
  })
})

describe("handler.js waitUntil", () => {
  test("waitUntil 있는 요청만 선언 · 생성. task 실행 promise 를 waitUntil 로 넘긴다", async () => {
    const handler = createMcpFetchHandler({ registry, auth: bearerAuth, state: memoryState(), taskTiming: TIMING, taskExecution: "waitUntil" })
    const url = "http://127.0.0.1/mcp"
    try {
      const plain: Fetcher = (request) => handler.fetch(request)
      const { body: discover } = await rpc(plain, url, "server/discover", {})
      assert.equal(discover.result.capabilities.extensions, undefined)
      const { body: sync } = await rpc(plain, url, "tools/call", { name: "execute", arguments: { command: "jobs.deploy", args: { env: "a" } } })
      assert.equal(sync.result.resultType, "complete")

      const pending: Promise<unknown>[] = []
      const ctx = { waitUntil: (promise: Promise<unknown>) => void pending.push(promise) }
      const withWait: Fetcher = (request) => handler.fetch(request, ctx)
      const { body: declared } = await rpc(withWait, url, "server/discover", {})
      assert.deepEqual(declared.result.capabilities.extensions, TASKS)
      const { body: created } = await rpc(withWait, url, "tools/call", { name: "execute", arguments: { command: "jobs.deploy", args: { env: "b" } } })
      assert.equal(created.result.resultType, "task")
      assert.equal(pending.length, 1)
      await pending[0]
      const { body: done } = await rpc(plain, url, "tasks/get", { taskId: created.result.taskId })
      assert.equal(done.result.status, "completed")
      assert.deepEqual(done.result.result.structuredContent, { env: "b", deployed: true })
    } finally {
      await handler.close()
    }
  })
})

describe("defineCommand task · manifest · span", () => {
  test("task: true = 기본 ttlMs, { ttlMs } 검증, describeCommand 에 task (manifestHash 제외)", () => {
    const base = { description: "d", input: z.object({}), execute: () => null }
    assert.deepEqual(defineCommand({ ...base, task: true }).task, { ttlMs: 3_600_000 })
    assert.deepEqual(defineCommand({ ...base, task: { ttlMs: 5 } }).task, { ttlMs: 5 })
    assert.equal("task" in defineCommand(base), false)
    assert.equal("task" in defineCommand({ ...base, task: false }), false)
    for (const bad of [{ ttlMs: 0 }, { ttlMs: 1.5 }, {}, "yes"]) {
      assert.throws(() => defineCommand({ ...base, task: bad as never }), TypeError)
    }
    assert.deepEqual(describeCommand(registry.commands.get("jobs.deploy")!).task, { ttlMs: 3_600_000 })
    assert.equal(describeCommand(registry.commands.get("jobs.status")!).task, undefined)
  })

  test("mext build manifest → lazy Registry 에 task 유지 (mext start · handler.js 의 선언 조건)", () => {
    const base = buildManifest(registry)
    const manifest = {
      ...base,
      mextVersion: "0.0.0",
      buildId: "b",
      manifestHash: "h",
      tools: "execute",
      commands: base.commands.map((c) => ({ ...c, module: `commands/${c.id}.js` })),
    } as BuildManifest
    const lazy = registryFromManifest(manifest, "/nonexistent/.mext")
    assert.deepEqual(lazy.commands.get("jobs.wait")!.command.task, { ttlMs: 60_000 })
    assert.equal(lazy.commands.get("jobs.status")!.command.task, undefined)
    assert.equal(hasTaskCommands(lazy), true)
  })

  test("span = task 실행 전체 (CreateTaskResult 응답 후 종료)", async () => {
    const exporter = new InMemorySpanExporter()
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    // false = 다른 테스트 파일이 전역 provider 를 남김 (Bun = 같은 프로세스). span 이 이 exporter 로 오지 않는다
    assert.equal(trace.setGlobalTracerProvider(provider), true, "global TracerProvider already registered by another test file")
    try {
      const instrumentation = await loadInstrumentation()
      const runtime = createTaskRuntime({ state: memoryState(), timing: TIMING })
      const principal = TOKENS.admin!
      const request = runtime.request({ principal, modes: { form: true, url: false } })
      const created = await invoke(registry, "jobs.hang", {}, { principal, instrumentation, detach: request.detach })
      assert.equal((created.detached as { resultType: string }).resultType, "task")
      await sleep(20)
      assert.deepEqual(exporter.getFinishedSpans(), [])
      state.release!()
      const taskId = (created.detached as { taskId: string }).taskId
      for (let i = 0; i < 100 && (await runtime.get(taskId, principal)).status !== "completed"; i++) await sleep(10)
      // completed 기록 (store) 뒤 span 종료까지 비동기 단계가 남는다 (bus 구독 해제 · invoke 반환). 기록을 본 직후 = 아직 열려 있을 수 있다
      for (let i = 0; i < 100 && exporter.getFinishedSpans().length === 0; i++) await sleep(10)
      assert.deepEqual(
        exporter.getFinishedSpans().map((s) => s.name),
        ["mext.command jobs.hang"],
      )
      await runtime.close()
    } finally {
      trace.disable()
      await provider.shutdown()
    }
  })
})
