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
