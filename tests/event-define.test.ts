import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { z } from "zod"
import {
  createRegistry,
  defineCommand,
  defineEvent,
  describeCommand,
  invoke,
  localPrincipal,
  type AuditEvent,
  type EventsConfig,
  type Instrumentation,
  type MextEvent,
} from "@obov/mext"

// 이벤트 정의 (spec §11.3 '정의'): defineEvent · 명령어 events 배열 참조 (타입 = payload) ·
// 저장 경로 (persistEvent) = store 먼저 · sink 와 독립 · 저장 실패 = 명령 결과 불변 + onerror · 감사 eventsNotPersisted · OTel

const todoCreated = defineEvent({
  name: "todo.created",
  description: "할 일이 추가되면",
  payload: z.object({ id: z.string(), owner: z.string(), text: z.string().trim() }),
  arguments: z.object({ keyword: z.string().optional() }),
  match: (args, payload) => !args.keyword || payload.text.includes(args.keyword),
  canReceive: (payload, subscriber) => payload.owner === subscriber.id,
  external: { schema: z.object({ id: z.string(), text: z.string() }), data: (payload) => ({ id: payload.id, text: payload.text }) },
})
const todoDone = defineEvent({ name: "todo.done", payload: z.object({ id: z.string() }) })

const add = defineCommand({
  description: "Add a todo",
  input: z.object({ text: z.string(), fail: z.boolean().default(false) }),
  events: [todoCreated, todoDone],
  execute({ text, fail }, ctx) {
    ctx.emit("todo.created", { id: "t1", owner: "local:tester", text: ` ${text} ` })
    ctx.emit("todo.done", { id: "t1" })
    // @ts-expect-error 선언하지 않은 이름
    if (text === "never") ctx.emit("todo.deleted", { id: "t1" })
    // @ts-expect-error payload 타입 = 정의의 payload
    if (text === "never") ctx.emit("todo.done", { id: 1 })
    if (fail) throw new Error("boom")
    return { ok: true }
  },
})

const registry = createRegistry({ commands: [{ id: "todos.add", command: add }] })
const tester = localPrincipal("tester")

describe("defineEvent", () => {
  test("동결된 정의. 형식 오류 = TypeError", () => {
    assert.ok(Object.isFrozen(todoCreated))
    assert.equal(todoCreated.name, "todo.created")
    const bad = (d: unknown) => () => defineEvent(d as never)
    assert.throws(bad({ name: "Todo.Created", payload: z.object({}) }), /invalid event name/)
    assert.throws(bad({ name: "todo.created", payload: { type: "object" } }), /payload must be a zod schema/)
    assert.throws(bad({ name: "todo.created", payload: z.object({}), description: "" }), /description must be a non-empty string/)
    assert.throws(bad({ name: "todo.created", payload: z.object({}), canReceive: true }), /canReceive must be a function/)
    assert.throws(bad({ name: "todo.created", payload: z.object({}), scopes: [""] }), /scopes must be an array/)
    assert.throws(bad({ name: "todo.created", payload: z.object({}), external: { schema: z.object({}) } }), /external must be/)
  })

  test("명령어 events 배열 = { 이름: payload } 와 같다 (manifest 동일)", () => {
    assert.deepEqual(Object.keys(add.events!), ["todo.created", "todo.done"])
    assert.equal(add.events!["todo.created"], todoCreated.payload)
    const inline = defineCommand({
      description: "Add a todo",
      input: z.object({ text: z.string(), fail: z.boolean().default(false) }),
      events: { "todo.created": todoCreated.payload, "todo.done": todoDone.payload },
      execute: () => ({ ok: true }),
    })
    const described = (command: typeof add) => describeCommand(createRegistry({ commands: [{ id: "todos.add", command }] }).commands.get("todos.add")!).events
    assert.deepEqual(described(add), described(inline))
  })

  test("배열 형식 오류 = TypeError. 빈 배열 = 선언 없음", () => {
    const define = (events: unknown) => defineCommand({ description: "x", input: z.object({}), events: events as never, execute: () => null })
    assert.throws(() => define([{ name: "todo.created", payload: z.object({}) }]), /events array items must be defineEvent results/)
    assert.throws(() => define([todoDone, todoDone]), /duplicate event "todo\.done"/)
    assert.equal(define([]).events, undefined)
  })
})

describe("ctx.emit(정의 객체, payload)", () => {
  const other = defineEvent({ name: "todo.created", payload: z.object({ id: z.string() }) })
  const byDef = defineCommand({
    description: "emit by definition",
    input: z.object({ mode: z.enum(["ok", "undeclared", "same-name", "bad"]) }),
    events: [todoCreated, todoDone],
    execute({ mode }, ctx) {
      if (mode === "ok") {
        ctx.emit(todoCreated, { id: "t1", owner: "local:tester", text: " milk " })
        ctx.emit(todoDone, { id: "t1" })
      }
      // @ts-expect-error 선언하지 않은 정의
      if (mode === "undeclared") ctx.emit(undeclared, { id: "t1" })
      // @ts-expect-error 이름만 같은 다른 정의
      if (mode === "same-name") ctx.emit(other, { id: "t1" })
      // @ts-expect-error payload 타입 = 정의의 payload
      if (mode === "bad") ctx.emit(todoDone, { id: 1 })
      return { ok: true }
    },
  })
  const undeclared = defineEvent({ name: "todo.deleted", payload: z.object({ id: z.string() }) })
  const reg = createRegistry({ commands: [{ id: "todos.by-def", command: byDef }] })
  const run = async (mode: string, stored: MextEvent[] = []) =>
    invoke(reg, "todos.by-def", { mode }, { principal: tester, persistEvent: async (event) => void stored.push(event) })

  test("이름 형태와 같은 이벤트 (name · payload 파싱 결과) 를 성공한 호출만 발행한다", async () => {
    const stored: MextEvent[] = []
    await run("ok", stored)
    assert.deepEqual(stored.map((e) => [e.name, e.payload, e.command]), [
      ["todo.created", { id: "t1", owner: "local:tester", text: "milk" }, "todos.by-def"],
      ["todo.done", { id: "t1" }, "todos.by-def"],
    ])
  })

  test("미선언 정의 · 이름만 같은 다른 정의 · 스키마 불일치 = TypeError (이름 형태와 같은 메시지)", async () => {
    await assert.rejects(run("undeclared"), /ctx\.emit: event "todo\.deleted" is not declared in todos\.by-def events/)
    await assert.rejects(run("same-name"), /ctx\.emit: event "todo\.created" is not declared in todos\.by-def events/)
    await assert.rejects(run("bad"), /ctx\.emit: payload for "todo\.done" does not match its schema: id:/)
  })
})

describe("ctx.emit(정의 객체, payload) — 인라인 객체 선언", () => {
  const inline = defineCommand({
    description: "inline events, same schema object",
    input: z.object({}),
    events: { "todo.created": todoCreated.payload },
    execute(_input, ctx) {
      ctx.emit(todoCreated, { id: "t1", owner: "local:tester", text: " milk " })
      return { ok: true }
    },
  })
  const differentSchema = defineEvent({ name: "todo.created", payload: z.object({ id: z.string() }) })
  const mismatch = defineCommand({
    description: "inline events, same name but another schema",
    input: z.object({}),
    events: { "todo.created": differentSchema.payload },
    execute(_input, ctx) {
      // @ts-expect-error 같은 이름이지만 선언한 스키마와 다른 정의
      ctx.emit(todoCreated, { id: "t1", owner: "local:tester", text: "milk" })
      return { ok: true }
    },
  })
  const reg = createRegistry({ commands: [{ id: "todos.inline", command: inline }, { id: "todos.mismatch", command: mismatch }] })

  test("같은 스키마 객체로 인라인 선언 = 통과, 이름 형태와 같은 이벤트", async () => {
    const stored: MextEvent[] = []
    await invoke(reg, "todos.inline", {}, { principal: tester, persistEvent: async (event) => void stored.push(event) })
    assert.deepEqual(stored.map((e) => [e.name, e.payload]), [["todo.created", { id: "t1", owner: "local:tester", text: "milk" }]])
  })

  test("같은 이름 · 다른 스키마로 인라인 선언 = TypeError (이름 형태와 같은 메시지)", async () => {
    await assert.rejects(invoke(reg, "todos.mismatch", {}, { principal: tester }), /ctx\.emit: event "todo\.created" is not declared in todos\.mismatch events/)
  })
})

describe("저장 경로 (persistEvent)", () => {
  const run = async (options: { persist?: (event: MextEvent) => Promise<void>; events?: EventsConfig; audit?: AuditEvent[]; fail?: boolean; span?: SpanLog }) => {
    const auditConfig = options.audit ? { sink: (event: AuditEvent) => void options.audit!.push(event) } : undefined
    return invoke(registry, "todos.add", { text: "milk", fail: options.fail ?? false }, {
      principal: tester,
      ...(options.events ? { events: options.events } : {}),
      ...(options.persist ? { persistEvent: options.persist } : {}),
      ...(auditConfig ? { audit: auditConfig } : {}),
      ...(options.span ? { instrumentation: otel(options.span) } : {}),
    })
  }

  test("성공 = emit 순서대로 store 먼저, 그다음 sink. sink 없이 store 만으로도 수집한다", async () => {
    const order: string[] = []
    const persist = async (event: MextEvent) => void order.push(`store:${event.name}`)
    await run({ persist, events: { sink: (event) => void order.push(`sink:${event.name}`) } })
    assert.deepEqual(order, ["store:todo.created", "sink:todo.created", "store:todo.done", "sink:todo.done"])
    const stored: MextEvent[] = []
    await run({ persist: async (event) => void stored.push(event) })
    assert.deepEqual(stored.map((e) => [e.name, e.payload]), [
      ["todo.created", { id: "t1", owner: "local:tester", text: "milk" }],
      ["todo.done", { id: "t1" }],
    ])
    // 명령 이벤트에는 origin 필드를 두지 않는다 (MextEvent 를 통째로 비교하는 기존 코드 호환)
    assert.equal("origin" in stored[0]!, false)
  })

  test("실패한 호출 = 저장하지 않는다", async () => {
    const stored: MextEvent[] = []
    await assert.rejects(run({ persist: async (event) => void stored.push(event), fail: true }), /boom/)
    assert.deepEqual(stored, [])
  })

  test("저장 실패 = 명령 결과 불변 · sink 는 계속 · onerror · 감사 eventsNotPersisted · OTel 예외 이벤트", async () => {
    const received: string[] = []
    const errors: unknown[] = []
    const audit: AuditEvent[] = []
    const span: SpanLog = { attributes: {}, exceptions: [] }
    const result = await run({
      persist: async (event) => {
        if (event.name === "todo.created") throw new Error("db down")
      },
      events: { sink: (event) => void received.push(event.name), onerror: (error) => void errors.push(error) },
      audit,
      span,
    })
    assert.deepEqual(result.value, { ok: true })
    assert.deepEqual(received, ["todo.created", "todo.done"])
    assert.equal(errors.length, 1)
    assert.match((errors[0] as Error).message, /^mext: event evt_[0-9a-f-]{36} \(todo\.created\) was not persisted: db down$/)
    assert.equal(audit.length, 1)
    assert.equal(audit[0]!.outcome, "success")
    assert.equal(audit[0]!.eventsNotPersisted?.length, 1)
    assert.match(audit[0]!.eventsNotPersisted![0]!, /^evt_/)
    assert.equal(span.attributes["mext.event.name"], "todo.created")
    assert.equal(span.exceptions.length, 1)
    // 오류 · span 에 payload 를 싣지 않는다 (감사 input 은 기존 §11.1 규칙)
    assert.doesNotMatch(JSON.stringify({ error: (errors[0] as Error).message, span: span.attributes }), /milk/)
  })

  test("events 설정 없이 저장만 실패 = 기본 stderr 보고", async () => {
    const writes: string[] = []
    const original = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string) => (writes.push(String(chunk)), true)) as typeof process.stderr.write
    try {
      const result = await run({ persist: async () => Promise.reject(new Error("db down")) })
      assert.deepEqual(result.value, { ok: true })
    } finally {
      process.stderr.write = original
    }
    assert.equal(writes.filter((w) => w.includes("was not persisted: db down")).length, 2)
  })
})

// 저장하지 않는 분기 (invoke.ts: 동기 = 취소 · 입력 대기 라운드 → drop, 예외 · output 검증 실패 → catch 의 drop,
// 분리 실행 (task) = 취소 → drop, 예외 → drop). 각 분기마다 emit 한 뒤 끝나게 하고 store · sink 가 모두 비었는지 본다
describe("저장 경로 (persistEvent) — 저장하지 않는 분기", () => {
  const job = defineEvent({ name: "job.done", payload: z.object({ id: z.string() }) })
  const late: { emit?: () => void } = {}
  const commands = {
    "jobs.ok": defineCommand({
      description: "emit then succeed",
      input: z.object({}),
      events: [job],
      execute(_input, ctx) {
        ctx.emit("job.done", { id: "j1" })
        return { ok: true }
      },
    }),
    "jobs.throws": defineCommand({
      description: "emit then throw",
      input: z.object({}),
      events: [job],
      execute(_input, ctx) {
        ctx.emit("job.done", { id: "j1" })
        throw new Error("handler failed")
      },
    }),
    "jobs.bad-output": defineCommand({
      description: "emit then return a value that fails the output schema",
      input: z.object({}),
      output: z.object({ ok: z.literal(true) }),
      events: [job],
      execute(_input, ctx) {
        ctx.emit("job.done", { id: "j1" })
        return { ok: "no" } as never
      },
    }),
    // 취소를 받고도 예외 없이 반환한다 (반환했어도 취소 = 버림)
    "jobs.cancelled": defineCommand({
      description: "emit, wait for abort, then return normally",
      input: z.object({}),
      events: [job],
      async execute(_input, ctx) {
        ctx.emit("job.done", { id: "j1" })
        await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true }))
        return { ok: true }
      },
    }),
    "jobs.late": defineCommand({
      description: "keeps ctx.emit for after the call",
      input: z.object({}),
      events: [job],
      execute(_input, ctx) {
        late.emit = () => ctx.emit("job.done", { id: "late" })
        return { ok: true }
      },
    }),
  }
  const jobs = createRegistry({ commands: Object.entries(commands).map(([id, command]) => ({ id, command })) })

  /** store · sink 를 함께 기록한다 (store 만 비고 sink 로 새는 경우도 잡는다) */
  const recorder = () => {
    const stored: MextEvent[] = []
    const sunk: MextEvent[] = []
    return {
      stored,
      sunk,
      options: { persistEvent: async (event: MextEvent) => void stored.push(event), events: { sink: (event: MextEvent) => void sunk.push(event) } },
    }
  }

  /** 분리 실행 대역: invoke 는 handle 로 바로 끝나고, settle 이 실제 종료를 알린다 */
  const detached = (controller: AbortController) => {
    let settled!: (outcome: { value: unknown } | { error: unknown }) => void
    const done = new Promise<{ value: unknown } | { error: unknown }>((resolve) => (settled = resolve))
    const detach = async () => ({
      handle: { taskId: "task-1" },
      taskId: "task-1",
      signal: controller.signal,
      ask: async () => undefined,
      progress: () => {},
      settle: async (outcome: { value: unknown } | { error: unknown }) => settled(outcome),
    })
    return { detach, done }
  }

  test("대조: 성공 = 저장 1건 · sink 1건 (아래 분기들과 같은 명령어 모양)", async () => {
    const { stored, sunk, options } = recorder()
    await invoke(jobs, "jobs.ok", {}, { principal: tester, ...options })
    assert.deepEqual(stored.map((e) => [e.name, e.payload]), [["job.done", { id: "j1" }]])
    assert.equal(sunk.length, 1)
  })

  test("핸들러 예외 = 저장하지 않는다", async () => {
    const { stored, sunk, options } = recorder()
    await assert.rejects(invoke(jobs, "jobs.throws", {}, { principal: tester, ...options }), /handler failed/)
    assert.deepEqual(stored, [])
    assert.deepEqual(sunk, [])
  })

  test("output 스키마 오류 = 저장하지 않는다", async () => {
    const { stored, sunk, options } = recorder()
    await assert.rejects(invoke(jobs, "jobs.bad-output", {}, { principal: tester, ...options }), {
      name: "OutputValidationError",
      message: /jobs\.bad-output returned a value that does not match its output schema/,
    })
    assert.deepEqual(stored, [])
    assert.deepEqual(sunk, [])
  })

  test("취소 (핸들러가 반환했어도) = 저장하지 않는다", async () => {
    const { stored, sunk, options } = recorder()
    const controller = new AbortController()
    const call = invoke(jobs, "jobs.cancelled", {}, { principal: tester, signal: controller.signal, ...options })
    await new Promise((resolve) => setTimeout(resolve, 5))
    controller.abort()
    await call
    assert.deepEqual(stored, [])
    assert.deepEqual(sunk, [])
  })

  test("입력 대기 라운드 (MRTR, 결과를 버린다) = 저장하지 않는다", async () => {
    const { stored, sunk, options } = recorder()
    await invoke(jobs, "jobs.ok", {}, { principal: tester, pendingInput: () => true, ...options })
    assert.deepEqual(stored, [])
    assert.deepEqual(sunk, [])
  })

  test("끝난 호출의 emit = 저장하지 않는다", async () => {
    const { stored, sunk, options } = recorder()
    await invoke(jobs, "jobs.late", {}, { principal: tester, ...options })
    late.emit!()
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.deepEqual(stored, [])
    assert.deepEqual(sunk, [])
  })

  test("task: 성공 종료 = taskId 와 함께 저장. 취소 · 예외 · output 오류 = 저장하지 않는다", async () => {
    const ok = recorder()
    const okRun = detached(new AbortController())
    await invoke(jobs, "jobs.ok", {}, { principal: tester, detach: okRun.detach, ...ok.options })
    assert.deepEqual(await okRun.done, { value: { ok: true } })
    assert.deepEqual(ok.stored.map((e) => [e.name, e.taskId]), [["job.done", "task-1"]])

    const cancelled = recorder()
    const controller = new AbortController()
    const cancelRun = detached(controller)
    await invoke(jobs, "jobs.cancelled", {}, { principal: tester, detach: cancelRun.detach, ...cancelled.options })
    controller.abort()
    await cancelRun.done
    assert.deepEqual(cancelled.stored, [])
    assert.deepEqual(cancelled.sunk, [])

    for (const id of ["jobs.throws", "jobs.bad-output"]) {
      const failed = recorder()
      const failRun = detached(new AbortController())
      // 분리 실행의 거부는 invoke 의 race 가 받는다 (handle 로 먼저 resolve)
      await invoke(jobs, id, {}, { principal: tester, detach: failRun.detach, ...failed.options })
      const outcome = await failRun.done
      assert.ok("error" in outcome, `${id}: settle 에 error`)
      assert.deepEqual(failed.stored, [], id)
      assert.deepEqual(failed.sunk, [], id)
    }
  })
})

interface SpanLog {
  attributes: Record<string, string>
  exceptions: unknown[]
}

/** getActiveSpan 이 있는 OTel 대역 (명령 span = 활성 span) */
function otel(log: SpanLog): Instrumentation {
  const span = {
    setAttribute: (key: string, value: string) => void (log.attributes[key] = value),
    setStatus: () => {},
    recordException: (error: unknown) => void log.exceptions.push(error),
    end: () => {},
  }
  return {
    otel: {
      trace: { getTracer: () => ({ startActiveSpan: (_name: string, _options: unknown, _context: unknown, fn: (s: typeof span) => unknown) => fn(span) }) as never, getActiveSpan: () => span },
      context: { active: () => ({}) },
      propagation: { extract: (context: unknown) => context },
      SpanStatusCode: { ERROR: 2 },
    },
  } as Instrumentation
}
