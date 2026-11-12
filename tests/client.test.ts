import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { z } from "zod"
import {
  ANONYMOUS,
  CommandError,
  createRegistry,
  defineCommand,
  memoryState,
  startMcpHttpServer,
  unauthenticated,
  VERSION,
  type Command,
  type McpHttpServer,
  type Principal,
  type ToolExposure,
} from "@obov/mext"
import { APPROVAL_META_KEY, CallError, createClient, isCallError, type InputRequestInfo, type MextClient, type TaskStatus } from "@obov/mext/client"

// 타입 client (specs/client.md): 같은 시나리오를 세 노출 방식 (execute · split · command) 서버에 실행.
// 서버 = startMcpHttpServer (실제 HTTP). 검증 = 반환값 · CallError 본문 · 서버가 받은 요청

const root = join(import.meta.dirname, "..")

/** 핸들러 실행 기록 */
const ran: string[] = []

function commands(): Record<string, Command<any, any>> {
  return {
    "users.get": defineCommand({
      description: "Get a user",
      input: z.object({ id: z.string() }),
      readOnly: true,
      examples: [{ id: "usr_1" }],
      execute: ({ id }, ctx) => ({ id, name: "Ada", principal: ctx.principal.id, client: ctx.caller.client?.name ?? null, surface: ctx.caller.surface }),
    }),
    "users.list": defineCommand({
      description: "List users",
      input: z.object({ limit: z.number().default(10) }),
      readOnly: true,
      execute: ({ limit }) => [{ id: "usr_1", limit }],
    }),
    "users.rename": defineCommand({
      description: "Rename a user",
      input: z.object({ id: z.string(), name: z.string() }),
      scopes: ["users:write"],
      aliases: ["mv"],
      execute: ({ id, name }) => {
        ran.push(`rename:${id}`)
        return { id, name }
      },
    }),
    "users.remove": defineCommand({
      description: "Remove a user",
      input: z.object({ id: z.string() }),
      destructive: true,
      requiresConfirmation: true,
      execute: ({ id }) => {
        ran.push(`remove:${id}`)
        return { removed: id }
      },
    }),
    "users.invite": defineCommand({
      description: "Invite a user (asks for the email)",
      input: z.object({}),
      async execute(_input, ctx) {
        const { email } = await ctx.ask({ kind: "input", message: "Email?", schema: z.object({ email: z.string(), admin: z.boolean().optional() }) })
        return { invited: email }
      },
    }),
    "jobs.count": defineCommand({
      description: "Count with progress",
      input: z.object({ to: z.number() }),
      async execute({ to }, ctx) {
        for (let i = 1; i <= to; i++) ctx.progress({ progress: i, total: to, message: `step ${i}` })
        return { counted: to }
      },
    }),
    "jobs.wait": defineCommand({
      description: "Wait until cancelled",
      input: z.object({}),
      execute: (_input, ctx) =>
        new Promise((_resolve, reject) => {
          ran.push("wait:started")
          ctx.signal.addEventListener("abort", () => {
            ran.push("wait:aborted")
            reject(new Error("aborted"))
          })
        }),
    }),
    "jobs.deploy": defineCommand({
      description: "Deploy as a task",
      input: z.object({ env: z.string(), ask: z.boolean().default(false) }),
      task: true,
      async execute({ env, ask }, ctx) {
        ctx.progress({ progress: 1, total: 2, message: `deploying ${env}` })
        if (ask && !(await ctx.ask({ kind: "confirm", message: `Really deploy ${env}?` }))) return { deployed: false }
        await new Promise((resolve) => setTimeout(resolve, 20))
        return { deployed: env }
      },
    }),
    "jobs.hang": defineCommand({
      description: "Task that runs until cancelled",
      input: z.object({}),
      task: true,
      execute: (_input, ctx) =>
        new Promise((_resolve, reject) => {
          ran.push("hang:started")
          ctx.signal.addEventListener("abort", () => {
            ran.push("hang:aborted")
            reject(new Error("aborted"))
          })
        }),
    }),
    "fail.quota": defineCommand({
      description: "Declared error",
      input: z.object({}),
      execute: () => {
        throw new CommandError("QUOTA_EXCEEDED", "Quota exceeded", { limit: 3 })
      },
    }),
    "fail.crash": defineCommand({
      description: "Unexpected error",
      input: z.object({}),
      execute: () => {
        throw new Error("boom")
      },
    }),
    "admin.secret": defineCommand({
      description: "Only on the web surface",
      input: z.object({}),
      readOnly: true,
      expose: { "*": false, web: true },
      execute: () => "secret",
    }),
    noop: defineCommand({ description: "Returns nothing", input: z.object({}), readOnly: true, execute: () => undefined }),
  }
}

/** Bearer writer = users:write · reader = scopes 없음 · 그 외 = 401. X-Surface 헤더 = principal.surface (auth 가 읽는 헤더) */
function auth({ authorization, headers }: { authorization: string | undefined; headers: Headers }): Principal {
  const surface = headers.get("x-surface") ?? undefined
  if (authorization === undefined) return surface ? { ...ANONYMOUS, surface } : ANONYMOUS
  const token = /^Bearer (.+)$/.exec(authorization)?.[1]
  if (token !== "writer" && token !== "reader") throw unauthenticated("invalid_token")
  return { id: token, kind: "token", scopes: token === "writer" ? ["users:write"] : [], ...(surface ? { surface } : {}) }
}

const TIMING = { pollIntervalMs: 10, heartbeatMs: 50, lostAfterMs: 2_000, storePollMs: 10, shutdownMs: 200 }

async function start(tools: ToolExposure): Promise<McpHttpServer> {
  const registry = createRegistry({ commands: Object.entries(commands()).map(([id, command]) => ({ id, command })) })
  return startMcpHttpServer({ registry, tools, auth, state: memoryState(), server: { port: 0 }, taskTiming: TIMING })
}

/** 요청 본문 · 헤더를 기록하는 fetch */
function recordingFetch() {
  const requests: { method: string; body: any; headers: Headers }[] = []
  const impl: typeof fetch = async (input, init) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined
    requests.push({ method: body?.method, body, headers: new Headers(init?.headers) })
    return fetch(input, init)
  }
  return { requests, fetch: impl }
}

const rejected = async (p: Promise<unknown>): Promise<CallError> => {
  try {
    await p
  } catch (error) {
    assert.ok(error instanceof CallError, `expected CallError, got ${String(error)}`)
    return error
  }
  throw new Error("expected rejection")
}

for (const tools of ["execute", "split", "command"] as const) {
  describe(`createClient: tools ${tools}`, () => {
    let server: McpHttpServer
    let anon: MextClient
    let writer: MextClient
    let reader: MextClient

    before(async () => {
      server = await start(tools)
      anon = createClient({ url: server.url })
      writer = createClient({ url: server.url, token: () => "writer", clientInfo: { name: "studio-web", version: "1.2.3" } })
      reader = createClient({ url: server.url, token: "reader" })
    })
    after(() => server.close())

    test("server: 노출 방식 · manifestHash · tasks 선언", async () => {
      const info = await anon.server()
      assert.equal(info.tools, tools)
      assert.match(info.manifestHash ?? "", /^[0-9a-f]{64}$/)
      assert.equal(info.name, "mext")
      assert.equal(info.tasks, true)
    })

    test("commands: 네임스페이스 · 명령어 요약 (ID 순, 숨긴 명령어 제외)", async () => {
      const list = await anon.commands()
      assert.deepEqual(
        list.namespaces.map((n) => n.id),
        ["fail", "jobs", "users"],
      )
      const ids = list.commands.map((c) => c.id)
      assert.deepEqual(ids, [...ids].sort())
      assert.ok(ids.includes("users.get") && ids.includes("noop") && ids.includes("jobs.deploy"))
      assert.ok(!ids.includes("admin.secret"), "expose 로 숨긴 명령어는 목록에 없다")
      const remove = list.commands.find((c) => c.id === "users.remove")!
      assert.deepEqual(
        { readOnly: remove.readOnly, destructive: remove.destructive, requiresConfirmation: remove.requiresConfirmation },
        { readOnly: false, destructive: true, requiresConfirmation: true },
      )
    })

    test("describe: 스키마 · 예시 · scopes · 별칭 (별칭으로도 조회)", async () => {
      const info = await anon.describe("users.rename")
      assert.equal(info.id, "users.rename")
      assert.deepEqual(info.scopes, ["users:write"])
      assert.deepEqual(info.aliases, ["users.mv"])
      assert.deepEqual((info.inputSchema as any).required, ["id", "name"])
      assert.ok(info.errors.includes("PERMISSION_DENIED"))
      assert.deepEqual((await anon.describe("users.get")).examples, [{ id: "usr_1" }])
      assert.equal((await anon.describe("users.mv")).id, "users.rename")
      assert.deepEqual((await anon.describe("jobs.deploy")).task, { ttlMs: 3_600_000 })
      const unknown = await rejected(anon.describe("users.gte"))
      assert.equal(unknown.code, "UNKNOWN_COMMAND")
      assert.ok((unknown.details.suggested as string[]).includes("users.get"))
    })

    test("call: 반환값 · clientInfo · 입력 생략 · undefined = null", async () => {
      assert.deepEqual(await writer.call("users.get", { id: "usr_9" }), {
        id: "usr_9",
        name: "Ada",
        principal: "writer",
        client: "studio-web",
        surface: "mcp",
      })
      assert.deepEqual(await anon.call("users.list"), [{ id: "usr_1", limit: 10 }])
      assert.equal(await anon.call("noop"), null)
      assert.equal(((await anon.call("users.get", { id: "a" })) as any).client, "mext-client")
    })

    test("call: 별칭 = 정식 ID 와 같은 결과", async () => {
      assert.deepEqual(await writer.call("users.mv", { id: "usr_1", name: "Grace" }), { id: "usr_1", name: "Grace" })
    })

    test("오류: 서버 구조화 오류 본문 그대로 (code · details)", async () => {
      const invalid = await rejected(anon.call("users.get", {}))
      assert.equal(invalid.code, "INVALID_ARGUMENT")
      assert.deepEqual(invalid.details.missing_fields, ["id"])
      assert.equal(invalid.command, "users.get")
      assert.equal(invalid.body.code, "INVALID_ARGUMENT")

      const unknown = await rejected(anon.call("users.gte", {}))
      assert.equal(unknown.code, "UNKNOWN_COMMAND")
      assert.ok((unknown.details.suggested as string[]).includes("users.get"))

      const denied = await rejected(reader.call("users.rename", { id: "usr_1", name: "x" }))
      assert.ok(isCallError(denied, "PERMISSION_DENIED"))
      assert.deepEqual(
        { reason: denied.details.reason, required: denied.details.required_scopes, held: denied.details.held_scopes },
        { reason: "scope", required: ["users:write"], held: [] },
      )
      const anonymous = await rejected(anon.call("users.rename", { id: "usr_1", name: "x" }))
      assert.equal(anonymous.details.reason, "anonymous")

      const quota = await rejected(writer.call("fail.quota"))
      assert.deepEqual({ code: quota.code, message: quota.message, details: quota.details }, { code: "QUOTA_EXCEEDED", message: "Quota exceeded", details: { limit: 3 } })

      const crash = await rejected(writer.call("fail.crash"))
      assert.deepEqual({ code: crash.code, message: crash.message }, { code: "EXECUTION_ERROR", message: "boom" })
    })

    test("오류: 잘못된 토큰 = UNAUTHENTICATED (status 401), 연결 실패 = REMOTE_ERROR", async () => {
      const bad = createClient({ url: server.url, token: () => "nope", tools })
      const unauth = await rejected(bad.call("users.get", { id: "a" }))
      assert.deepEqual({ code: unauth.code, status: unauth.status, reason: unauth.details.reason }, { code: "UNAUTHENTICATED", status: 401, reason: "invalid_token" })
      const down = createClient({ url: "http://127.0.0.1:9/mcp", tools })
      assert.equal((await rejected(down.call("users.get", { id: "a" }))).code, "REMOTE_ERROR")
    })

    test("safeCall: CallError 를 던지지 않는다", async () => {
      assert.deepEqual(await anon.safeCall("users.list", { limit: 2 }), { ok: true, value: [{ id: "usr_1", limit: 2 }] })
      const failed = await anon.safeCall("users.get", {})
      assert.ok(!failed.ok && failed.error.code === "INVALID_ARGUMENT")
    })

    test("token · headers 함수는 요청마다 호출 · 저장하지 않는다. expose = 서버가 정한 표면 기준", async () => {
      let token = "reader"
      let surface: string | undefined
      let tokenCalls = 0
      const { requests, fetch } = recordingFetch()
      const client = createClient({
        url: server.url,
        tools,
        fetch,
        token: () => (tokenCalls++, token),
        headers: () => (surface ? { "X-Surface": surface } : undefined),
      })
      assert.equal(((await client.call("users.get", { id: "a" })) as any).principal, "reader")
      token = "writer"
      assert.equal(((await client.call("users.get", { id: "a" })) as any).principal, "writer")
      assert.ok(tokenCalls >= 2)
      assert.equal(requests.at(-1)!.headers.get("authorization"), "Bearer writer")

      // 숨긴 표면 (mcp) = 없는 명령어. 헤더로 web 표면이 된 호출자에게만 보인다
      assert.equal((await rejected(client.call("admin.secret"))).code, "UNKNOWN_COMMAND")
      surface = "web"
      client.refresh()
      assert.equal(await client.call("admin.secret"), "secret")
      assert.ok((await client.commands()).commands.some((c) => c.id === "admin.secret"))
      assert.equal(((await client.call("users.get", { id: "a" })) as any).surface, "web")
    })

    test("진행률: onProgress 가 있으면 SSE 로 받는다", async () => {
      const updates: unknown[] = []
      const { requests, fetch } = recordingFetch()
      const client = createClient({ url: server.url, token: "writer", tools, fetch })
      assert.deepEqual(await client.call("jobs.count", { to: 3 }, { onProgress: (u) => updates.push(u) }), { counted: 3 })
      assert.deepEqual(updates, [
        { progress: 1, total: 3, message: "step 1" },
        { progress: 2, total: 3, message: "step 2" },
        { progress: 3, total: 3, message: "step 3" },
      ])
      assert.equal(requests.at(-1)!.body.params._meta.progressToken, "mext-client")
      // onProgress 없음 = progressToken 없음 (JSON 응답)
      await client.call("jobs.count", { to: 1 })
      assert.equal(requests.at(-1)!.body.params._meta.progressToken, undefined)
    })

    test("취소: signal abort = 서버 ctx.signal abort, signal.reason 으로 거부", async () => {
      ran.length = 0
      const controller = new AbortController()
      const pending = writer.call("jobs.wait", {}, { signal: controller.signal, onProgress: () => {} })
      await until(() => ran.includes("wait:started"))
      const reason = new Error("user cancelled")
      controller.abort(reason)
      await assert.rejects(pending, (error) => error === reason)
      await until(() => ran.includes("wait:aborted"))
    })

    test("입력 요청: requiresConfirmation = onInput · confirmed · 없으면 INPUT_UNAVAILABLE", async () => {
      ran.length = 0
      const none = await rejected(writer.call("users.remove", { id: "usr_1" }))
      assert.equal(none.code, "INPUT_UNAVAILABLE")
      assert.equal(Object.keys(none.details.requests as object).length, 1)
      assert.deepEqual(ran, [])

      const seen: InputRequestInfo[] = []
      const declined = await rejected(writer.call("users.remove", { id: "usr_1" }, { onInput: (r) => (seen.push(r), false) }))
      assert.equal(declined.code, "INPUT_DECLINED")
      assert.deepEqual({ kind: seen[0]!.kind, command: seen[0]!.command }, { kind: "confirm", command: "users.remove" })
      assert.match(seen[0]!.message, /users\.remove|Remove/i)
      assert.deepEqual(ran, [])

      assert.deepEqual(await writer.call("users.remove", { id: "usr_1" }, { onInput: () => true }), { removed: "usr_1" })
      assert.deepEqual(await writer.call("users.remove", { id: "usr_2" }, { confirmed: true }), { removed: "usr_2" })
      assert.deepEqual(ran, ["remove:usr_1", "remove:usr_2"])
    })

    test("입력 요청: ctx.ask input = form 응답 (schema 전달)", async () => {
      const seen: InputRequestInfo[] = []
      const result = await writer.call(
        "users.invite",
        {},
        { onInput: (r) => (seen.push(r), { action: "accept", content: { email: "ada@example.com" } }) },
      )
      assert.deepEqual(result, { invited: "ada@example.com" })
      assert.equal(seen[0]!.kind, "form")
      assert.equal(seen[0]!.message, "Email?")
      assert.deepEqual(Object.keys((seen[0]!.schema as any).properties), ["email", "admin"])
      // confirmed 는 confirm 요청만 승인한다 (form 은 onInput 필요)
      assert.equal((await rejected(writer.call("users.invite", {}, { confirmed: true }))).code, "INPUT_UNAVAILABLE")
    })

    test("확인 표시: confirmed = _meta[dev.mext/approval], 기본은 싣지 않는다 (모르는 서버는 무시)", async () => {
      const { requests, fetch } = recordingFetch()
      const client = createClient({ url: server.url, token: "writer", tools, fetch })
      await client.call("users.rename", { id: "usr_1", name: "a" })
      const plain = requests.filter((r) => r.method === "tools/call").at(-1)!
      assert.equal(plain.body.params._meta[APPROVAL_META_KEY], undefined)
      assert.deepEqual(await client.call("users.rename", { id: "usr_1", name: "b" }, { confirmed: true }), { id: "usr_1", name: "b" })
      const confirmed = requests.filter((r) => r.method === "tools/call").at(-1)!
      assert.deepEqual(confirmed.body.params._meta[APPROVAL_META_KEY], { confirmed: true })
      // 입력 (arguments) 에는 싣지 않는다
      assert.ok(!JSON.stringify(confirmed.body.params.arguments).includes("confirmed"))
    })

    test("클라이언트 capability 옵션 (extensions): 없음 = 요청 _meta 그대로, 있음 = clientCapabilities.extensions 에 더한다 (MCP Apps)", async () => {
      const plain = recordingFetch()
      await createClient({ url: server.url, token: "writer", tools, fetch: plain.fetch }).call("users.get", { id: "a" })
      const meta = plain.requests.find((r) => r.method === "tools/call")!.body.params._meta
      assert.equal(
        JSON.stringify(meta),
        JSON.stringify({
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "mext-client", version: VERSION },
          "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {}, url: {} }, extensions: { "io.modelcontextprotocol/tasks": {} } },
        }),
      )
      const ui = { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } }
      const declared = recordingFetch()
      const client = createClient({ url: server.url, token: "writer", tools, fetch: declared.fetch, extensions: ui })
      assert.deepEqual(await client.call("users.get", { id: "a" }), await createClient({ url: server.url, token: "writer", tools }).call("users.get", { id: "a" }))
      for (const request of declared.requests) {
        assert.deepEqual(request.body.params._meta["io.modelcontextprotocol/clientCapabilities"].extensions, { "io.modelcontextprotocol/tasks": {}, ...ui }, request.method)
      }
    })

    test("task: CreateTaskResult = 종료까지 폴링, onTask · onProgress, 반환 = 동기 실행과 같은 값", async () => {
      const tasks: TaskStatus[] = []
      const progress: unknown[] = []
      const result = await writer.call("jobs.deploy", { env: "prod" }, { onTask: (t) => tasks.push(t), onProgress: (u) => progress.push(u) })
      assert.deepEqual(result, { deployed: "prod" })
      assert.equal(tasks[0]!.status, "working")
      assert.equal(tasks.at(-1)!.status, "completed")
      assert.ok(tasks.every((t) => t.taskId === tasks[0]!.taskId))
      assert.deepEqual(progress.at(-1), { message: "deploying prod" })
    })

    test("task: input_required = onInput → tasks/update, client.task(taskId) 로 이어서 대기", async () => {
      assert.deepEqual(await writer.call("jobs.deploy", { env: "stg", ask: true }, { onInput: () => true }), { deployed: "stg" })
      assert.deepEqual(await writer.call("jobs.deploy", { env: "stg", ask: true }, { confirmed: true }), { deployed: "stg" })

      let taskId = ""
      const first = writer.call("jobs.deploy", { env: "dev" }, { onTask: (t) => (taskId = t.taskId) })
      await until(() => taskId !== "")
      const handle = writer.task(taskId)
      assert.equal((await handle.get()).taskId, taskId)
      assert.deepEqual(await handle.wait(), { deployed: "dev" })
      assert.deepEqual(await first, { deployed: "dev" })
      // 다른 주체 = 없는 task
      assert.equal((await rejected(reader.task(taskId).get())).code, "REMOTE_ERROR")
    })

    test("task: signal abort = tasks/cancel 후 signal.reason", async () => {
      ran.length = 0
      const controller = new AbortController()
      // taskId 를 받은 뒤 취소 (그 전의 abort = 요청 취소뿐이라 tasks/cancel 을 보낼 수 없다)
      let created = false
      const pending = writer.call("jobs.hang", {}, { signal: controller.signal, onTask: () => (created = true) })
      await until(() => created && ran.includes("hang:started"))
      controller.abort(new Error("stop"))
      await assert.rejects(pending, /stop/)
      await until(() => ran.includes("hang:aborted"))
    })

    test("캐시: 목록 · 스키마는 다시 조회하지 않는다, refresh 로 비운다", async () => {
      const { requests, fetch } = recordingFetch()
      const client = createClient({ url: server.url, fetch })
      await client.commands()
      await client.describe("users.get")
      const count = requests.length
      await client.commands()
      await client.describe("users.get")
      assert.equal(requests.length, count)
      client.refresh()
      await client.describe("users.get")
      assert.ok(requests.length > count)
    })

    test("tools 옵션 = server/discover 생략. execute · command 는 호출 1회에 요청 1회", async () => {
      const { requests, fetch } = recordingFetch()
      const client = createClient({ url: server.url, tools, fetch })
      await client.call("users.get", { id: "a" })
      assert.ok(!requests.some((r) => r.method === "server/discover"))
      if (tools !== "split") assert.equal(requests.length, 1)
      const before = requests.length
      await client.call("users.get", { id: "b" })
      assert.equal(requests.length, before + 1)
    })
  })
}

describe("createClient: 브라우저 번들", () => {
  test("브라우저 대상 번들에 node: · zod · MCP SDK 가 없다", async () => {
    const rolldown = (await import("rolldown")) as unknown as {
      build(options: Record<string, unknown>): Promise<{ output: { type: string; code?: string }[] }>
    }
    const externals: string[] = []
    const { output } = await rolldown.build({
      input: join(root, "packages/mext/src/client/index.ts"),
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
    assert.deepEqual(externals, [], "bare · node: import 가 없어야 한다")
    const code = output.map((o) => o.code ?? "").join("\n")
    assert.ok(code.includes("createClient"))
    // process.env.NODE_ENV = 개발 판정 (번들러가 치환, try 안 · specs/http.md §11). 그 외 process 사용 없음
    assert.doesNotMatch(code, /from\s*["']node:|require\(["']node:|process\.(env(?!\.NODE_ENV)|versions|stderr)/)
    // 미압축 · 주석 포함. HTTP 모드 + 검사기 (specs/http.md §11) 포함 약 69K
    assert.ok(code.length < 90_000, `bundle size ${code.length}`)
  })
})

async function until(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
