import { after, before, beforeEach, describe, test } from "node:test"
import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer, type IncomingHttpHeaders } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { z } from "zod"
import {
  buildProject,
  CommandError,
  createMcpFetchHandler,
  createRegistry,
  defineCommand,
  describeCommand,
  invoke,
  loadConfig,
  localPrincipal,
  memoryState,
  registryManifestHash,
  runCli,
  serveMcpStdio,
  TASKS_EXTENSION,
  webhookSink,
  type AuditEvent,
  type BuildManifest,
  type EventsConfig,
  type MextEvent,
  type Principal,
  type Registry,
} from "@obov/mext"
import { createFetchHandler } from "@obov/mext/start"
import { state } from "./fixtures/events/state.ts"
import { CLIENT_CAPABILITIES_KEY, CLIENT_INFO_KEY, errorOf, exec, readRpc, result, rpc, StdioClient, VERSION, withHttp } from "./support/boundary.ts"

// 이벤트 (spec §11.2): defineCommand events 선언 · ctx.emit 검사 · 성공한 호출만 config.events.sink 로 (emit 순서, 응답 전) ·
// 실패 · 취소 · 입력 대기 라운드 = 버림 · task = 성공 종료 시점 · sink 예외 = 응답 불변 · webhookSink = Standard Webhooks 서명

const root = join(import.meta.dirname, "..")
const FIXTURE = join(import.meta.dirname, "fixtures/events")

const gate: { release?: () => void; started: number } = { started: 0 }
const late: { emit?: () => void } = {}

const commands = {
  "posts.publish": defineCommand({
    description: "Publish a post",
    input: z.object({ id: z.string() }),
    events: {
      "post.published": z.object({ id: z.string().trim(), tags: z.array(z.string()).default([]) }),
      "post.indexed": z.object({ id: z.string() }),
    },
    execute({ id }, ctx) {
      ctx.emit("post.published", { id: ` ${id} ` })
      ctx.emit("post.indexed", { id })
      return { id, published: true }
    },
  }),
  "posts.fail": defineCommand({
    description: "Emit, then fail",
    input: z.object({}),
    events: { "post.failed": z.object({}) },
    execute(_input, ctx) {
      ctx.emit("post.failed", {})
      throw new CommandError("PUBLISH_REJECTED", "rejected")
    },
  }),
  "posts.undeclared": defineCommand({
    description: "Emit an undeclared event",
    input: z.object({}),
    events: { "post.ok": z.object({}) },
    execute(_input, ctx) {
      ;(ctx.emit as (name: string, payload: unknown) => void)("post.other", {})
      return {}
    },
  }),
  "posts.mismatch": defineCommand({
    description: "Emit a payload that does not match",
    input: z.object({}),
    events: { "post.ok": z.object({ id: z.string() }) },
    execute(_input, ctx) {
      ctx.emit("post.ok", { id: 1 as unknown as string })
      return {}
    },
  }),
  "posts.none": defineCommand({
    description: "No events declared",
    input: z.object({}),
    execute(_input, ctx) {
      ;(ctx.emit as (name: string, payload: unknown) => void)("post.any", {})
      return {}
    },
  }),
  "posts.bad-output": defineCommand({
    description: "Output validation fails",
    input: z.object({}),
    output: z.object({ ok: z.literal(true) }),
    events: { "post.ok": z.object({}) },
    execute(_input, ctx) {
      ctx.emit("post.ok", {})
      return { ok: false } as never
    },
  }),
  "posts.cancelled": defineCommand({
    description: "Returns after cancel",
    input: z.object({}),
    events: { "post.ok": z.object({}) },
    async execute(_input, ctx) {
      ctx.emit("post.ok", {})
      await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true }))
      return {}
    },
  }),
  "posts.late": defineCommand({
    description: "Emits after returning",
    input: z.object({}),
    events: { "post.ok": z.object({}) },
    execute(_input, ctx) {
      late.emit = () => ctx.emit("post.ok", {})
      return {}
    },
  }),
  "posts.view": defineCommand({
    description: "Read-only command with an event",
    input: z.object({ id: z.string() }),
    readOnly: true,
    events: { "post.viewed": z.object({ id: z.string() }) },
    execute({ id }, ctx) {
      ctx.emit("post.viewed", { id })
      return { id }
    },
  }),
  "jobs.long": defineCommand({
    description: "Long job",
    input: z.object({ env: z.string() }),
    task: true,
    events: { "job.done": z.object({ env: z.string() }) },
    async execute({ env }, ctx) {
      gate.started++
      ctx.emit("job.done", { env })
      await new Promise<void>((resolve, reject) => {
        gate.release = resolve
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true })
      })
      return { env }
    },
  }),
}

const registry: Registry = createRegistry({ commands: Object.entries(commands).map(([id, command]) => ({ id, command })) })
const tester = localPrincipal("tester")

function collector(config: Partial<EventsConfig> = {}): { events: EventsConfig; received: MextEvent[]; errors: unknown[] } {
  const received: MextEvent[] = []
  const errors: unknown[] = []
  return { received, errors, events: { sink: (event) => void received.push(event), onerror: (error) => void errors.push(error), ...config } }
}

/** id · at 형식 검사 후 제거 */
function stable(event: MextEvent | undefined): Omit<MextEvent, "id" | "at"> {
  assert.ok(event, "expected an event")
  const { id, at, ...rest } = event
  assert.match(id, /^evt_[0-9a-f-]{36}$/)
  assert.match(at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  return rest
}

const LOCAL = { surface: "cli", transport: "local", principal: { id: "local:tester", kind: "local" } } as const

describe("events 선언 (defineCommand · manifest)", () => {
  test("형식 오류 = TypeError. 빈 객체 = 선언 없음", () => {
    const define = (events: unknown) => defineCommand({ description: "x", input: z.object({}), events: events as never, execute: () => null })
    assert.throws(() => define("yes"), /events must be an object/)
    assert.equal(define([]).events, undefined)
    assert.throws(() => define({ "Post.Published": z.object({}) }), /invalid event name "Post\.Published"/)
    assert.throws(() => define({ "post..x": z.object({}) }), /invalid event name/)
    assert.throws(() => define({ [`a${"b".repeat(128)}`]: z.object({}) }), /at most 128 characters/)
    assert.throws(() => define({ "post.published": { type: "object" } }), /events\["post\.published"\] must be a zod schema/)
    assert.equal(define({}).events, undefined)
    assert.deepEqual(Object.keys(define({ "post.published": z.object({}), "job_done-1": z.string() }).events!), ["post.published", "job_done-1"])
  })

  test("manifest commands[].events = JSON Schema (io output). manifestHash 입력 아님. 표현할 수 없는 스키마 = SCHEMA_UNREPRESENTABLE", () => {
    const described = describeCommand(registry.commands.get("posts.publish")!)
    assert.deepEqual(Object.keys(described.events!), ["post.published", "post.indexed"])
    const published = described.events!["post.published"] as { required?: string[]; properties: Record<string, unknown> }
    // io output: default 가 있는 키도 필수 (파싱 결과에는 항상 있다)
    assert.deepEqual(published.required, ["id", "tags"])
    assert.equal(describeCommand(registry.commands.get("posts.none")!).events, undefined)

    const plain = defineCommand({ description: "x", input: z.object({}), execute: () => null })
    const withEvents = defineCommand({ description: "x", input: z.object({}), events: { "a.b": z.object({ n: z.number() }) }, execute: () => null })
    assert.equal(
      registryManifestHash(createRegistry({ commands: [{ id: "a.x", command: plain }] })),
      registryManifestHash(createRegistry({ commands: [{ id: "a.x", command: withEvents }] })),
    )
    const unrepresentable = defineCommand({ description: "x", input: z.object({}), events: { "a.b": z.object({ at: z.date() }) }, execute: () => null })
    assert.throws(() => createRegistry({ commands: [{ id: "a.x", command: unrepresentable }] }), (e: Error & { issues?: { code: string }[] }) => {
      return e.issues?.[0]?.code === "SCHEMA_UNREPRESENTABLE"
    })
  })
})

describe("ctx.emit · 전달 (invoke)", () => {
  test("성공 = emit 순서대로 sink 1건씩, 응답 전에 전달. 필드 = 호출자 필드 + 파싱한 payload", async () => {
    const { events, received } = collector()
    const result = await invoke(registry, "posts.publish", { id: "p1" }, { principal: tester, events })
    assert.deepEqual(result.value, { id: "p1", published: true })
    assert.deepEqual(received.map(stable), [
      { name: "post.published", payload: { id: "p1", tags: [] }, command: "posts.publish", ...LOCAL },
      { name: "post.indexed", payload: { id: "p1" }, command: "posts.publish", ...LOCAL },
    ])
    assert.notEqual(received[0]!.id, received[1]!.id)
  })

  test("sink 를 기다린 뒤 응답한다", async () => {
    const order: string[] = []
    const events: EventsConfig = {
      sink: async (event) => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        order.push(event.name)
      },
    }
    await invoke(registry, "posts.publish", { id: "p1" }, { principal: tester, events })
    order.push("response")
    assert.deepEqual(order, ["post.published", "post.indexed", "response"])
  })

  test("미선언 이름 · 스키마 불일치 · 선언 없는 명령어 = TypeError (실행 오류), 이벤트 없음", async () => {
    const { events, received } = collector()
    await assert.rejects(invoke(registry, "posts.undeclared", {}, { principal: tester, events }), (e: Error) => {
      return e instanceof TypeError && /event "post\.other" is not declared in posts\.undeclared events/.test(e.message)
    })
    await assert.rejects(invoke(registry, "posts.mismatch", {}, { principal: tester, events }), (e: Error) => {
      return e instanceof TypeError && /payload for "post\.ok" does not match its schema: id: /.test(e.message)
    })
    await assert.rejects(invoke(registry, "posts.none", {}, { principal: tester, events }), /event "post\.any" is not declared/)
    // config.events 없음 = 검사는 같다
    await assert.rejects(invoke(registry, "posts.mismatch", {}, { principal: tester }), TypeError)
    assert.equal(received.length, 0)
  })

  test("핸들러 예외 · output 검증 실패 · 취소 (반환했어도) = 버림. 끝난 호출의 emit = 버림", async () => {
    const { events, received } = collector()
    await assert.rejects(invoke(registry, "posts.fail", {}, { principal: tester, events }), /rejected/)
    await assert.rejects(invoke(registry, "posts.bad-output", {}, { principal: tester, events }))
    const controller = new AbortController()
    const cancelled = invoke(registry, "posts.cancelled", {}, { principal: tester, events, signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 5))
    controller.abort()
    await cancelled
    await invoke(registry, "posts.late", {}, { principal: tester, events })
    late.emit!()
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(received.length, 0)
  })

  test("sink 예외 = 응답 불변 · onerror · 다음 이벤트 계속. onerror 없음 = stderr 1줄", async () => {
    const errors: unknown[] = []
    const names: string[] = []
    const failing: EventsConfig = {
      sink: (event) => {
        names.push(event.name)
        if (event.name === "post.published") throw new Error("sink down")
      },
      onerror: (error) => void errors.push(error),
    }
    const result = await invoke(registry, "posts.publish", { id: "p1" }, { principal: tester, events: failing })
    assert.deepEqual(result.value, { id: "p1", published: true })
    assert.deepEqual(names, ["post.published", "post.indexed"])
    assert.deepEqual(errors.map((e) => (e as Error).message), ["sink down"])

    const written: string[] = []
    const write = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string) => (written.push(String(chunk)), true)) as typeof process.stderr.write
    try {
      await invoke(registry, "posts.view", { id: "p1" }, { principal: tester, events: { sink: () => Promise.reject(new Error("offline")) } })
    } finally {
      process.stderr.write = write
    }
    assert.equal(written.length, 1)
    assert.match(written[0]!, /^mext: events threw: Error: offline/)
  })
})

describe("이벤트 (MCP HTTP · stdio · HTTP API)", () => {
  const TOKENS: Record<string, Principal> = {
    bot: { id: "user_1", kind: "token", scopes: ["*"], actor: { kind: "agent", id: "happy-bot" } },
  }
  const auth = ({ authorization }: { authorization: string | undefined }): Principal =>
    TOKENS[(authorization ?? "").replace(/^Bearer\s+/i, "")] ?? { id: "anon", kind: "anonymous", scopes: [] }
  const bot = { token: "bot", meta: { [CLIENT_INFO_KEY]: { name: "happy", version: "5.2.0" } } }

  test("HTTP: 표면 mcp · actor · client · traceId. 실행 오류 = EXECUTION_ERROR, 이벤트 없음", async () => {
    const { events, received } = collector()
    await withHttp({ registry, auth, events }, async (server) => {
      const traceId = "0af7651916cd43dd8448eb211c80319c"
      await exec(server.url, "posts.view", { id: "p1" }, { ...bot, meta: { ...bot.meta, traceparent: `00-${traceId}-b7ad6b7169203331-01` } })
      assert.deepEqual(received.map(stable), [
        {
          name: "post.viewed",
          payload: { id: "p1" },
          command: "posts.view",
          surface: "mcp",
          transport: "http",
          actor: { kind: "agent", id: "happy-bot" },
          client: { name: "happy", version: "5.2.0" },
          principal: { id: "user_1", kind: "token" },
          traceId,
        },
      ])
      assert.equal(errorOf(await exec(server.url, "posts.mismatch", {}, bot)).code, "EXECUTION_ERROR")
      assert.equal(errorOf(await exec(server.url, "posts.fail", {}, bot)).code, "PUBLISH_REJECTED")
      assert.equal(received.length, 1)
    })
  })

  test("task: 성공 종료 시점에 taskId 와 함께 (completed 전). tasks/cancel = 버림", async () => {
    const { events, received } = collector()
    const timing = { heartbeatMs: 30, lostAfterMs: 2_000, storePollMs: 20, shutdownMs: 500 }
    await withHttp({ registry, auth, events, state: memoryState(), taskTiming: timing }, async (server) => {
      const tasks = { token: "bot", meta: { [CLIENT_CAPABILITIES_KEY]: { extensions: { [TASKS_EXTENSION]: {} } } } }
      const poll = async (taskId: string, status: string) => {
        for (let i = 0; i < 300; i++) {
          const task = await result<any>(await rpc(server.url, "tasks/get", { taskId }, tasks))
          if (task.status === status) return task
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        throw new Error(`task did not reach ${status}`)
      }
      const started = gate.started
      const created = await exec(server.url, "jobs.long", { env: "prod" }, tasks)
      assert.equal(created.resultType, "task")
      while (gate.started === started) await new Promise((resolve) => setTimeout(resolve, 1))
      assert.equal(received.length, 0)
      gate.release!()
      await poll(String(created.taskId), "completed")
      assert.deepEqual(
        received.map((e) => [e.name, e.payload, e.taskId]),
        [["job.done", { env: "prod" }, String(created.taskId)]],
      )

      const again = gate.started
      const second = await exec(server.url, "jobs.long", { env: "stg" }, tasks)
      while (gate.started === again) await new Promise((resolve) => setTimeout(resolve, 1))
      await result(await rpc(server.url, "tasks/cancel", { taskId: second.taskId }, tasks))
      await poll(String(second.taskId), "cancelled")
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(received.length, 1)
    })
  })

  test("stdio: 표면 stdio · transport stdio", async () => {
    const { events, received } = collector()
    const client = new StdioClient()
    const server = serveMcpStdio({ registry, principal: tester, events, stdin: client.stdin, stdout: client.stdout })
    try {
      await client.request("tools/call", { name: "execute", arguments: { command: "posts.publish", args: { id: "p1" } } })
      assert.deepEqual(
        received.map((e) => [e.name, e.surface, e.transport]),
        [
          ["post.published", "stdio", "stdio"],
          ["post.indexed", "stdio", "stdio"],
        ],
      )
    } finally {
      await server.close()
    }
  })

  test("HTTP API: 표면 http · apiVersion", async () => {
    const { events, received } = collector()
    const handler = createMcpFetchHandler({ registry, auth, events, api: { versions: { v1: { status: "current" } } } })
    const response = await handler.fetch(
      new Request("http://127.0.0.1:3100/v1/actions/posts.publish", {
        method: "POST",
        headers: { "content-type": "application/json", "mext-request": "1", authorization: "Bearer bot" },
        body: JSON.stringify({ id: "p1" }),
      }),
    )
    assert.equal(response.status, 200, await response.clone().text())
    assert.deepEqual(
      received.map((e) => [e.name, e.surface, e.transport, e.apiVersion]),
      [
        ["post.published", "http", "http", "v1"],
        ["post.indexed", "http", "http", "v1"],
      ],
    )
  })
})

describe("이벤트 (mext.config.ts · mext run · 빌드)", () => {
  async function mext(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = ""
    let stderr = ""
    const code = await runCli(argv, {
      cwd: FIXTURE,
      isTTY: false,
      env: {},
      stdin: Readable.from([]),
      stdout: { write: (s: string) => (stdout += s) },
      stderr: { write: (s: string) => (stderr += s) },
    })
    return { code, stdout, stderr }
  }
  beforeEach(() => {
    state.events.length = 0
  })

  test("mext run: config.events.sink 로 전달 (표면 cli). 실패 = 없음", async () => {
    const ok = await mext(["run", "posts", "publish", "--id", "p1", "--json"])
    assert.equal(ok.code, 0, ok.stderr)
    assert.equal((await mext(["run", "posts", "publish", "--id", "p2", "--fail", "--json"])).code !== 0, true)
    assert.deepEqual(
      state.events.map((e) => [e.name, e.payload, e.command, e.surface, e.transport]),
      [["post.published", { id: "p1" }, "posts.publish", "cli", "local"]],
    )
  })

  test("config.events 형식 오류 = 설정 오류", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mext-events-config-"))
    try {
      const cases: [string, RegExp][] = [
        ["true", /events must be an object/],
        ["{}", /events needs sink or mcp/],
        ["{ sink: 1 }", /events\.sink must be a function/],
        ["{ sink: () => {}, retry: 3 }", /unknown events key: retry/],
        ["{ sink: () => {}, onerror: 1 }", /events\.onerror must be a function/],
      ]
      for (const [i, [value, message]] of cases.entries()) {
        const sub = join(dir, String(i))
        mkdirSync(sub)
        writeFileSync(join(sub, "mext.config.ts"), `export default { events: ${value} }\n`)
        await assert.rejects(loadConfig(sub), (e: Error) => message.test(e.message), value)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  describe("mext build → 빌드 서버", () => {
    let tmp: string
    let project: string
    before(async () => {
      tmp = mkdtempSync(join(tmpdir(), "mext-events-"))
      project = join(tmp, "project")
      cpSync(FIXTURE, project, { recursive: true })
      symlinkSync(join(root, "node_modules"), join(project, "node_modules"), "dir")
      await buildProject({ cwd: project })
    })
    after(() => rmSync(tmp, { recursive: true, force: true }))

    test(".mext/manifest.json commands[].events · 빌드 서버 (lazy Registry) 가 config.events.sink 로 전달", async () => {
      const written = JSON.parse(readFileSync(join(project, ".mext/manifest.json"), "utf8")) as BuildManifest
      assert.deepEqual(
        written.commands.map((c) => [c.id, Object.keys(c.events ?? {})]),
        [
          ["posts.publish", ["post.published"]],
          ["posts.view", ["post.viewed"]],
        ],
      )
      const handler = createFetchHandler(join(project, ".mext"))
      const response = await handler.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": VERSION,
            "Mcp-Method": "tools/call",
            "Mcp-Name": "execute",
            "Mcp-Param-Command": "posts.view",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "execute",
              arguments: { command: "posts.view", args: { id: "p9" } },
              _meta: { "io.modelcontextprotocol/protocolVersion": VERSION, [CLIENT_CAPABILITIES_KEY]: {} },
            },
          }),
        }),
      )
      const body = await readRpc(response)
      assert.deepEqual(body.result.structuredContent, { id: "p9" })
      assert.deepEqual(
        state.events.map((e) => [e.name, e.payload, e.surface, e.principal.kind]),
        [["post.viewed", { id: "p9", count: 1 }, "mcp", "anonymous"]],
      )
    })
  })
})

describe("webhookSink (Standard Webhooks)", () => {
  const SECRET_BYTES = Buffer.alloc(32, 7)
  const SECRET = `whsec_${SECRET_BYTES.toString("base64")}`

  interface Received {
    headers: IncomingHttpHeaders
    body: string
  }

  async function receiver(status: (n: number) => number, run: (url: string, got: Received[]) => Promise<void>): Promise<void> {
    const got: Received[] = []
    const server = createServer((req, res) => {
      let body = ""
      req.setEncoding("utf8")
      req.on("data", (chunk: string) => (body += chunk))
      req.on("end", () => {
        got.push({ headers: req.headers, body })
        const code = status(got.length)
        res.writeHead(code, code === 302 ? { location: "http://127.0.0.1:1/elsewhere" } : {})
        res.end("ok")
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks`, got)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  test("secret · url · timeoutMs 형식 오류 = TypeError (생성 시)", () => {
    const url = "https://hooks.example.com/mext"
    assert.throws(() => webhookSink({ url, secret: "plain-secret-value-that-is-long" }), /secret must be "whsec_"/)
    assert.throws(() => webhookSink({ url, secret: `whsec_${Buffer.alloc(16).toString("base64")}` }), /24 to 64 bytes/)
    assert.throws(() => webhookSink({ url, secret: `whsec_${Buffer.alloc(65).toString("base64")}` }), /24 to 64 bytes/)
    assert.throws(() => webhookSink({ url: "http://hooks.example.com/mext", secret: SECRET }), /url must be an https URL/)
    assert.throws(() => webhookSink({ url: "ftp://localhost/x", secret: SECRET }), /url must be an https URL/)
    assert.throws(() => webhookSink({ url: "not a url", secret: SECRET }), /url must be an https URL/)
    assert.throws(() => webhookSink({ url, secret: SECRET, timeoutMs: 0 }), /timeoutMs must be a positive integer/)
    assert.equal(typeof webhookSink({ url, secret: SECRET }), "function")
    assert.equal(typeof webhookSink({ url: "http://localhost:8080/x", secret: SECRET }), "function")
    assert.equal(typeof webhookSink({ url: "http://[::1]:8080/x", secret: SECRET }), "function")
  })

  test("이벤트 1건 = JSON POST 1회: webhook-id · webhook-timestamp · webhook-signature v1 (HMAC-SHA256 `${id}.${timestamp}.${body}`)", async () => {
    await receiver(
      () => 204,
      async (url, got) => {
        const errors: unknown[] = []
        const events: EventsConfig = { sink: webhookSink({ url, secret: SECRET, headers: { "x-source": "mext-test", "Content-Type": "text/plain", "Webhook-Id": "forged" } }), onerror: (e) => void errors.push(e) }
        await invoke(registry, "posts.publish", { id: "p1" }, { principal: tester, events })
        assert.deepEqual(errors, [])
        assert.equal(got.length, 2)
        for (const [i, name] of ["post.published", "post.indexed"].entries()) {
          const { headers, body } = got[i]!
          const event = JSON.parse(body) as MextEvent
          assert.equal(event.name, name)
          assert.equal(headers["content-type"], "application/json")
          assert.equal(headers["x-source"], "mext-test")
          assert.equal(headers["webhook-id"], event.id)
          const timestamp = String(headers["webhook-timestamp"])
          assert.match(timestamp, /^\d+$/)
          assert.ok(Math.abs(Number(timestamp) - Date.now() / 1000) < 60)
          const expected = createHmac("sha256", SECRET_BYTES).update(`${event.id}.${timestamp}.${body}`).digest("base64")
          assert.equal(headers["webhook-signature"], `v1,${expected}`)
        }
      },
    )
  })

  test("2xx 아님 · 리디렉션 = 예외 → onerror (응답 불변, 재시도 없음)", async () => {
    await receiver(
      (n) => (n === 1 ? 500 : 302),
      async (url, got) => {
        const errors: unknown[] = []
        const events: EventsConfig = { sink: webhookSink({ url, secret: SECRET }), onerror: (e) => void errors.push(e) }
        const result = await invoke(registry, "posts.publish", { id: "p1" }, { principal: tester, events })
        assert.deepEqual(result.value, { id: "p1", published: true })
        assert.equal(got.length, 2)
        assert.deepEqual(
          errors.map((e) => (e as Error).message.replace(/evt_[0-9a-f-]+/, "evt_*")),
          [`webhookSink: ${url} responded 500 for event evt_* (post.published)`, `webhookSink: ${url} responded 302 for event evt_* (post.indexed)`],
        )
      },
    )
  })
})

// AuditEvent 와 같은 호출자 필드를 쓴다 (타입 수준 확인)
const _callerFields: Pick<MextEvent, "surface" | "transport" | "principal"> = {} as Pick<AuditEvent, "surface" | "transport" | "principal">
void _callerFields

// ctx.emit 타입 = events 선언 (이름 · 페이로드 input 타입)
defineCommand({
  description: "type check",
  input: z.object({}),
  events: { "a.b": z.object({ n: z.number() }) },
  execute(_input, ctx) {
    ctx.emit("a.b", { n: 1 })
    // @ts-expect-error 선언하지 않은 이름
    ctx.emit("a.c", { n: 1 })
    // @ts-expect-error 페이로드 타입 불일치
    ctx.emit("a.b", { n: "1" })
    return null
  },
})
defineCommand({
  description: "no events",
  input: z.object({}),
  execute(_input, ctx) {
    // @ts-expect-error 선언 없음 = 부를 수 있는 이름이 없다
    ctx.emit("a.b", {})
    return null
  },
})
