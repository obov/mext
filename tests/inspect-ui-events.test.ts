import { after, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomBytes } from "node:crypto"
import { runInNewContext } from "node:vm"
import { z } from "zod"
import { createRegistry, defineCommand, defineEvent, type EventsConfig, type Principal } from "@obov/mext"
import { createInspector, eventsChannel, parseProfiles, startUiServer, type EventObservation, type UiServer } from "@obov/mext/inspect"
import { memoryEventStore } from "@obov/mext/testing"
import type { McpEventsRuntime } from "../packages/mext/src/mcp/events.ts"
import { exec, readRpc, rpc, withHttp } from "./support/boundary.ts"

// 웹 UI 이벤트 탭의 서버 쪽 (specs/inspector.md §5 이벤트 탭 · §6.1): /api/deliveries · /api/events · state.events · 토큰 보호.
// 접기 · 필터 함수 = ui.html 의 @fold 구간을 그대로 실행한다. 전달 = 가상 callback

const HOST = "hooks.example.com"
const tmps: string[] = []
after(() => {
  for (const dir of tmps) rmSync(dir, { recursive: true, force: true })
})

const todoCreated = defineEvent({
  name: "todo.created",
  description: "Fires when a todo is added",
  payload: z.object({ id: z.string(), owner: z.string(), text: z.string() }),
  canReceive: (payload, subscriber) => payload.owner === subscriber.id,
})
const registry = () =>
  createRegistry({
    commands: [
      {
        id: "todos.add",
        command: defineCommand({
          description: "Add a todo",
          input: z.object({ text: z.string().min(1) }),
          events: [todoCreated],
          execute: ({ text }, ctx) => (ctx.emit("todo.created", { id: `t-${text}`, owner: ctx.principal.id, text }), { ok: true }),
        }),
      },
    ],
  })
const PRINCIPALS: Record<string, Principal> = { alice: { id: "alice", kind: "token", scopes: ["*"] }, bob: { id: "bob", kind: "token", scopes: ["*"] } }
const auth = ({ authorization }: { authorization?: string }): Principal => PRINCIPALS[(authorization ?? "").replace(/^Bearer\s+/i, "")] ?? { id: "anonymous", kind: "anonymous", scopes: [] }

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition")
    await sleep(10)
  }
}

interface Ctx {
  ui: UiServer
  url: string
  /** 전달 응답 status 를 정한다 (이벤트 text → 시도 순서별 status 목록, 모자라면 204) */
  plan: Map<string, number[]>
  records: EventObservation[]
  get(path: string): Promise<any>
  subscribe(token: string): Promise<void>
}

async function withUi(run: (ctx: Ctx) => Promise<void>, options: { retry?: { maxAttempts: number }; noSource?: boolean; before?: EventObservation[] } = {}): Promise<void> {
  const channel = eventsChannel()
  const records: EventObservation[] = []
  const plan = new Map<string, number[]>()
  const attempts = new Map<string, number>()
  const hostFetch: typeof globalThis.fetch = async (_input, init) => {
    const json = JSON.parse(init?.body as string)
    if (json.type === "verification") return Response.json({ challenge: json.challenge })
    const key = json.data?.text ?? json.eventId
    const n = attempts.get(key) ?? 0
    attempts.set(key, n + 1)
    return new Response(null, { status: plan.get(key)?.[n] ?? 204 })
  }
  const config: EventsConfig = { store: memoryEventStore(), onerror: () => {}, mcp: { expose: [todoCreated], callbackHosts: [HOST], ...(options.retry ? { retry: options.retry } : {}) } }
  const runtime: McpEventsRuntime = {
    fetch: hostFetch,
    resolve: async () => ["93.184.216.34"],
    random: () => 0,
    intervalMs: 20,
    observe: (record) => {
      records.push(record)
      channel.push(record)
    },
  }
  await withHttp({ registry: registry(), auth, events: config, eventsRuntime: runtime }, async ({ url }) => {
    const inspector = createInspector({ url, profiles: parseProfiles({ profiles: { anonymous: {} } }, "inline"), env: {}, ...(options.noSource ? {} : { events: channel }) })
    // UI 서버를 띄우기 전에 Inspector 가 이미 받은 관측 레코드
    for (const record of options.before ?? []) channel.push(record)
    const cwd = mkdtempSync(join(tmpdir(), "mext-inspect-ui-events-"))
    tmps.push(cwd)
    const ui = await startUiServer({ inspector, target: { url, source: "flag" }, cwd, port: 0, ...(options.noSource ? { eventsReason: "remote target" } : {}) })
    const secret = `whsec_${randomBytes(32).toString("base64")}`
    try {
      await run({
        ui,
        url,
        plan,
        records,
        get: async (path) => (await fetch(new URL(path, ui.url), { headers: { "X-Mext-Inspect": ui.token } })).json(),
        async subscribe(token) {
          const res = await readRpc(
            await rpc(url, "events/subscribe", { name: "todo.created", arguments: {}, delivery: { mode: "webhook", url: `https://${HOST}/hook`, secret }, cursor: null }, { token, headers: { "Mcp-Name": "todo.created" } }),
          )
          assert.equal(res.error, undefined, JSON.stringify(res))
        },
      })
    } finally {
      await ui.close()
      inspector.close()
    }
  })
}

type Entry = { seq: number; value: { at: number } }
interface Connection {
  push(entry: Entry): boolean
  loaded(snapshot: Entry[]): boolean
  failed(): boolean
}

/** ui.html 의 접기 · 필터 구간 */
function fold() {
  const html = readFileSync(join(import.meta.dirname, "../packages/mext/src/inspect/ui.html"), "utf8")
  const start = html.indexOf("/* @fold:start")
  const end = html.indexOf("/* @fold:end */")
  assert.ok(start > 0 && end > start)
  const inner = runInNewContext(`${html.slice(start, end)}\n;({ foldEvents, filterEvents, withSeq, seqSync, describeDelivery, describeAttempt, EVENTS_LIMIT })`) as Record<string, (...args: unknown[]) => unknown> & { EVENTS_LIMIT: number }
  // 다른 realm 의 객체 = JSON 을 거쳐 이 realm 의 값으로 (deepEqual 이 prototype 까지 본다)
  const plain = (value: unknown): any => JSON.parse(JSON.stringify(value))
  return {
    foldEvents: (records: EventObservation[], now: number) => plain(inner.foldEvents!(records, now)),
    filterEvents: (fold: unknown, filter: { name: string; outcome: string }) => plain(inner.filterEvents!(fold, filter)),
    withSeq: (list: unknown[], last: number) => plain(inner.withSeq!(list, last)) as Entry[],
    seqSync: () => {
      const sync = inner.seqSync!() as { log: Entry[]; connect(): Connection }
      return { get log() { return plain(sync.log) as Entry[] }, connect: () => sync.connect() }
    },
    describeDelivery: (d: unknown, fmt: (ms: number) => string) => plain(inner.describeDelivery!(d, fmt)) as { cls: string; text: string },
    describeAttempt: (a: unknown, fmt: (ms: number) => string) => plain(inner.describeAttempt!(a, fmt)) as { cls: string; text: string },
    limit: inner.EVENTS_LIMIT,
  }
}

describe("웹 UI 이벤트 탭: API", () => {
  test("구독 1건 · 발행 2건 (2xx 1, 503 → 재시도 → 2xx 1) = /api/deliveries · 접기: 구독 1행 · 전달 2행 (503 건 = 시도 2회, 첫 시도 503 · pending)", async () => {
    await withUi(async (ctx) => {
      assert.deepEqual((await ctx.get("/api/state")).events, { available: true })
      ctx.plan.set("retry", [503, 204])
      await ctx.subscribe("alice")
      await exec(ctx.url, "todos.add", { text: "ok" }, { token: "alice" })
      await exec(ctx.url, "todos.add", { text: "retry" }, { token: "alice" })
      await until(() => ctx.records.filter((r) => r.type === "delivery" && r.outcome === "delivered").length === 2)
      const api = (await ctx.get("/api/deliveries")) as EventObservation[]
      assert.deepEqual(api, ctx.records)
      const view = fold().foldEvents(api, Date.now())
      assert.equal(view.subscriptions.length, 1)
      assert.deepEqual([view.subscriptions[0].state, view.subscriptions[0].principalId, view.subscriptions[0].principalKind, view.subscriptions[0].name], ["active", "alice", "token", "todo.created"])
      assert.equal(view.deliveries.length, 2)
      const retried = view.deliveries.find((d: { attempts: { status?: number }[] }) => d.attempts.some((a) => a.status === 503))
      assert.deepEqual([retried.outcome, retried.tries, retried.status], ["delivered", 2, 204])
      assert.deepEqual(retried.attempts.map((a: EventObservation & { attempt: number }) => [a.attempt, (a as { outcome: string }).outcome, (a as { status?: number }).status]), [[1, "pending", 503], [2, "delivered", 204]])
      assert.equal(retried.name, "todo.created")
      const plain = view.deliveries.find((d: { tries: number }) => d.tries === 1)
      assert.deepEqual([plain.outcome, plain.status], ["delivered", 204])
      assert.deepEqual(view.fanouts.map((f: { candidates: number; targets: number; filtered: number }) => [f.candidates, f.targets, f.filtered]), [[1, 1, 0], [1, 1, 0]])
    })
  })

  test("cancelled(denied) · failed(exhausted) = 이유와 함께. outcome · 이름 필터", async () => {
    await withUi(
      async (ctx) => {
        ctx.plan.set("bad", [503])
        await ctx.subscribe("alice")
        await ctx.subscribe("bob")
        await exec(ctx.url, "todos.add", { text: "bad" }, { token: "alice" })
        await until(() => ctx.records.filter((r) => r.type === "delivery").length === 2)
        const view = fold().foldEvents((await ctx.get("/api/deliveries")) as EventObservation[], Date.now())
        const byOutcome = Object.fromEntries(view.deliveries.map((d: { outcome: string }) => [d.outcome, d]))
        assert.deepEqual([byOutcome.failed.reason, byOutcome.failed.status, byOutcome.failed.tries], ["exhausted", 503, 1])
        assert.deepEqual([byOutcome.cancelled.reason, byOutcome.cancelled.status, byOutcome.cancelled.tries], ["denied", undefined, 1])
        const api = fold()
        assert.deepEqual(api.filterEvents(view, { name: "", outcome: "failed" }).deliveries.map((d: { outcome: string }) => d.outcome), ["failed"])
        assert.equal(api.filterEvents(view, { name: "other.event", outcome: "" }).subscriptions.length, 0)
      },
      { retry: { maxAttempts: 1 } },
    )
  })

  test("접기: attempt 0 cancelled = 시도 0회, 해제 · 410 · 만료 상태, 다시 구독 = 활성", () => {
    const api = fold()
    const sub = (id: string, change: string, expiresAt: number, at: number) => ({ type: "subscription", at, id, name: "todo.created", principalId: "alice", principalKind: "token", createdAt: 1, expiresAt, change })
    const records = [
      sub("s1", "created", 5_000, 1),
      sub("s2", "created", 50_000, 2),
      sub("s2", "unsubscribed", 50_000, 3),
      sub("s3", "created", 50_000, 4),
      sub("s3", "gone", 50_000, 5),
      sub("s4", "created", 50_000, 6),
      sub("s4", "unsubscribed", 50_000, 7),
      sub("s4", "created", 50_000, 8),
      { type: "fanout", at: 9, eventId: "e1", name: "todo.created", candidates: 1, targets: 1, filtered: 0 },
      { type: "delivery", at: 10, eventId: "e1", subscriptionId: "s2", deliveryId: "d1", attempt: 0, outcome: "cancelled", reason: "unsubscribed", settled: true },
    ] as unknown as EventObservation[]
    const view = api.foldEvents(records, 10_000)
    assert.deepEqual(Object.fromEntries(view.subscriptions.map((x: { id: string; state: string }) => [x.id, x.state])), { s1: "expired", s2: "unsubscribed", s3: "gone", s4: "active" })
    assert.deepEqual(view.deliveries.map((d: { tries: number; outcome: string; reason: string; name: string }) => [d.tries, d.outcome, d.reason, d.name]), [[0, "cancelled", "unsubscribed", "todo.created"]])
  })

  test("/api/events 스트림에 { type: events, record } 가 온다. 새 API 도 세션 토큰 필수 (없음 · 다름 = 403)", async () => {
    await withUi(async (ctx) => {
      for (const path of ["/api/deliveries", "/api/events", "/api/state"]) {
        assert.equal((await fetch(new URL(path, ctx.ui.url))).status, 403, path)
        assert.equal((await fetch(new URL(path, ctx.ui.url), { headers: { "X-Mext-Inspect": "wrong" } })).status, 403, path)
      }
      const controller = new AbortController()
      const response = await fetch(new URL("/api/events", ctx.ui.url), { headers: { "X-Mext-Inspect": ctx.ui.token }, signal: controller.signal })
      const reader = response.body!.getReader()
      await ctx.subscribe("alice")
      const decoder = new TextDecoder()
      let text = ""
      const end = Date.now() + 5_000
      while (!/"type":"events"/.test(text) && Date.now() < end) text += decoder.decode((await reader.read()).value, { stream: true })
      controller.abort()
      const line = text.split("\n").map((l) => (l ? JSON.parse(l) : undefined)).find((l) => l?.type === "events")
      assert.deepEqual([line.record.type, line.record.change, line.record.principalId], ["subscription", "created", "alice"])
      assert.ok(!text.includes("whsec_") && !text.includes(HOST))
    })
  })

  test("관측 줄 = { type: events, record, seq } (1부터 증가), GET /api/deliveries 본문 = 관측 레코드 · X-Mext-Events-Seq = 마지막 seq. 스트림을 닫고 발행한 뒤 재조회하면 빠진 레코드가 들어 있다", async () => {
    await withUi(async (ctx) => {
      const deliveries = async () => {
        const response = await fetch(new URL("/api/deliveries", ctx.ui.url), { headers: { "X-Mext-Inspect": ctx.ui.token } })
        return { status: response.status, body: (await response.json()) as EventObservation[], seq: response.headers.get("x-mext-events-seq") }
      }
      const empty = await deliveries()
      assert.deepEqual([empty.status, empty.body, empty.seq], [200, [], "0"])
      const controller = new AbortController()
      const response = await fetch(new URL("/api/events", ctx.ui.url), { headers: { "X-Mext-Inspect": ctx.ui.token }, signal: controller.signal })
      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      const lines: { type: string; record: EventObservation; seq: number }[] = []
      let text = ""
      void (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read()
            if (done) return
            text += decoder.decode(value, { stream: true })
            let i
            while ((i = text.indexOf("\n")) >= 0) {
              const line = text.slice(0, i)
              text = text.slice(i + 1)
              if (line && JSON.parse(line).type === "events") lines.push(JSON.parse(line))
            }
          }
        } catch {
          /* abort */
        }
      })()
      await ctx.subscribe("alice")
      await until(() => ctx.records.length > 0 && lines.length === ctx.records.length)
      assert.deepEqual(lines.map((l) => l.seq), lines.map((_, i) => i + 1))
      assert.deepEqual(lines.map((l) => l.record), ctx.records)
      const open = await deliveries()
      assert.deepEqual([open.body, open.seq], [ctx.records, String(ctx.records.length)])
      // 스트림이 끊긴 사이의 발행: 재조회가 메운다
      controller.abort()
      const seen = ctx.records.length
      await exec(ctx.url, "todos.add", { text: "gap" }, { token: "alice" })
      await until(() => ctx.records.length > seen && ctx.records.some((r) => r.type === "delivery" && r.outcome === "delivered"))
      await sleep(50)
      const after = await deliveries()
      assert.deepEqual([after.body, after.seq], [ctx.records, String(ctx.records.length)])
      assert.ok(after.body.length > seen)
    })
  })

  test("시작 전 Inspector 보관분 (N건) 에 차례로 seq: /api/deliveries 본문 = 보관분 · X-Mext-Events-Seq = N, 그 뒤 새 관측 줄 = N+1", async () => {
    const rec = (n: number): EventObservation => ({ type: "fanout", at: n, eventId: `e${n}`, name: "todo.created", candidates: 1, targets: 1, filtered: 0 }) as EventObservation
    const before = [rec(1), rec(1), rec(2)]
    await withUi(
      async (ctx) => {
        const response = await fetch(new URL("/api/deliveries", ctx.ui.url), { headers: { "X-Mext-Inspect": ctx.ui.token } })
        assert.deepEqual([await response.json(), response.headers.get("x-mext-events-seq")], [before, "3"])
        const controller = new AbortController()
        const stream = await fetch(new URL("/api/events", ctx.ui.url), { headers: { "X-Mext-Inspect": ctx.ui.token }, signal: controller.signal })
        const reader = stream.body!.getReader()
        await ctx.subscribe("alice")
        const decoder = new TextDecoder()
        let text = ""
        const end = Date.now() + 5_000
        while (!/"type":"events"/.test(text) && Date.now() < end) text += decoder.decode((await reader.read()).value, { stream: true })
        controller.abort()
        const line = text.split("\n").map((l) => (l ? JSON.parse(l) : undefined)).find((l) => l?.type === "events")
        assert.equal(line.seq, 4)
      },
      { before },
    )
  })

  test("출처 없음 = state.events { available: false, reason }, /api/deliveries = []", async () => {
    await withUi(
      async (ctx) => {
        assert.deepEqual((await ctx.get("/api/state")).events, { available: false, reason: "remote target" })
        assert.deepEqual(await ctx.get("/api/deliveries"), [])
      },
      { noSource: true },
    )
  })

  test("최종 상태 = 정산된 (settled) 마지막 레코드. settled false = 펼침에만 (시도 수 · 상태에 넣지 않는다). pending 최종 행 문구 · 경고색", () => {
    const api = fold()
    const d = (attempt: number, outcome: string, extra: Record<string, unknown> = {}, at = attempt) => ({ type: "delivery", at, eventId: "e1", subscriptionId: "s1", deliveryId: "d1", attempt, outcome, settled: true, ...extra })
    const fmt = (ms: number) => `@${ms}`
    const records = [
      { type: "fanout", at: 0, eventId: "e1", name: "todo.created", candidates: 1, targets: 1, filtered: 0 },
      d(1, "pending", { status: 503, error: "http_5xx 503", nextAt: 900 }),
      d(2, "delivered", { status: 204 }),
      d(2, "pending", { status: 503, nextAt: 950, settled: false }, 5),
    ] as unknown as EventObservation[]
    const [row] = api.foldEvents(records, 0).deliveries
    assert.deepEqual([row.outcome, row.tries, row.status, row.nextAt], ["delivered", 2, 204, undefined])
    assert.equal(row.attempts.length, 3)
    assert.match(api.describeAttempt(row.attempts[2], fmt).text, /superseded \(lease lost\)/)
    assert.deepEqual(api.describeDelivery(row, fmt), { cls: "ok", text: "2 attempts · status 204" })
    // pending 이 최종 = 경고색 + 재시도 대기 문구 (마지막 status 유지)
    const waiting = api.foldEvents(records.slice(0, 2), 0).deliveries[0]
    assert.deepEqual(api.describeDelivery(waiting, fmt), { cls: "warn", text: "1 attempt · retry pending (attempt 1, next @900) · status 503" })
    assert.equal(api.describeAttempt(waiting.attempts[0], fmt).cls, "warn")
    // failed · cancelled = 오류색 + reason, attempt 0 = 0 attempts
    const failed = api.foldEvents([d(1, "failed", { reason: "exhausted", status: 503 })] as unknown as EventObservation[], 0).deliveries[0]
    assert.deepEqual(api.describeDelivery(failed, fmt), { cls: "bad", text: "1 attempt · exhausted · status 503" })
    const early = api.foldEvents([d(0, "cancelled", { reason: "unsubscribed" })] as unknown as EventObservation[], 0).deliveries[0]
    assert.deepEqual(api.describeDelivery(early, fmt), { cls: "bad", text: "0 attempts · unsubscribed" })
    assert.match(api.describeAttempt(early.attempts[0], fmt).text, /^before the first attempt/)
    // 이름 · outcome 필터
    const view = api.foldEvents(records, 0)
    assert.equal(api.filterEvents(view, { name: "todo.created", outcome: "pending" }).deliveries.length, 0)
    assert.equal(api.filterEvents(view, { name: "todo.created", outcome: "delivered" }).deliveries.length, 1)
  })

  test("seqSync (이벤트 레코드): 초기 연결 · 재연결이 빈 구간을 메우고, 같은 seq 는 1회, 같은 내용 다른 seq 는 모두 유지, 상한 500 은 오래된 것부터 버린다", () => {
    const api = fold()
    const rec = (n: number) => ({ type: "fanout", at: n, eventId: `e${n}`, name: "todo.created", candidates: 1, targets: 1, filtered: 0 })
    const e = (seq: number, at = seq): Entry => ({ seq, value: rec(at) as { at: number } })
    const seqs = (log: Entry[]) => log.map((x) => x.seq)
    // 초기 연결: 보관분 ~ 스트림 사이의 줄 (seq 3 겹침 · 4 새로) 이 한 번씩
    const sync = api.seqSync()
    const first = sync.connect()
    first.push(e(3))
    first.push(e(4))
    first.loaded(api.withSeq([rec(1), rec(2), rec(3)], 3))
    assert.deepEqual(seqs(sync.log), [1, 2, 3, 4])
    // 끊긴 사이 (5 · 6) 는 재연결 보관분이 메운다. 이미 있는 것은 다시 붙지 않는다
    const second = sync.connect()
    second.push(e(6))
    second.loaded(api.withSeq([1, 2, 3, 4, 5, 6].map(rec), 6))
    assert.deepEqual(seqs(sync.log), [1, 2, 3, 4, 5, 6])
    // 내용이 같아도 seq 가 다르면 모두 유지
    second.push(e(7, 1))
    second.push(e(8, 1))
    second.push(e(8, 1))
    assert.deepEqual(sync.log.slice(-2).map((x) => x.value.at), [1, 1])
    assert.deepEqual(seqs(sync.log), [1, 2, 3, 4, 5, 6, 7, 8])
    // 실패 = 재연결 신호
    assert.equal(sync.connect().failed(), true)
    // 상한 500
    const many = api.seqSync()
    const c = many.connect()
    c.loaded(api.withSeq(Array.from({ length: 498 }, (_, i) => rec(i)), 498))
    for (const n of [499, 500, 501, 502]) c.push(e(n))
    assert.deepEqual([api.limit, many.log.length, many.log[0]!.seq, many.log.at(-1)!.seq], [500, 500, 3, 502])
  })
})
