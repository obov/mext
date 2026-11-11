import { before, beforeEach, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { z } from "zod"
import {
  CommandError,
  createLazyRegistry,
  createRegistry,
  defineCommand,
  invoke,
  loadConfig,
  loadRegistry,
  localPrincipal,
  memoryState,
  runCli,
  serveMcpStdio,
  startAudit,
  TASKS_EXTENSION,
  type AuditConfig,
  type AuditEvent,
  type OtelApi,
  type Principal,
  type Registry,
} from "@obov/mext"
import { state } from "./fixtures/boundary/state.ts"
import { call, CLIENT_CAPABILITIES_KEY, CLIENT_INFO_KEY, errorOf, exec, result, rpc, StdioClient, withHttp } from "./support/boundary.ts"

// 감사 (spec §11.1): invoke 경계에서 호출 1건 = AuditEvent 1건. 변경 명령어만 (기본), 거부 = denied,
// UNKNOWN_COMMAND · 입력 검증 실패 · MRTR 대기 라운드 = 이벤트 없음, task = 실제 종료 시점, sink 예외 = 응답 불변

const fixture = join(import.meta.dirname, "fixtures/boundary")

/** 실행 중인 jobs.long · posts.slow 를 끝낸다 */
const gate: { release?: () => void; started: number } = { started: 0 }

const extra = {
  fail: defineCommand({
    description: "Reject with a declared error",
    input: z.object({ id: z.string() }),
    audit: { target: (input, value) => ({ type: "post", id: input.id, result: value === undefined ? "none" : "some" }) },
    execute: () => {
      throw new CommandError("PUBLISH_REJECTED", "2 checks failed", { checks: 2 })
    },
  }),
  crash: defineCommand({
    description: "Throw an unexpected error",
    input: z.object({}),
    execute: () => {
      throw new Error("boom")
    },
  }),
  secret: defineCommand({
    description: "Rotate a key",
    input: z.object({ key: z.string() }),
    audit: { input: false, summary: "Rotated a key" },
    execute: () => ({ rotated: true }),
  }),
  broken: defineCommand({
    description: "Audit functions throw",
    input: z.object({ id: z.string() }),
    audit: {
      target: () => {
        throw new Error("target failed")
      },
      summary: () => {
        throw new Error("summary failed")
      },
      input: () => {
        throw new Error("input failed")
      },
    },
    execute: ({ id }) => ({ id }),
  }),
  slow: defineCommand({
    description: "Wait until released or cancelled",
    input: z.object({}),
    async execute(_input, ctx) {
      gate.started++
      await new Promise<void>((resolve, reject) => {
        gate.release = resolve
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true })
      })
      return { done: true }
    },
  }),
  long: defineCommand({
    description: "Long job",
    input: z.object({ env: z.string() }),
    task: true,
    audit: { target: (input) => ({ type: "env", id: input.env }) },
    async execute({ env }, ctx) {
      gate.started++
      await new Promise<void>((resolve, reject) => {
        gate.release = resolve
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true })
      })
      return { env, deployed: true }
    },
  }),
}

let registry: Registry
before(async () => {
  const base = await loadRegistry(join(fixture, "commands"))
  registry = createRegistry({
    commands: [
      ...[...base.commands.values()].map((e) => ({ id: e.id, command: e.command })),
      { id: "posts.fail", command: extra.fail },
      { id: "posts.crash", command: extra.crash },
      { id: "posts.secret", command: extra.secret },
      { id: "posts.broken", command: extra.broken },
      { id: "posts.slow", command: extra.slow },
      { id: "jobs.long", command: extra.long },
    ],
  })
})

/** 이벤트 수집 sink + 가변 필드 (at · durationMs) 검사 후 제거 */
function collector(config: Partial<AuditConfig> = {}): { audit: AuditConfig; events: AuditEvent[]; errors: unknown[] } {
  const events: AuditEvent[] = []
  const errors: unknown[] = []
  return { events, errors, audit: { sink: (event) => void events.push(event), onerror: (error) => void errors.push(error), ...config } }
}

function stable(event: AuditEvent | undefined): Omit<AuditEvent, "at" | "durationMs"> {
  assert.ok(event, "expected an audit event")
  const { at, durationMs, ...rest } = event
  assert.match(at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  assert.ok(Number.isInteger(durationMs) && durationMs >= 0, `durationMs ${durationMs}`)
  return rest
}

const tester = localPrincipal("tester")
const LOCAL = { surface: "cli", transport: "local", principal: { id: "local:tester", kind: "local" } } as const

describe("감사 이벤트 (invoke)", () => {
  test("성공 = success 1건: 정식 ID · 표면 · 행위자 · client · principal · 가린 입력 · target (추가 값) · summary", async () => {
    const { audit, events } = collector()
    const principal: Principal = { ...tester, actor: { kind: "human", id: "alice" }, claims: { token: "secret-claim" } }
    const value = await invoke(registry, "posts.release", { id: "p1", versionHash: "abc123", note: "private" }, {
      principal,
      audit,
      client: { name: "studio", version: "1.0.0" },
    })
    assert.deepEqual(value.value, { id: "p1", revision: 2 })
    assert.equal(events.length, 1)
    assert.deepEqual(stable(events[0]), {
      command: "posts.publish",
      readOnly: false,
      ...LOCAL,
      actor: { kind: "human", id: "alice" },
      client: { name: "studio", version: "1.0.0" },
      outcome: "success",
      input: { id: "p1", versionHash: "abc123", note: "[redacted]" },
      target: { type: "post", id: "p1", version: "abc123", revision: 2 },
      summary: "Published post p1",
    })
    // claims · scopes · 토큰은 이벤트에 없다
    assert.doesNotMatch(JSON.stringify(events[0]), /secret-claim|scopes|claims/)
  })

  test("readOnly 명령어 = 기본 제외, includeReadOnly: true = 기록", async () => {
    const off = collector()
    await invoke(registry, "posts.get", { id: "p1" }, { principal: tester, audit: off.audit })
    assert.equal(off.events.length, 0)
    const on = collector({ includeReadOnly: true })
    await invoke(registry, "posts.get", { id: "p1" }, { principal: tester, audit: on.audit })
    assert.deepEqual(stable(on.events[0]), { command: "posts.get", readOnly: true, ...LOCAL, outcome: "success", input: { id: "p1" } })
  })

  test("error: CommandError code · EXECUTION_ERROR. target 의 result = undefined", async () => {
    const { audit, events } = collector()
    await assert.rejects(invoke(registry, "posts.fail", { id: "p1" }, { principal: tester, audit }), /2 checks failed/)
    await assert.rejects(invoke(registry, "posts.crash", {}, { principal: tester, audit }), /boom/)
    assert.deepEqual(events.map(stable), [
      {
        command: "posts.fail",
        readOnly: false,
        ...LOCAL,
        outcome: "error",
        error: { code: "PUBLISH_REJECTED", message: "2 checks failed" },
        input: { id: "p1" },
        target: { type: "post", id: "p1", result: "none" },
      },
      { command: "posts.crash", readOnly: false, ...LOCAL, outcome: "error", error: { code: "EXECUTION_ERROR", message: "boom" }, input: {} },
    ])
  })

  test("denied: scopes 부족 (입력 검증 전 = input · target 없음) · anonymous · 확인 거절 (input 있음)", async () => {
    const { audit, events } = collector()
    const reader: Principal = { id: "user_reader", kind: "token", scopes: [] }
    await assert.rejects(invoke(registry, "posts.remove", { id: "p1" }, { principal: reader, audit, transport: "http" }), /requires scopes/)
    const anonymous: Principal = { id: "anonymous", kind: "anonymous", scopes: [] }
    await assert.rejects(invoke(registry, "posts.publish", { id: "p1" }, { principal: anonymous, audit, transport: "http" }), /authenticated/)
    await assert.rejects(invoke(registry, "posts.remove", { id: "p1" }, { principal: tester, audit, ask: async () => false }), /not confirmed/)
    const [scope, anon, declined] = events.map(stable)
    assert.deepEqual(scope, {
      command: "posts.remove",
      readOnly: false,
      surface: "mcp",
      transport: "http",
      principal: { id: "user_reader", kind: "token" },
      outcome: "denied",
      error: { code: "PERMISSION_DENIED", message: "posts.remove requires scopes: posts:delete." },
    })
    assert.equal(anon!.outcome, "denied")
    assert.equal(anon!.error!.code, "PERMISSION_DENIED")
    assert.deepEqual(declined, {
      command: "posts.remove",
      readOnly: false,
      ...LOCAL,
      outcome: "denied",
      error: { code: "INPUT_DECLINED", message: "posts.remove was not confirmed and did not run." },
      // 승인 대상 명령어 (requiresConfirmation) 의 승인 신호 (§4 승인)
      approval: { required: true, method: "ask", confirmed: false },
      input: { id: "p1" },
      target: { type: "post", id: "p1" },
      summary: "Removed a post",
    })
    assert.equal(events.length, 3)
  })

  test("확인을 물을 수 없는 환경 (INPUT_UNAVAILABLE) = error · 확인 승인 = success", async () => {
    const { audit, events } = collector()
    await assert.rejects(invoke(registry, "posts.remove", { id: "p1" }, { principal: tester, audit }), /cannot ask/)
    await invoke(registry, "posts.remove", { id: "p1" }, { principal: tester, audit, ask: async () => true })
    assert.deepEqual(events.map((e) => [e.outcome, e.error?.code]), [
      ["error", "INPUT_UNAVAILABLE"],
      ["success", undefined],
    ])
  })

  test("이벤트 없음: UNKNOWN_COMMAND · 입력 검증 실패 (INVALID_ARGUMENT)", async () => {
    const { audit, events } = collector()
    await assert.rejects(invoke(registry, "posts.nope", {}, { principal: tester, audit }), /Unknown command/)
    await assert.rejects(invoke(registry, "posts.publish", { id: 1 }, { principal: tester, audit }), /Invalid arguments/)
    await assert.rejects(invoke(registry, "posts.publish", {}, { principal: tester, audit }), /missing required: id/)
    assert.equal(events.length, 0)
  })

  test("입력 기록: 명령어 audit.input false · 설정 input: false = 없음 (target · summary 는 그대로)", async () => {
    const perCommand = collector()
    await invoke(registry, "posts.secret", { key: "sk-123" }, { principal: tester, audit: perCommand.audit })
    assert.deepEqual(stable(perCommand.events[0]), {
      command: "posts.secret",
      readOnly: false,
      ...LOCAL,
      outcome: "success",
      summary: "Rotated a key",
    })
    assert.doesNotMatch(JSON.stringify(perCommand.events), /sk-123/)

    const global = collector({ input: false })
    await invoke(registry, "posts.publish", { id: "p1", note: "n" }, { principal: tester, audit: global.audit })
    const event = stable(global.events[0])
    assert.equal("input" in event, false)
    assert.deepEqual(event.target, { type: "post", id: "p1", version: "v1", revision: 2 })
  })

  test("명령어 audit 함수 예외 = onerror + 그 필드 없이 전달. input 함수 예외 = 입력 없음 (원본으로 대체하지 않는다)", async () => {
    const { audit, events, errors } = collector()
    assert.deepEqual((await invoke(registry, "posts.broken", { id: "raw-value" }, { principal: tester, audit })).value, { id: "raw-value" })
    assert.deepEqual(stable(events[0]), { command: "posts.broken", readOnly: false, ...LOCAL, outcome: "success" })
    assert.deepEqual(errors.map((e) => (e as Error).message).sort(), ["input failed", "summary failed", "target failed"])
  })

  test("sink 예외 = onerror, 응답 불변 (성공 · 실패 모두). sink 는 응답 전에 await", async () => {
    const errors: unknown[] = []
    const failing: AuditConfig = {
      sink: () => {
        throw new Error("db down")
      },
      onerror: (error) => void errors.push(error),
    }
    assert.deepEqual((await invoke(registry, "posts.publish", { id: "p1" }, { principal: tester, audit: failing })).value, { id: "p1", revision: 2 })
    await assert.rejects(invoke(registry, "posts.crash", {}, { principal: tester, audit: failing }), /boom/)
    assert.deepEqual(errors.map((e) => (e as Error).message), ["db down", "db down"])

    let stored = false
    const slowSink: AuditConfig = {
      sink: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        stored = true
      },
    }
    await invoke(registry, "posts.publish", { id: "p1" }, { principal: tester, audit: slowSink })
    assert.equal(stored, true)
  })

  test("sink 예외의 기본 보고 = stderr 1줄", async () => {
    const original = process.stderr.write.bind(process.stderr)
    let written = ""
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written += String(chunk)
      return true
    }) as typeof process.stderr.write
    try {
      await invoke(registry, "posts.publish", { id: "p1" }, {
        principal: tester,
        audit: {
          sink: () => {
            throw new Error("db down")
          },
        },
      })
    } finally {
      process.stderr.write = original
    }
    assert.match(written, /^mext: audit threw: Error: db down/)
  })

  test("취소 (ctx.signal abort 후 예외) = error INTERRUPTED", async () => {
    const { audit, events } = collector()
    const controller = new AbortController()
    const started = gate.started
    const running = invoke(registry, "posts.slow", {}, { principal: tester, audit, signal: controller.signal })
    while (gate.started === started) await new Promise((resolve) => setTimeout(resolve, 1))
    controller.abort()
    await assert.rejects(running)
    assert.deepEqual(stable(events[0]), {
      command: "posts.slow",
      readOnly: false,
      ...LOCAL,
      outcome: "error",
      error: { code: "INTERRUPTED", message: "Cancelled before completion." },
      input: {},
    })
  })

  test("sink 미설정 = startAudit undefined (이벤트 · 측정 없음)", () => {
    const entry = registry.commands.get("posts.publish")!
    assert.equal(startAudit(entry, { principal: tester }), undefined)
    assert.equal(startAudit(registry.commands.get("posts.get")!, { principal: tester, audit: collector().audit }), undefined)
    assert.notEqual(startAudit(entry, { principal: tester, audit: collector().audit }), undefined)
  })

  test("trace: span 의 traceId · spanId, span 없음 = traceparent 의 traceId", async () => {
    const traceId = "0af7651916cd43dd8448eb211c80319c"
    const traceContext = { traceparent: `00-${traceId}-b7ad6b7169203331-01` }
    const plain = collector()
    await invoke(registry, "posts.publish", { id: "p1" }, { principal: tester, audit: plain.audit, traceContext })
    assert.equal(plain.events[0]!.traceId, traceId)
    assert.equal(plain.events[0]!.spanId, undefined)

    const span = {
      spanContext: () => ({ traceId: "1".repeat(32), spanId: "2".repeat(16) }),
      setAttribute() {},
      setStatus() {},
      recordException() {},
      end() {},
    }
    const otel: OtelApi = {
      trace: { getTracer: () => ({ startActiveSpan: (_name, _options, _context, fn) => fn(span) }) },
      context: { active: () => ({}) },
      propagation: { extract: (context) => context },
      SpanStatusCode: { ERROR: 2 },
    }
    const traced = collector()
    await invoke(registry, "posts.publish", { id: "p1" }, { principal: tester, audit: traced.audit, instrumentation: { otel }, traceContext })
    assert.deepEqual([traced.events[0]!.traceId, traced.events[0]!.spanId], ["1".repeat(32), "2".repeat(16)])
  })

  test("lazy Registry (mext start): scopes 거부 = 모듈 import 없이 denied, 성공 = 로드한 명령어의 audit 옵션", async () => {
    const eager = registry.commands.get("posts.remove")!
    let loads = 0
    const lazy = createLazyRegistry({
      commands: [
        {
          id: eager.id,
          command: eager.command,
          aliases: [],
          inputSchema: eager.inputSchema,
          load: async () => {
            loads++
            return eager.command
          },
        },
      ],
    })
    const { audit, events } = collector()
    const reader: Principal = { id: "user_reader", kind: "token", scopes: [] }
    await assert.rejects(invoke(lazy, "posts.remove", { id: "p1" }, { principal: reader, audit }), /requires scopes/)
    assert.equal(loads, 0)
    await invoke(lazy, "posts.remove", { id: "p1" }, { principal: tester, audit, ask: async () => true })
    assert.deepEqual(events.map((e) => [e.outcome, e.target]), [
      ["denied", undefined],
      ["success", { type: "post", id: "p1" }],
    ])
  })
})

describe("감사 (HTTP · stdio)", () => {
  const TOKENS: Record<string, Principal> = {
    bot: { id: "user_1", kind: "token", scopes: ["*"], actor: { kind: "agent", id: "happy-bot" } },
    // 행위자를 정하지 않은 주체: ask 방식 확인 (MRTR) 을 쓴다. agent 행위자는 승인할 수 없다 (§4 승인)
    user: { id: "user_2", kind: "token", scopes: ["*"] },
    reader: { id: "user_reader", kind: "token", scopes: [] },
  }
  const auth = ({ authorization }: { authorization: string | undefined }): Principal =>
    TOKENS[(authorization ?? "").replace(/^Bearer\s+/i, "")] ?? TOKENS.reader!
  const bot = { token: "bot", meta: { [CLIENT_INFO_KEY]: { name: "happy", version: "5.2.0" } } }
  const MCP = { surface: "mcp", transport: "http", principal: { id: "user_1", kind: "token" } } as const

  test("HTTP: 표면 mcp · auth 가 정한 actor · 신고 client. help · dispatcher 인자 오류 · UNKNOWN_COMMAND = 이벤트 없음", async () => {
    const { audit, events } = collector()
    await withHttp({ registry, auth, audit }, async (server) => {
      await exec(server.url, "help", {}, bot)
      assert.equal(errorOf(await call(server.url, "execute", { args: {} }, bot)).code, "INVALID_ARGUMENT")
      assert.equal(errorOf(await exec(server.url, "posts.nope", {}, bot)).code, "UNKNOWN_COMMAND")
      assert.equal(errorOf(await exec(server.url, "posts.publish", {}, bot)).code, "INVALID_ARGUMENT")
      assert.equal(events.length, 0)

      await exec(server.url, "posts.publish", { id: "p1" }, bot)
      assert.deepEqual(stable(events[0]), {
        command: "posts.publish",
        readOnly: false,
        ...MCP,
        actor: { kind: "agent", id: "happy-bot" },
        client: { name: "happy", version: "5.2.0" },
        outcome: "success",
        input: { id: "p1", versionHash: "v1" },
        target: { type: "post", id: "p1", version: "v1", revision: 2 },
        summary: "Published post p1",
      })
      assert.equal(errorOf(await exec(server.url, "posts.remove", { id: "p1" }, { token: "reader" })).code, "PERMISSION_DENIED")
      assert.deepEqual([events[1]!.outcome, events[1]!.principal.id, events[1]!.actor], ["denied", "user_reader", undefined])
      assert.equal(events.length, 2)

      // 요청 params._meta 의 traceparent = 이벤트의 traceId (instrumentation 설정 · span 이 없어도, §11.1 trace)
      const traceId = "0af7651916cd43dd8448eb211c80319c"
      await exec(server.url, "posts.publish", { id: "p1" }, { ...bot, meta: { ...bot.meta, traceparent: `00-${traceId}-b7ad6b7169203331-01` } })
      assert.deepEqual([events[2]!.outcome, events[2]!.traceId, events[2]!.spanId], ["success", traceId, undefined])
      assert.equal(events[0]!.traceId, undefined)
    })
  })

  test("MRTR 확인: 입력 대기 라운드 = 이벤트 없음 → 승인 라운드 success 1건 · 거절 라운드 denied 1건", async () => {
    const { audit, events } = collector()
    await withHttp({ registry, auth, audit }, async (server) => {
      const elicit = { token: "user", meta: { [CLIENT_CAPABILITIES_KEY]: { elicitation: {} } } }
      const args = { name: "execute", arguments: { command: "posts.remove", args: { id: "p1" } } }
      const first = await result(await rpc(server.url, "tools/call", args, elicit))
      assert.equal(first.resultType, "input_required")
      assert.equal(events.length, 0)

      const accept = { "ask-0": { action: "accept", content: { confirm: true } } }
      const done = await result<{ structuredContent: unknown }>(await rpc(server.url, "tools/call", { ...args, inputResponses: accept }, elicit))
      assert.deepEqual(done.structuredContent, { id: "p1", removed: true })
      assert.deepEqual(events.map((e) => e.outcome), ["success"])

      const decline = { "ask-0": { action: "decline" } }
      const refused = await result<any>(await rpc(server.url, "tools/call", { ...args, inputResponses: decline }, elicit))
      assert.equal(errorOf(refused).code, "INPUT_DECLINED")
      assert.deepEqual(events.map((e) => [e.outcome, e.error?.code]), [
        ["success", undefined],
        ["denied", "INPUT_DECLINED"],
      ])

      // elicitation 미선언 (2025 세대 포함) = INPUT_UNAVAILABLE → error 1건
      assert.equal(errorOf(await exec(server.url, "posts.remove", { id: "p1" }, { token: "user" })).code, "INPUT_UNAVAILABLE")
      assert.deepEqual([events[2]!.outcome, events[2]!.error!.code], ["error", "INPUT_UNAVAILABLE"])
    })
  })

  test("split: query 로 변경 명령어 = denied (PERMISSION_DENIED)", async () => {
    const { audit, events } = collector()
    await withHttp({ registry, auth, audit, tools: "split" }, async (server) => {
      assert.equal(errorOf(await exec(server.url, "posts.publish", { id: "p1" }, { ...bot, tool: "query" })).code, "PERMISSION_DENIED")
      await exec(server.url, "posts.publish", { id: "p1" }, { ...bot, tool: "mutate" })
      assert.deepEqual(events.map((e) => [e.outcome, e.error?.code]), [
        ["denied", "PERMISSION_DENIED"],
        ["success", undefined],
      ])
    })
  })

  test("task: CreateTaskResult 응답 뒤 실제 종료 시점에 1건 + taskId. completed 가 보이면 이벤트는 이미 전달됨. tasks/cancel = INTERRUPTED", async () => {
    const { audit, events } = collector()
    const timing = { heartbeatMs: 30, lostAfterMs: 2_000, storePollMs: 20, shutdownMs: 500 }
    await withHttp({ registry, auth, audit, state: memoryState(), taskTiming: timing }, async (server) => {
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
      assert.equal(events.length, 0)
      gate.release!()
      const completed = await poll(String(created.taskId), "completed")
      assert.deepEqual(completed.result.structuredContent, { env: "prod", deployed: true })
      assert.equal(events.length, 1)
      assert.deepEqual(stable(events[0]), {
        command: "jobs.long",
        readOnly: false,
        ...MCP,
        actor: { kind: "agent", id: "happy-bot" },
        outcome: "success",
        input: { env: "prod" },
        target: { type: "env", id: "prod" },
        taskId: String(created.taskId),
      })

      const again = gate.started
      const second = await exec(server.url, "jobs.long", { env: "stg" }, tasks)
      while (gate.started === again) await new Promise((resolve) => setTimeout(resolve, 1))
      await result(await rpc(server.url, "tasks/cancel", { taskId: second.taskId }, tasks))
      await poll(String(second.taskId), "cancelled")
      assert.deepEqual([events[1]!.outcome, events[1]!.error!.code, events[1]!.taskId], ["error", "INTERRUPTED", second.taskId])
      assert.equal(events.length, 2)
    })
  })

  test("stdio: 표면 stdio · transport stdio", async () => {
    const { audit, events } = collector()
    const client = new StdioClient()
    const server = serveMcpStdio({ registry, principal: tester, audit, stdin: client.stdin, stdout: client.stdout })
    try {
      await client.request("tools/call", { name: "execute", arguments: { command: "posts.publish", args: { id: "p1" } } })
      assert.deepEqual([events[0]!.surface, events[0]!.transport, events[0]!.outcome], ["stdio", "stdio", "success"])
    } finally {
      await server.close()
    }
  })
})

describe("감사 (mext run)", () => {
  async function mext(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = ""
    let stderr = ""
    const code = await runCli(argv, {
      cwd: fixture,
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
    delete state.principal
  })

  test("mext.config.ts 의 audit.sink: 성공 = success (표면 cli), readOnly = 없음, --yes 확인 = success, 미확인 = error", async () => {
    const ok = await mext(["run", "posts", "publish", "--id", "p1", "--json"])
    assert.equal(ok.code, 0, ok.stderr)
    await mext(["run", "posts", "get", "--id", "p1", "--json"])
    assert.equal((await mext(["run", "posts", "remove", "--id", "p1", "--yes", "--json"])).code, 0)
    assert.equal((await mext(["run", "posts", "remove", "--id", "p1", "--json"])).code, 2)
    assert.deepEqual(
      state.events.map((e) => [e.command, e.surface, e.transport, e.outcome, e.error?.code]),
      [
        ["posts.publish", "cli", "local", "success", undefined],
        ["posts.remove", "cli", "local", "success", undefined],
        ["posts.remove", "cli", "local", "error", "INPUT_UNAVAILABLE"],
      ],
    )
  })

  test("invoke 전 권한 거부 (localPrincipal scopes 부족) = denied 1건. 사용법 오류 · UNKNOWN_COMMAND = 없음", async () => {
    state.principal = { id: "local:limited", kind: "local", scopes: [], actor: { kind: "human", id: "limited" } }
    assert.equal((await mext(["run", "posts", "remove", "--id", "p1", "--yes", "--json"])).code, 77)
    assert.deepEqual(state.events.map(stable), [
      {
        command: "posts.remove",
        readOnly: false,
        surface: "cli",
        transport: "local",
        actor: { kind: "human", id: "limited" },
        principal: { id: "local:limited", kind: "local" },
        outcome: "denied",
        error: { code: "PERMISSION_DENIED", message: "posts.remove requires scopes: posts:delete." },
      },
    ])
    assert.equal((await mext(["run", "posts", "nope", "--json"])).code, 2)
    assert.equal((await mext(["run", "posts", "publish", "--bogus", "--json"])).code, 2)
    assert.equal(state.events.length, 1)
  })

  test("mext dev --stdio: mext.config.ts 의 audit.sink 가 stdio 서버에 전달 (표면 stdio)", async () => {
    const client = new StdioClient()
    let stderr = ""
    const exit = runCli(["dev", "--stdio"], {
      cwd: fixture,
      isTTY: false,
      env: {},
      stdin: client.stdin,
      stdout: { write: (s: string) => client.stdout.write(s) },
      stderr: { write: (s: string) => (stderr += s) },
    })
    await client.request("tools/call", { name: "execute", arguments: { command: "posts.publish", args: { id: "p9" } } })
    client.stdin.end()
    assert.equal(await exit, 0, stderr)
    assert.deepEqual(
      state.events.map((e) => [e.command, e.surface, e.transport, e.outcome, e.target]),
      [["posts.publish", "stdio", "stdio", "success", { type: "post", id: "p9", version: "v1", revision: 2 }]],
    )
  })
})

describe("감사 설정 형식", () => {
  test("mext.config.ts audit: sink 필수 · 모르는 키 · 타입", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mext-audit-"))
    try {
      const cases: [string, RegExp][] = [
        ["{}", /audit\.sink must be a function/],
        ["{ sink: () => {}, includeReadOnly: 'yes' }", /audit\.includeReadOnly must be a boolean/],
        ["{ sink: () => {}, includeHidden: 'yes' }", /audit\.includeHidden must be a boolean/],
        ["{ sink: () => {}, input: () => {} }", /audit\.input must be a boolean/],
        ["{ sink: () => {}, onerror: 1 }", /audit\.onerror must be a function/],
        ["{ sink: () => {}, redact: true }", /unknown audit key: redact/],
        ["[]", /audit must be an object/],
      ]
      for (const [i, [audit, message]] of cases.entries()) {
        const sub = join(dir, String(i))
        mkdirSync(sub)
        writeFileSync(join(sub, "mext.config.ts"), `export default { audit: ${audit} }\n`)
        await assert.rejects(loadConfig(sub), (e: Error) => e instanceof TypeError && message.test(e.message), audit)
      }
      const ok = join(dir, "ok")
      mkdirSync(ok)
      writeFileSync(join(ok, "mext.config.ts"), "export default { audit: { sink: () => {}, includeReadOnly: true, includeHidden: true, input: false, onerror: () => {} } }\n")
      assert.equal(typeof (await loadConfig(ok)).audit?.sink, "function")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("defineCommand audit: 형식 오류 = TypeError", () => {
    const define = (audit: unknown) =>
      defineCommand({ description: "x", input: z.object({}), audit: audit as never, execute: () => null })
    assert.throws(() => define("yes"), /audit must be an object/)
    assert.throws(() => define({ target: "post" }), /audit\.target must be a function/)
    assert.throws(() => define({ summary: 1 }), /audit\.summary must be a string or a function/)
    assert.throws(() => define({ input: "redact" }), /audit\.input must be false or a function/)
    assert.throws(() => define({ sumary: "typo" }), /unknown audit key: sumary/)
    assert.equal(define({ summary: "ok" }).audit?.summary, "ok")
    assert.equal(defineCommand({ description: "x", input: z.object({}), execute: () => null }).audit, undefined)
  })
})

/** 타입 검사: audit 을 execute 앞에 써도 input 타입 · 반환 타입 추론이 유지된다 */
export const typed = defineCommand({
  description: "typed",
  input: z.object({ id: z.string() }),
  audit: { target: (input, value) => ({ type: "x", id: input.id, seen: value !== undefined }) },
  execute: ({ id }) => ({ id, n: 1 }),
})
type TypedResult = { id: string; n: number }
export const typedReturn: ReturnType<typeof typed.execute> extends TypedResult | Promise<TypedResult> ? true : false = true
