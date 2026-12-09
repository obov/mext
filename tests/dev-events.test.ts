import { after, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { createServer, type Server } from "node:http"
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { createRegistry, defineCommand, defineEvent, type AuditEvent, type EventsConfig, type McpHttpOptions, type Principal } from "@obov/mext"
import { memoryEventStore, type EventStore } from "@obov/mext/testing"
import { DEV_EVENTS_LIMIT, DEV_EVENTS_PATH, createDevEventsHub, type DevEventsLine } from "../packages/mext/src/cli/dev-events.ts"
import type { EventObservation } from "../packages/mext/src/events/observe.ts"
import type { DeliveryWorker } from "../packages/mext/src/events/worker.ts"
import type { McpEventsRuntime } from "../packages/mext/src/mcp/events.ts"
import { createInspector, parseProfiles, resolveEvents } from "@obov/mext/inspect"
import { exec, readRpc, rpc, withHttp } from "./support/boundary.ts"

// mext dev 의 이벤트 tap (spec §10 이벤트 tap · §11.3 '관측 (dev tap)'): 관측 레코드 · 감독 프로세스 endpoint · 보호 · 격리
// 전달 = 가상 callback (주입 fetch · resolver, tests/mcp-events.test.ts 와 같은 방식)

const repo = join(import.meta.dirname, "..")
const bin = join(repo, "packages/mext/src/cli/bin.ts")
const HOST = "hooks.example.com"
const TOKEN = "tap-token"

const todoCreated = defineEvent({
  name: "todo.created",
  description: "Fires when a todo is added",
  payload: z.object({ id: z.string(), owner: z.string(), text: z.string() }),
  arguments: z.object({ keyword: z.string().optional() }),
  match: (args, payload) => args.keyword === undefined || payload.text.includes(args.keyword),
  // 수신권 = 할 일 소유자 (추가한 주체)
  canReceive: (payload, subscriber) => payload.owner === subscriber.id,
})

function registry() {
  let n = 0
  return createRegistry({
    commands: [
      {
        id: "todos.add",
        command: defineCommand({
          description: "Add a todo",
          input: z.object({ text: z.string().min(1) }),
          events: [todoCreated],
          execute({ text }, ctx) {
            const id = `t-${++n}`
            ctx.emit("todo.created", { id, owner: ctx.principal.id, text })
            return { id }
          },
        }),
      },
      {
        id: "todos.add-two",
        command: defineCommand({
          description: "Add two todos at once",
          input: z.object({ text: z.string().min(1) }),
          events: [todoCreated],
          execute({ text }, ctx) {
            ctx.emit("todo.created", { id: "t-a", owner: ctx.principal.id, text })
            ctx.emit("todo.created", { id: "t-b", owner: ctx.principal.id, text })
            return { ok: true }
          },
        }),
      },
    ],
  })
}

const PRINCIPALS: Record<string, Principal> = {
  alice: { id: "alice", kind: "token", scopes: ["*"] },
  bob: { id: "bob", kind: "token", scopes: ["*"] },
}
const auth = ({ authorization }: { authorization?: string }): Principal => PRINCIPALS[(authorization ?? "").replace(/^Bearer\s+/i, "")] ?? { id: "anonymous", kind: "anonymous", scopes: [] }

/** 가상 callback 수신기: verification = challenge 응답, 전달 = status (바꿀 수 있다) */
function virtualHost() {
  const state = { status: 204 }
  const deliveries: string[] = []
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    const json = JSON.parse(init?.body as string)
    if (json.type === "verification") return Response.json({ challenge: json.challenge })
    deliveries.push(json.eventId)
    return new Response(null, { status: state.status })
  }
  return { state, deliveries, fetch }
}

/** 가상 callback 의 첫 전달 응답을 붙잡아 두는 호스트 (gate.release() 로 풀어 준다) */
function gatedHost() {
  const host = virtualHost()
  const inner = host.fetch
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  let gated = false
  const arrived: string[] = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const json = JSON.parse(init?.body as string)
    if (json.type !== "verification") {
      arrived.push(json.eventId)
      if (!gated) {
        gated = true
        await gate
      }
    }
    return inner(input, init)
  }
  return { ...host, fetch, release, arrived }
}

const secret = (): string => `whsec_${randomBytes(32).toString("base64")}`

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
async function until(check: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition")
    await sleep(5)
  }
}

interface Ctx {
  url: string
  host: ReturnType<typeof virtualHost>
  records: EventObservation[]
  secret: string
  callback: string
  /** 같은 레코드를 받는 감독 프로세스 쪽 hub */
  hub: ReturnType<typeof createDevEventsHub>
}

/** observe 를 hub 로 이은 서버 (mext dev 의 자식 → 감독 프로세스와 같은 모양). observe = 바꿔 끼울 수 있다 */
async function withTap(
  run: (ctx: Ctx) => Promise<void>,
  options: { observe?: false | ((record: EventObservation) => void); runtime?: McpEventsRuntime; store?: EventStore; host?: ReturnType<typeof virtualHost>; http?: Partial<McpHttpOptions> } = {},
): Promise<void> {
  const host = options.host ?? virtualHost()
  const hub = createDevEventsHub(TOKEN)
  const records: EventObservation[] = []
  const config: EventsConfig = { store: options.store ?? memoryEventStore(), onerror: () => {}, mcp: { expose: [todoCreated], callbackHosts: [HOST] } }
  const observe =
    options.observe === false
      ? undefined
      : (options.observe ??
        ((record: EventObservation) => {
          records.push(record)
          hub.push(record)
        }))
  const runtime: McpEventsRuntime = { fetch: host.fetch, resolve: async () => ["93.184.216.34"], random: () => 0, ...(observe ? { observe } : {}), ...options.runtime }
  const key = secret()
  try {
    await withHttp({ registry: registry(), auth, events: config, eventsRuntime: runtime, ...options.http }, ({ url }) => run({ url, host, records, secret: key, callback: `https://${HOST}/hook`, hub }))
  } finally {
    hub.close()
  }
}

async function subscribe(ctx: Ctx, token: string, args: Record<string, unknown> = {}) {
  const res = await readRpc(
    await rpc(ctx.url, "events/subscribe", { name: "todo.created", arguments: args, delivery: { mode: "webhook", url: ctx.callback, secret: ctx.secret }, cursor: null }, { token, headers: { "Mcp-Name": "todo.created" } }),
  )
  assert.equal(res.error, undefined, JSON.stringify(res))
  return res.result as { id: string }
}

async function unsubscribe(ctx: Ctx, token: string, args: Record<string, unknown> = {}) {
  const res = await readRpc(await rpc(ctx.url, "events/unsubscribe", { name: "todo.created", arguments: args, delivery: { url: ctx.callback } }, { token, headers: { "Mcp-Name": "todo.created" } }))
  assert.equal(res.error, undefined, JSON.stringify(res))
}

const types = (records: EventObservation[]): string[] => records.map((r) => (r.type === "subscription" ? `subscription:${r.change}` : r.type === "delivery" ? `delivery:${r.outcome}` : r.type))

/* ---------------------------------------------------------------- 1. 관측 레코드 */

describe("이벤트 tap: 관측 레코드", () => {
  test("구독 · 발행 · 수신 = subscription(created) → fanout → delivery(delivered, 2xx) 순서", async () => {
    await withTap(async (ctx) => {
      const sub = await subscribe(ctx, "alice")
      const before = Date.now()
      const added = await exec(ctx.url, "todos.add", { text: "buy milk" }, { token: "alice" })
      assert.equal(added.isError, undefined)
      await until(() => ctx.records.some((r) => r.type === "delivery"))
      assert.deepEqual(types(ctx.records), ["subscription:created", "fanout", "delivery:delivered"])
      const [created, fanout, delivery] = ctx.records as [Extract<EventObservation, { type: "subscription" }>, Extract<EventObservation, { type: "fanout" }>, Extract<EventObservation, { type: "delivery" }>]
      assert.equal(created.id, sub.id)
      assert.deepEqual([created.name, created.principalId, created.principalKind], ["todo.created", "alice", "token"])
      assert.ok(created.expiresAt > created.createdAt && created.createdAt <= before)
      assert.deepEqual([fanout.name, fanout.candidates, fanout.targets, fanout.filtered], ["todo.created", 1, 1, 0])
      assert.deepEqual([delivery.eventId, delivery.subscriptionId, delivery.attempt, delivery.outcome, delivery.status, delivery.settled], [fanout.eventId, sub.id, 1, "delivered", 204, true])
      assert.match(delivery.deliveryId, /^dlv_/)
      assert.equal("reason" in delivery || "error" in delivery || "nextAt" in delivery, false)
    })
  })

  test("같은 구독 다시 = subscription(renewed, createdAt 유지). keyword 불일치 = fanout filtered 1", async () => {
    await withTap(async (ctx) => {
      await subscribe(ctx, "alice", { keyword: "milk" })
      await subscribe(ctx, "alice", { keyword: "milk" })
      await exec(ctx.url, "todos.add", { text: "walk dog" }, { token: "alice" })
      await until(() => ctx.records.some((r) => r.type === "fanout"))
      assert.deepEqual(types(ctx.records), ["subscription:created", "subscription:renewed", "fanout"])
      const [a, b] = ctx.records as Extract<EventObservation, { type: "subscription" }>[]
      assert.equal(a!.createdAt, b!.createdAt)
      const fanout = ctx.records[2] as Extract<EventObservation, { type: "fanout" }>
      assert.deepEqual([fanout.candidates, fanout.targets, fanout.filtered], [1, 0, 1])
    })
  })

  test("callback 503 = pending (attempt 1 · status 503 · error · nextAt). 해제 = subscription(unsubscribed) + 대기 건 cancelled(unsubscribed)", async () => {
    await withTap(async (ctx) => {
      ctx.host.state.status = 503
      const sub = await subscribe(ctx, "alice")
      await exec(ctx.url, "todos.add", { text: "x" }, { token: "alice" })
      await until(() => ctx.records.some((r) => r.type === "delivery"))
      const pending = ctx.records.find((r) => r.type === "delivery") as Extract<EventObservation, { type: "delivery" }>
      assert.deepEqual([pending.outcome, pending.attempt, pending.status, pending.settled], ["pending", 1, 503, true])
      assert.match(pending.error ?? "", /503/)
      assert.ok(typeof pending.nextAt === "number" && pending.nextAt > pending.at - 1)
      await unsubscribe(ctx, "alice")
      assert.deepEqual(types(ctx.records).slice(-2), ["subscription:unsubscribed", "delivery:cancelled"])
      const [removed, cancelled] = ctx.records.slice(-2) as [Extract<EventObservation, { type: "subscription" }>, Extract<EventObservation, { type: "delivery" }>]
      assert.equal(removed.id, sub.id)
      assert.equal(removed.principalId, "alice")
      assert.deepEqual([cancelled.deliveryId, cancelled.attempt, cancelled.reason, cancelled.status], [pending.deliveryId, 1, "unsubscribed", undefined])
      // 없는 구독 해제 (멱등) = 레코드 없음
      const count = ctx.records.length
      await unsubscribe(ctx, "alice")
      assert.equal(ctx.records.length, count)
    })
  })

  test("callback 410 = delivery cancelled(gone) + subscription(gone)", async () => {
    await withTap(async (ctx) => {
      ctx.host.state.status = 410
      await subscribe(ctx, "alice")
      await exec(ctx.url, "todos.add", { text: "x" }, { token: "alice" })
      await until(() => ctx.records.some((r) => r.type === "delivery"))
      assert.deepEqual(types(ctx.records), ["subscription:created", "fanout", "subscription:gone", "delivery:cancelled"])
      const delivery = ctx.records[3] as Extract<EventObservation, { type: "delivery" }>
      assert.deepEqual([delivery.reason, delivery.status, delivery.attempt], ["gone", 410, 1])
    })
  })

  test("canReceive false = delivery cancelled(denied), POST 없음 (status 없음)", async () => {
    await withTap(async (ctx) => {
      await subscribe(ctx, "bob")
      await exec(ctx.url, "todos.add", { text: "alice's" }, { token: "alice" })
      await until(() => ctx.records.some((r) => r.type === "delivery"))
      const delivery = ctx.records.find((r) => r.type === "delivery") as Extract<EventObservation, { type: "delivery" }>
      assert.deepEqual([delivery.outcome, delivery.reason, delivery.status], ["cancelled", "denied", undefined])
      assert.equal(ctx.host.deliveries.length, 0)
    })
  })

  test("첫 시도 전 대기 건 (fan-out 뒤 claim 전) 도 해제 = cancelled(unsubscribed, attempt 0), 한 건에 한 번", async () => {
    const base = memoryEventStore()
    let hold = true
    const store: EventStore = Object.assign(Object.create(base) as EventStore, { durable: false, claim: (limit: number, now: number, leaseMs: number) => (hold ? Promise.resolve([]) : base.claim(limit, now, leaseMs)) })
    await withTap(
      async (ctx) => {
        await subscribe(ctx, "alice")
        await exec(ctx.url, "todos.add", { text: "a" }, { token: "alice" })
        await until(() => ctx.records.some((r) => r.type === "fanout"))
        await unsubscribe(ctx, "alice")
        hold = false
        await sleep(1_200)
        const cancelled = ctx.records.filter((r) => r.type === "delivery") as Extract<EventObservation, { type: "delivery" }>[]
        assert.deepEqual(types(ctx.records), ["subscription:created", "fanout", "subscription:unsubscribed", "delivery:cancelled"])
        assert.deepEqual([cancelled[0]!.attempt, cancelled[0]!.reason, cancelled[0]!.settled], [0, "unsubscribed", true])
        assert.match(cancelled[0]!.deliveryId, /^dlv_/)
        assert.equal(ctx.host.deliveries.length, 0)
      },
      { store },
    )
  })

  test("claim 됐지만 아직 시도 전인 건은 해제 때 cancelled 가 두 번 나오지 않는다 (정산의 한 번만)", async () => {
    const base = memoryEventStore()
    const batches: number[] = []
    let hold = false
    const store: EventStore = Object.assign(Object.create(base) as EventStore, {
      durable: false,
      claim: async (limit: number, now: number, leaseMs: number) => {
        if (hold) return []
        const leases = await base.claim(limit, now, leaseMs)
        if (leases.length > 0) batches.push(leases.length)
        return leases
      },
    })
    const host = gatedHost()
    let worker: DeliveryWorker | undefined
    await withTap(
      async (ctx) => {
       try {
        await subscribe(ctx, "alice")
        hold = true
        await exec(ctx.url, "todos.add-two", { text: "a" }, { token: "alice" })
        await until(() => ctx.records.filter((r) => r.type === "fanout").length === 2)
        hold = false
        void worker!.tick()
        await until(() => host.arrived.length === 1)
        // 한 배치에 두 건: 첫 건은 callback 응답을 기다리는 중, 둘째는 claim 됐지만 시도 전
        assert.deepEqual(batches, [2])
        await unsubscribe(ctx, "alice")
        host.release()
        await until(() => ctx.records.filter((r) => r.type === "delivery").length >= 2)
        await sleep(100)
        const deliveries = ctx.records.filter((r) => r.type === "delivery") as Extract<EventObservation, { type: "delivery" }>[]
        assert.equal(new Set(deliveries.map((d) => d.deliveryId)).size, deliveries.length, JSON.stringify(deliveries))
        assert.deepEqual(deliveries.map((d) => d.outcome).sort((a, b) => a.localeCompare(b)), ["cancelled", "delivered"])
        assert.equal(deliveries.find((d) => d.outcome === "cancelled")!.reason, "unsubscribed")
       } finally {
        host.release()
       }
      },
      { store, host, runtime: { worker: (w) => void (worker = w) } },
    )
  })

  test("레코드에 payload · secret · callback URL · 서명이 없다", async () => {
    await withTap(async (ctx) => {
      ctx.host.state.status = 503
      await subscribe(ctx, "alice")
      await exec(ctx.url, "todos.add", { text: "very private text" }, { token: "alice" })
      await until(() => ctx.records.some((r) => r.type === "delivery"))
      await unsubscribe(ctx, "alice")
      const text = JSON.stringify(ctx.records)
      assert.ok(ctx.records.length >= 5)
      for (const forbidden of ["very private text", ctx.secret, ctx.secret.slice(6), HOST, "https://", "webhook-signature", "payload"]) {
        assert.ok(!text.includes(forbidden), `record leaks ${forbidden}: ${text}`)
      }
    })
  })
})

/* ---------------------------------------------------------------- 2. 관측은 동작을 바꾸지 않는다 */

describe("이벤트 tap: tap 유무와 무관하게 같다", () => {
  /** span (이름 · 속성) 을 모으는 가짜 otel */
  function fakeOtel() {
    const spans: { name: string; attributes: Record<string, string> }[] = []
    const otel = {
      trace: {
        getTracer: () => ({
          startActiveSpan: (name: string, options: { attributes: Record<string, string> }, _context: unknown, fn: (span: unknown) => unknown) => {
            const span = { name, attributes: { ...options.attributes } }
            spans.push(span)
            return fn({ setAttribute: (k: string, v: string) => void (span.attributes[k] = v), setStatus() {}, recordException() {}, end() {} })
          },
        }),
      },
      context: { active: () => ({}) },
      propagation: { extract: (c: unknown) => c },
      SpanStatusCode: { ERROR: 2 },
    }
    return { otel, spans }
  }

  async function flow(options: Parameters<typeof withTap>[1]): Promise<unknown> {
    let outcome: unknown
    const { otel, spans } = fakeOtel()
    const sink: AuditEvent[] = []
    await withTap(
      async (ctx) => {
        const sub = await subscribe(ctx, "alice")
        const added = await exec(ctx.url, "todos.add", { text: "same" }, { token: "alice" })
        await until(() => ctx.host.deliveries.length === 1)
        await sleep(30)
        await unsubscribe(ctx, "alice")
        // 이벤트 · 전달 id 는 실행마다 다르다: 값 대신 존재만
        const eventSpans = spans
          .filter((s) => s.name.startsWith("mext.event."))
          .map((s) => ({ name: s.name, attributes: Object.fromEntries(Object.entries(s.attributes).map(([k, v]) => [k, k.endsWith(".id") ? "<id>" : v])) }))
        const audit = sink.map(({ at: _at, durationMs: _d, traceId: _t, spanId: _s, ...rest }) => rest)
        outcome = { id: sub.id, added: added.structuredContent, deliveries: ctx.host.deliveries.length, eventSpans, audit }
      },
      { ...options, http: { instrumentation: { otel: otel as never }, audit: { sink: (event: AuditEvent) => void sink.push(event) } } },
    )
    return outcome
  }

  test("응답 · 전달 수 · span (이름 · 속성) · 프로젝트 audit sink 이벤트가 같다. observe 가 던져도 · 끝나지 않아도 영향 없다", async () => {
    const plain = (await flow({ observe: false })) as { eventSpans: unknown[]; audit: unknown[] }
    assert.deepEqual(plain.eventSpans.map((s) => (s as { name: string }).name).sort(), ["mext.event.delivery", "mext.event.fanout"])
    assert.ok(plain.audit.length > 0)
    assert.deepEqual(await flow({}), plain)
    assert.deepEqual(await flow({ observe: () => { throw new Error("tap is broken") } }), plain)
    assert.deepEqual(await flow({ observe: () => void new Promise(() => {}) }), plain)
  })
})

/* ---------------------------------------------------------------- 3. 감독 프로세스 endpoint (hub) */

describe("이벤트 tap: endpoint 보호 · 형식 · 이어 받기", () => {
  async function withEndpoint(run: (url: string, hub: ReturnType<typeof createDevEventsHub>) => Promise<void>): Promise<void> {
    const hub = createDevEventsHub(TOKEN)
    const server: Server = createServer((req, res) => void (hub.handle(req, res) || (res.statusCode = 404, res.end())))
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}${DEV_EVENTS_PATH}`, hub)
    } finally {
      hub.close()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
  const record = (n: number): EventObservation => ({ type: "fanout", at: n, eventId: `e${n}`, name: "todo.created", candidates: 1, targets: 1, filtered: 0 })
  const bearer = { Authorization: `Bearer ${TOKEN}` }

  async function read(url: string, headers: Record<string, string>, count: number): Promise<DevEventsLine[]> {
    const controller = new AbortController()
    const response = await fetch(url, { headers, signal: controller.signal })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("content-type"), "application/x-ndjson")
    const lines: DevEventsLine[] = []
    let buffer = ""
    const decoder = new TextDecoder()
    const timer = setTimeout(() => controller.abort(), 5_000)
    try {
      for await (const chunk of response.body!) {
        buffer += decoder.decode(chunk as Uint8Array, { stream: true })
        let i: number
        while ((i = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, i)
          buffer = buffer.slice(i + 1)
          if (line !== "") lines.push(JSON.parse(line) as DevEventsLine)
        }
        if (lines.length >= count) break
      }
    } catch {
      // 상한 시간 · 닫힘
    } finally {
      clearTimeout(timer)
      controller.abort()
    }
    return lines
  }

  test("토큰 없음 · 다름 = 403, 비 loopback Origin = 403, GET 외 = 405", async () => {
    await withEndpoint(async (url) => {
      const status = async (init: RequestInit): Promise<[number, string]> => {
        const r = await fetch(url, init)
        return [r.status, await r.text()]
      }
      assert.deepEqual(await status({}), [403, '{"error":"Forbidden."}\n'])
      assert.equal((await status({ headers: { Authorization: "Bearer wrong" } }))[0], 403)
      assert.equal((await status({ headers: { ...bearer, Origin: "https://evil.example" } }))[0], 403)
      assert.equal((await status({ method: "POST", headers: bearer }))[0], 405)
      assert.equal((await fetch(url, { headers: { ...bearer, Origin: "http://localhost:4747" }, signal: AbortSignal.timeout(300) }).then((r) => r.status)), 200)
    })
  })

  test("{ seq, record } NDJSON: 보관분 뒤 새 레코드. ?after 로 이어 받기. 최근 200건만", async () => {
    await withEndpoint(async (url, hub) => {
      hub.push(record(1))
      hub.push(record(2))
      const live = read(url, bearer, 3)
      await sleep(50)
      hub.push(record(3))
      assert.deepEqual((await live).map((l) => [l.seq, (l.record as { eventId: string }).eventId]), [[1, "e1"], [2, "e2"], [3, "e3"]])
      assert.deepEqual((await read(`${url}?after=2`, bearer, 1)).map((l) => l.seq), [3])
      for (let n = 4; n <= DEV_EVENTS_LIMIT + 10; n++) hub.push(record(n))
      const kept = await read(url, bearer, DEV_EVENTS_LIMIT)
      assert.equal(kept.length, DEV_EVENTS_LIMIT)
      assert.deepEqual([kept[0]!.seq, kept.at(-1)!.seq], [11, DEV_EVENTS_LIMIT + 10])
    })
  })

  test("감사 endpoint 와 경로가 다르다. 다른 경로 = 이 hub 가 처리하지 않는다", async () => {
    await withEndpoint(async (url) => {
      assert.equal((await fetch(url.replace("/events", "/audit"), { headers: bearer })).status, 404)
    })
  })
})

/* ---------------------------------------------------------------- 4. 실제 mext dev: 자식 → 감독 프로세스 → endpoint */

const tmpRoots: string[] = []
after(async () => {
  for (const dir of tmpRoots) await rm(dir, { recursive: true, force: true })
})

async function devProject(events: boolean): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mext-dev-events-"))
  tmpRoots.push(dir)
  symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "dir")
  const auth = 'auth: () => ({ id: "dev", kind: "token", scopes: ["*"] })'
  if (events) {
    writeFileSync(
      join(dir, "events.ts"),
      'import { z } from "zod"\nimport { defineEvent } from "@obov/mext"\n\nexport const noted = defineEvent({\n  name: "note.added",\n  description: "A note was added",\n  payload: z.object({ text: z.string() }),\n  canReceive: () => true,\n})\n',
    )
    // 공개 IP 리터럴 = 이름 해석 없음. 전달 · 검증 POST 는 tests/support/dev-callback-stub.mjs 가 가로챈다
    writeFileSync(
      join(dir, "mext.config.ts"),
      `import { defineConfig } from "@obov/mext"\nimport { noted } from "./events.ts"\n\nexport default defineConfig({ ${auth}, events: { onerror: () => {}, mcp: { expose: [noted], callbackHosts: ["93.184.216.34"] } } })\n`,
    )
    mkdirSync(join(dir, "commands"))
    writeFileSync(
      join(dir, "commands/note.ts"),
      'import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nimport { noted } from "../events.ts"\n\nexport default defineCommand({ description: "Add a note", input: z.object({ text: z.string() }), events: [noted], execute: ({ text }, ctx) => { ctx.emit("note.added", { text }); return { ok: true } } })\n',
    )
  } else {
    writeFileSync(join(dir, "mext.config.ts"), `import { defineConfig } from "@obov/mext"\n\nexport default defineConfig({ ${auth} })\n`)
    mkdirSync(join(dir, "commands"))
    writeFileSync(join(dir, "commands/ping.ts"), 'import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\n\nexport default defineCommand({ description: "t", input: z.object({}), readOnly: true, execute: () => ({ pong: 1 }) })\n')
  }
  return dir
}

async function startDev(dir: string, env: Record<string, string> = {}): Promise<{ url: string; token: string; log(): string; stop(): Promise<void> }> {
  let stderr = ""
  const proc = spawn(process.execPath, [...process.execArgv.filter((a) => !a.startsWith("--test")), bin, "dev", "--port", "0"], { cwd: dir, env: { ...process.env, ...env } })
  proc.stdout.resume()
  proc.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
  const exited = new Promise<void>((resolve) => proc.on("exit", () => resolve()))
  const end = Date.now() + 20_000
  let url: string | undefined
  while (!(url = /listening on (\S+)/.exec(stderr)?.[1]) || !stderr.includes("mext dev: ready")) {
    if (Date.now() > end) throw new Error(`mext dev did not start\n${stderr}`)
    await sleep(20)
  }
  const token = (JSON.parse(readFileSync(join(dir, ".mext/dev/lock"), "utf8")) as { auditToken: string }).auditToken
  return {
    url,
    token,
    log: () => stderr,
    async stop() {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL")
      await exited
    },
  }
}

async function streamOnce(url: string, token: string, ms: number): Promise<{ status: number; lines: DevEventsLine[] }> {
  const controller = new AbortController()
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal })
  const lines: DevEventsLine[] = []
  let buffer = ""
  const timer = setTimeout(() => controller.abort(), ms)
  try {
    for await (const chunk of response.body!) {
      buffer += Buffer.from(chunk as Uint8Array).toString("utf8")
      let i: number
      while ((i = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, i)
        buffer = buffer.slice(i + 1)
        if (line !== "") lines.push(JSON.parse(line) as DevEventsLine)
      }
      if (lines.length >= 3) break
    }
  } catch {
    // 상한 시간 뒤 닫는다
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
  return { status: response.status, lines }
}

describe("이벤트 tap (mext dev): 자식 → 감독 프로세스 → endpoint", () => {
  test("events.mcp 프로젝트: 구독 · 발행 = subscription · fanout · delivery 가 endpoint 에 순서대로. 토큰 보호", { timeout: 60_000 }, async () => {
    const dir = await devProject(true)
    const stub = join(repo, "tests/support/dev-callback-stub.mjs")
    // 서버 자식에 callback 스텁을 싣는다: node = NODE_OPTIONS --import, bun = BUN_OPTIONS --preload (자식도 같은 런타임)
    const env: Record<string, string> = process.versions.bun
      ? { BUN_OPTIONS: `${process.env.BUN_OPTIONS ?? ""} --preload ${stub}`.trim() }
      : { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${stub}`.trim() }
    const dev = await startDev(dir, env)
    try {
      const endpoint = new URL(DEV_EVENTS_PATH, dev.url).href
      assert.equal((await fetch(endpoint)).status, 403)
      assert.equal((await fetch(endpoint, { method: "POST", headers: { Authorization: `Bearer ${dev.token}` } })).status, 405)
      const subscribed = await readRpc(
        await rpc(dev.url, "events/subscribe", { name: "note.added", arguments: {}, delivery: { mode: "webhook", url: "https://93.184.216.34/hook", secret: secret() }, cursor: null }, { headers: { "Mcp-Name": "note.added", Authorization: "Bearer dev" } }),
      )
      assert.equal(subscribed.error, undefined, JSON.stringify(subscribed))
      assert.equal((await exec(dev.url, "note", { text: "hello" }, { token: "dev" })).isError, undefined)
      const { status, lines } = await streamOnce(endpoint, dev.token, 5_000)
      assert.equal(status, 200)
      assert.deepEqual(lines.map((l) => [l.seq, l.record.type]), [[1, "subscription"], [2, "fanout"], [3, "delivery"]])
      const delivery = lines[2]!.record as Extract<EventObservation, { type: "delivery" }>
      assert.deepEqual([delivery.outcome, delivery.status], ["delivered", 204])
      assert.ok(!JSON.stringify(lines).includes("hello"))
      // ?after 로 이어 받기
      assert.deepEqual((await streamOnce(`${endpoint}?after=2`, dev.token, 1_000)).lines.map((l) => l.seq), [3])
      // 자식 교체 (파일 변경) 뒤에도 보관분이 남고 seq 가 이어진다
      writeFileSync(join(dir, "commands/note.ts"), `${readFileSync(join(dir, "commands/note.ts"), "utf8")}\n// touched\n`)
      await until(() => dev.log().includes("mext dev: reloaded"), 15_000)
      assert.deepEqual((await streamOnce(endpoint, dev.token, 1_000)).lines.map((l) => l.seq), [1, 2, 3])
      // 새 자식 = 새 메모리 store: 다시 구독 · 발행하면 seq 가 4 부터 이어진다
      assert.equal((await readRpc(await rpc(dev.url, "events/subscribe", { name: "note.added", arguments: {}, delivery: { mode: "webhook", url: "https://93.184.216.34/hook", secret: secret() }, cursor: null }, { headers: { "Mcp-Name": "note.added", Authorization: "Bearer dev" } }))).error, undefined)
      assert.equal((await exec(dev.url, "note", { text: "again" }, { token: "dev" })).isError, undefined)
      assert.deepEqual((await streamOnce(`${endpoint}?after=3`, dev.token, 3_000)).lines.map((l) => l.seq), [4, 5, 6])
      // createInspector 가 이 프로젝트의 mext dev 에 자동 연결해 같은 레코드를 받는다
      const events = resolveEvents({ url: dev.url }, dir)
      assert.ok(events.available)
      const inspector = createInspector({ url: dev.url, profiles: parseProfiles({ profiles: { dev: { token: { env: "DEV_EVENTS_TOKEN" } } } }, "inline"), env: { DEV_EVENTS_TOKEN: "dev" }, events: events.source })
      try {
        const seen: EventObservation[] = []
        inspector.subscribe((event) => {
          if (event.type === "events") seen.push(event.record)
        })
        await until(() => inspector.eventObservations().length === 6, 5_000)
        assert.deepEqual(inspector.eventObservations().map((r) => r.type), ["subscription", "fanout", "delivery", "subscription", "fanout", "delivery"])
        assert.equal(seen.length, 6)
      } finally {
        inspector.close()
      }
    } finally {
      await dev.stop()
    }
  })

  test("events.mcp 없는 프로젝트 = 200 빈 스트림", async () => {
    const dir = await devProject(false)
    const dev = await startDev(dir)
    try {
      const endpoint = new URL(DEV_EVENTS_PATH, dev.url).href
      assert.equal((await exec(dev.url, "ping", {}, { token: "dev" })).isError, undefined)
      const { status, lines } = await streamOnce(endpoint, dev.token, 400)
      assert.deepEqual([status, lines], [200, []])
    } finally {
      await dev.stop()
    }
  })
})

