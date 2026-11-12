import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { createElement } from "react"
import { renderToString } from "react-dom/server"
import { z } from "zod"
import { createMcpFetchHandler, createRegistry, defineCommand, MextError, type McpHttpOptions, type Principal } from "@obov/mext"
import { createAction, type Action, type ActionSnapshot } from "@obov/mext/action"
import { CallError, createClient, type CallOptions, type MextClient } from "@obov/mext/client"
import { useAction } from "@obov/mext/react"

// UI 코어 (specs/http.md §12): createAction 상태 전이 표 · 스냅샷 참조 동일성 · useAction.
// 서버 흐름 = HTTP 모드 client + createMcpFetchHandler, 경합 · 진행률 · task = 호출을 직접 조절하는 가짜 client

const root = join(import.meta.dirname, "..")
const human: Principal = { id: "u1", kind: "token", scopes: ["*"], actor: { kind: "human", id: "u1" } }
const agent: Principal = { id: "a1", kind: "token", scopes: ["*"], actor: { kind: "agent", id: "a1" } }

const registry = createRegistry({
  commands: Object.entries({
    "posts.publish": defineCommand({
      description: "Publish a post",
      input: z.object({ id: z.string() }),
      needsApproval: true,
      execute: ({ id }) => ({ published: id }),
    }),
    "posts.edit": defineCommand({
      description: "Asks for a reason",
      input: z.object({ id: z.string() }),
      async execute({ id }, ctx) {
        const { reason } = await ctx.ask({ kind: "input", message: "Why?", schema: z.object({ reason: z.string() }) })
        return { id, reason }
      },
    }),
    "posts.link": defineCommand({
      description: "Asks to open a URL",
      input: z.object({}),
      async execute(_input, ctx) {
        return { agreed: await ctx.ask({ kind: "url", message: "Connect", url: "https://example.com/connect" }) }
      },
    }),
    "posts.fail": defineCommand({
      description: "Always fails",
      input: z.object({}),
      execute: () => {
        throw new MextError("INPUT_DECLINED", "nope", { command: "posts.fail", kind: "input" })
      },
    }),
  }).map(([id, command]) => ({ id, command })),
})

function httpClient(options: Partial<McpHttpOptions> = {}) {
  const handler = createMcpFetchHandler({ registry, auth: () => human, api: { versions: { v1: { status: "current" } } }, ...options })
  const sent: Headers[] = []
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    sent.push(request.headers)
    return handler.fetch(request)
  }) as typeof globalThis.fetch
  return { client: createClient({ url: "http://127.0.0.1:3100", version: "v1", fetch }), sent }
}

/** 상태 변화 기록 (subscribe) */
function record<I, O>(action: Action<I, O>): ActionSnapshot<I, O>["status"][] {
  const seen: ActionSnapshot<I, O>["status"][] = []
  action.subscribe(() => seen.push(action.getSnapshot().status))
  return seen
}

/** 다음 상태까지 대기 */
async function until<I, O>(action: Action<I, O>, status: ActionSnapshot<I, O>["status"]): Promise<ActionSnapshot<I, O>> {
  const deadline = Date.now() + 3_000
  while (action.getSnapshot().status !== status) {
    if (Date.now() > deadline) throw new Error(`still ${action.getSnapshot().status}, expected ${status}`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  return action.getSnapshot()
}

/** 호출마다 외부에서 끝내는 가짜 client */
function manualClient() {
  const calls: { id: string; input: unknown; options: CallOptions; resolve: (value: unknown) => void; reject: (error: unknown) => void }[] = []
  const client = {
    call: (id: string, input: unknown, options: CallOptions) =>
      new Promise((resolve, reject) => {
        calls.push({ id, input, options, resolve, reject })
        options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true })
      }),
  } as unknown as MextClient
  return { client, calls }
}

describe("createAction 상태 전이 (§12)", () => {
  test("idle → running → done. 스냅샷 = 불변 · 바뀔 때만 새 객체", async () => {
    const { client } = httpClient()
    const action = createAction(client, "posts.publish")
    const idle = action.getSnapshot()
    assert.deepEqual(idle, { status: "idle" })
    assert.ok(Object.isFrozen(idle))
    assert.equal(action.getSnapshot(), idle)
    const seen = record(action)
    await action.run({ id: "p1" }, { confirmed: true })
    const done = action.getSnapshot()
    assert.deepEqual(done, { status: "done", input: { id: "p1" }, value: { published: "p1" } })
    assert.ok(Object.isFrozen(done))
    assert.equal(action.getSnapshot(), done)
    assert.deepEqual(seen, ["running", "done"])
    action.reset()
    assert.equal(action.getSnapshot(), idle)
  })

  test("running → error (CallError). reset = idle, 다른 상태의 reset · confirm · answer = 무시", async () => {
    const { client } = httpClient()
    const action = createAction(client, "posts.fail")
    const seen = record(action)
    action.confirm()
    action.answer(true)
    action.reset()
    action.cancel()
    assert.deepEqual(seen, [])
    await action.run()
    const error = action.getSnapshot()
    assert.equal(error.status, "error")
    assert.ok(error.error instanceof CallError)
    assert.equal(error.error.code, "INPUT_DECLINED")
    action.confirm()
    action.cancel()
    assert.equal(action.getSnapshot(), error)
    action.reset()
    assert.equal(action.getSnapshot().status, "idle")
  })

  test("needsApproval (ask) → confirm → running → done, cancel → idle", async () => {
    const { client } = httpClient()
    const action = createAction(client, "posts.publish")
    const seen = record(action)
    const finished = action.run({ id: "p1" })
    const waiting = await until(action, "needsApproval")
    assert.deepEqual(waiting.approval, { via: "ask", message: 'Run posts.publish with {"id":"p1"}?' })
    assert.deepEqual(waiting.input, { id: "p1" })
    action.confirm()
    assert.equal(action.getSnapshot().status, "running")
    assert.equal(action.getSnapshot().approval, undefined)
    await finished
    assert.deepEqual(action.getSnapshot().value, { published: "p1" })
    assert.deepEqual(seen, ["running", "needsApproval", "running", "done"])

    const second = action.run({ id: "p2" })
    await until(action, "needsApproval")
    action.cancel()
    assert.deepEqual(action.getSnapshot(), { status: "idle" })
    await second
    assert.equal(action.getSnapshot().status, "idle")
  })

  test("needsApproval (client) = APPROVAL_REQUIRED unconfirmed → confirm = Mext-Approval: confirmed 로 다시 호출", async () => {
    const { client, sent } = httpClient({ approval: { surfaces: { http: "client" } } })
    const action = createAction(client, "posts.publish")
    await action.run({ id: "p1" })
    assert.deepEqual(action.getSnapshot(), { status: "needsApproval", input: { id: "p1" }, approval: { via: "client" } })
    assert.equal(sent.length, 1)
    action.confirm()
    await until(action, "done")
    assert.deepEqual(action.getSnapshot().value, { published: "p1" })
    assert.equal(sent[1]!.get("mext-approval"), "confirmed")
    await action.run({ id: "p2" })
    action.cancel()
    assert.equal(action.getSnapshot().status, "idle")
    assert.equal(sent.length, 3)
  })

  test("human_required = error (확인으로 풀 수 없다)", async () => {
    const { client } = httpClient({ auth: () => agent, approval: { surfaces: { http: "client" } } })
    const action = createAction(client, "posts.publish")
    await action.run({ id: "p1" }, { confirmed: true })
    const snapshot = action.getSnapshot()
    assert.equal(snapshot.status, "error")
    assert.equal(snapshot.error?.code, "APPROVAL_REQUIRED")
    assert.equal(snapshot.error?.details.reason, "human_required")
  })

  test("needsInput (form) → answer → running → done, cancel → idle", async () => {
    const { client } = httpClient()
    const action = createAction(client, "posts.edit")
    const finished = action.run({ id: "p1" })
    const waiting = await until(action, "needsInput")
    assert.equal(waiting.request?.kind, "form")
    assert.equal(waiting.request?.message, "Why?")
    action.answer({ action: "accept", content: { reason: "typo" } })
    assert.equal(action.getSnapshot().status, "running")
    assert.equal(action.getSnapshot().request, undefined)
    await finished
    assert.deepEqual(action.getSnapshot().value, { id: "p1", reason: "typo" })

    void action.run({ id: "p2" })
    await until(action, "needsInput")
    action.cancel()
    assert.deepEqual(action.getSnapshot(), { status: "idle" })
  })

  test("needsInput (url) → answer(true) → done", async () => {
    const { client } = httpClient()
    const action = createAction(client, "posts.link")
    void action.run()
    const waiting = await until(action, "needsInput")
    assert.equal(waiting.request?.url, "https://example.com/connect")
    action.answer(true)
    assert.deepEqual((await until(action, "done")).value, { agreed: true })
  })
})

describe("createAction 호출 조절", () => {
  test("running 중 run = 이전 호출 취소 (signal abort), 마지막 호출만 반영", async () => {
    const { client, calls } = manualClient()
    const action = createAction(client, "x")
    const first = action.run({ n: 1 })
    const second = action.run({ n: 2 })
    assert.equal(calls[0]!.options.signal?.aborted, true)
    assert.equal(calls[1]!.options.signal?.aborted, false)
    calls[1]!.resolve("two")
    await Promise.all([first, second])
    assert.deepEqual(action.getSnapshot(), { status: "done", input: { n: 2 }, value: "two" })
  })

  test("취소된 호출의 늦은 결과 · 진행률 = 무시", async () => {
    const { client, calls } = manualClient()
    const action = createAction(client, "x")
    void action.run({ n: 1 })
    const stale = calls[0]!
    action.cancel()
    stale.options.onProgress?.({ progress: 1 })
    stale.resolve("late")
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.deepEqual(action.getSnapshot(), { status: "idle" })
  })

  test("running 중 progress · task = 새 스냅샷, 다음 run = 비움", async () => {
    const { client, calls } = manualClient()
    const action = createAction(client, "x")
    void action.run({ n: 1 })
    const before = action.getSnapshot()
    calls[0]!.options.onProgress?.({ progress: 1, total: 2, message: "half" })
    const after = action.getSnapshot()
    assert.notEqual(after, before)
    assert.deepEqual(after.progress, { progress: 1, total: 2, message: "half" })
    calls[0]!.options.onTask?.({ taskId: "t1", status: "working" })
    assert.deepEqual(action.getSnapshot().task, { taskId: "t1", status: "working" })
    assert.deepEqual(action.getSnapshot().progress, { progress: 1, total: 2, message: "half" })
    void action.run({ n: 2 })
    assert.deepEqual(action.getSnapshot(), { status: "running", input: { n: 2 } })
  })

  test("run 옵션 confirmed · onContent 전달, CallError 아닌 예외 = error UNEXPECTED_ERROR (거부하지 않는다)", async () => {
    const { client, calls } = manualClient()
    const action = createAction(client, "x")
    const onContent = () => {}
    const finished = action.run({}, { confirmed: true, onContent })
    assert.equal(calls[0]!.options.confirmed, true)
    assert.equal(calls[0]!.options.onContent, onContent)
    const boom = new RangeError("boom")
    calls[0]!.reject(boom)
    await finished
    const snapshot = action.getSnapshot()
    assert.equal(snapshot.status, "error")
    assert.ok(snapshot.error instanceof CallError)
    assert.equal(snapshot.error.code, "UNEXPECTED_ERROR")
    assert.equal(snapshot.error.cause, boom)
  })

  test("subscribe 해제 = 알림 없음. 메서드 = 분리해서 써도 된다", async () => {
    const { client, calls } = manualClient()
    const { run, cancel, getSnapshot, subscribe } = createAction(client, "x")
    let count = 0
    const off = subscribe(() => count++)
    void run({})
    assert.equal(count, 1)
    off()
    cancel()
    assert.equal(count, 1)
    assert.equal(getSnapshot().status, "idle")
    assert.equal(calls[0]!.options.signal?.aborted, true)
  })
})

describe("useAction (@obov/mext/react)", () => {
  test("[snapshot, action] = 초기 idle 스냅샷 (서버 렌더)", () => {
    const { client } = httpClient()
    let captured: Action | undefined
    function View() {
      const [state, action] = useAction(client, "posts.publish")
      captured = action as Action
      return createElement("span", null, state.status)
    }
    assert.equal(renderToString(createElement(View)), "<span>idle</span>")
    assert.equal(captured?.id, "posts.publish")
  })
})

describe("번들 경계", () => {
  async function bundle(entry: string) {
    const rolldown = (await import("rolldown")) as unknown as {
      build(options: Record<string, unknown>): Promise<{ output: { type: string; code?: string }[] }>
    }
    const externals: string[] = []
    const { output } = await rolldown.build({
      input: join(root, entry),
      platform: "browser",
      write: false,
      logLevel: "silent",
      external: (id: string) => {
        if (id.startsWith(".") || id.startsWith("/")) return false
        externals.push(id)
        return true
      },
      output: { format: "esm" },
    })
    return { externals: [...new Set(externals)].sort(), code: output.map((o) => o.code ?? "").join("\n") }
  }

  test("@obov/mext/action = bare import 없음 (react · node: · zod · MCP SDK 없음)", async () => {
    const { externals, code } = await bundle("packages/mext/src/action/index.ts")
    assert.deepEqual(externals, [])
    assert.ok(code.includes("createAction"))
  })

  test("@obov/mext/react = react 만 import", async () => {
    const { externals } = await bundle("packages/mext/src/react/index.ts")
    assert.deepEqual(externals, ["react"])
  })
})
