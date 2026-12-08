import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { createHmac, randomBytes } from "node:crypto"
import { z } from "zod"
import { createServer } from "node:http"
import { join } from "node:path"
import {
  CommandError,
  createPublisher,
  createRegistry,
  defineCommand,
  defineEvent,
  loadConfig,
  loadRegistry,
  memoryState,
  unauthenticated,
  type EventsConfig,
  type McpEventsConfig,
  type McpHttpOptions,
  type Principal,
} from "@obov/mext"
import { memoryEventStore, type EventStore, type StoredEvent } from "@obov/mext/testing"
import { DEMO_TOKENS } from "../examples/11-todo-app/demo-tokens.ts"
import { todoEvents } from "../examples/11-todo-app/events.ts"
import { describeRequest } from "../examples/11-todo-app/request-log.ts"
import { eventsConfigProblem, mcpEventStore } from "../packages/mext/src/events.ts"
import { createCallback, isPublicAddress, pinnedPost } from "../packages/mext/src/events/callback.ts"
import { canonicalJson, eventHash } from "../packages/mext/src/events/hash.ts"
import type { McpEventsRuntime } from "../packages/mext/src/mcp/events.ts"
import { errorOf, exec, legacyRpc, readRpc, rpc, withHttp, CLIENT_CAPABILITIES_KEY } from "./support/boundary.ts"

// MCP Events 어댑터 (specs/mext.md §11.3 '프로토콜' · '권한' · EventStore). 전달 (worker) = 별도 파일
// 가짜 호스트 = 주입 fetch (callback 수신기: 서명 검증 · challenge 응답) + 주입 resolver (호스트 → IP)

const todoCreated = defineEvent({
  name: "todo.created",
  title: "Todo created",
  description: "Fires when a todo is added to a list you can see",
  payload: z.object({ id: z.string(), owner: z.string(), text: z.string() }),
  arguments: z.object({ keyword: z.string().optional() }),
  match: (args, payload) => args.keyword === undefined || payload.text.includes(args.keyword),
  scopes: ["todos:write"],
  // 구독권: 인자 keyword "secret" = 거부, "boom" = 판정 실패
  canSubscribe: (args) => {
    if (args.keyword === "boom") throw new Error("authz backend down")
    return args.keyword !== "secret"
  },
  // 수신권 = 구독자가 그 할 일을 볼 수 있는가 (할 일 소유자 = 추가한 주체)
  canReceive: (payload, subscriber) => payload.owner === subscriber.id,
  external: { schema: z.object({ id: z.string(), text: z.string() }), data: (payload) => ({ id: payload.id, text: payload.text }) },
})
const todoDone = defineEvent({ name: "todo.done", payload: z.object({ id: z.string() }) })

function project() {
  let n = 0
  const registry = createRegistry({
    commands: [
      {
        id: "todos.add",
        command: defineCommand({
          description: "Add a todo",
          input: z.object({ text: z.string().min(1) }),
          events: [todoCreated, todoDone],
          execute({ text }, ctx) {
            if (text === "fail") throw new CommandError("REFUSED", "refused")
            const id = `t-${++n}`
            ctx.emit("todo.created", { id, owner: ctx.principal.id, text })
            ctx.emit("todo.done", { id })
            return { id }
          },
        }),
      },
    ],
  })
  return { registry }
}

const TOKENS: Record<string, Principal> = {
  alice: { id: "alice", kind: "token", scopes: ["todos:write"] },
  bob: { id: "bob", kind: "token", scopes: ["todos:write"] },
  viewer: { id: "viewer", kind: "token", scopes: [] },
}

function auth({ authorization }: { authorization?: string }): Principal {
  if (authorization === undefined) return { id: "anonymous", kind: "anonymous", scopes: [] }
  const principal = TOKENS[authorization.replace(/^Bearer\s+/i, "")]
  if (principal === undefined) throw unauthenticated("invalid_token")
  return principal
}

const HOOKS = "hooks.example.com"
const OTHER = "other.example.com"

interface Posted {
  url: string
  headers: Record<string, string>
  body: string
  json: Record<string, any>
}

/** 가짜 callback 수신기. secrets = 등록된 secret (서명 검증), mode = 응답 방식 */
function fakeHost() {
  const secrets = new Set<string>()
  const verifications: Posted[] = []
  const deliveries: Posted[] = []
  const state = { mode: "ok" as "ok" | "wrong-challenge" | "redirect" }
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString()
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]))
    const body = typeof init?.body === "string" ? init.body : ""
    assert.equal(init?.redirect, "manual")
    assert.ok([...secrets].some((s) => verify(s, headers, body)), `unsigned or badly signed request to ${url}`)
    const json = JSON.parse(body)
    if (state.mode === "redirect") return new Response(null, { status: 302, headers: { location: "https://10.0.0.1/" } })
    if (json.type !== "verification") {
      deliveries.push({ url, headers, body, json })
      return new Response(null, { status: 204 })
    }
    verifications.push({ url, headers, body, json })
    return Response.json({ challenge: state.mode === "wrong-challenge" ? "nope" : json.challenge })
  }
  return { secrets, verifications, deliveries, state, fetch }
}

/** Standard Webhooks 검증 (수신기 쪽) */
function verify(secret: string, headers: Record<string, string>, body: string): boolean {
  const key = Buffer.from(secret.slice("whsec_".length), "base64")
  const expected = createHmac("sha256", key).update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`).digest("base64")
  return (headers["webhook-signature"] ?? "").split(" ").includes(`v1,${expected}`)
}

function newSecret(): string {
  return `whsec_${randomBytes(32).toString("base64")}`
}

const RESOLVE: Record<string, string[]> = { [HOOKS]: ["93.184.216.34"], [OTHER]: ["10.1.2.3"], localhost: ["127.0.0.1"] }

async function events(url: string, method: string, params: Record<string, unknown>, options: { token?: string; sep?: boolean } = {}) {
  const response = await rpc(url, method, params, {
    ...(options.token !== undefined ? { token: options.token } : {}),
    ...(typeof params.name === "string" ? { headers: { "Mcp-Name": params.name } } : {}),
    ...(options.sep ? { meta: { [CLIENT_CAPABILITIES_KEY]: { extensions: { "io.modelcontextprotocol/events": {} } } } } : {}),
  })
  return readRpc(response)
}

function subscribeParams(url: string, secret: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return { name: "todo.created", arguments: args, delivery: { mode: "webhook", url, secret }, cursor: null, ...extra }
}

/** append 를 기록하는 store (worker 가 곧바로 fan-out 하므로 pendingFanouts 대신 이것을 본다) */
function recording(store: EventStore): EventStore & { appended: StoredEvent[] } {
  const appended: StoredEvent[] = []
  return Object.assign(Object.create(store) as EventStore, {
    appended,
    durable: store.durable,
    appendEvent: async (event: StoredEvent, now: number) => {
      const result = await store.appendEvent(event, now)
      if (result === "appended") appended.push(event)
      return result
    },
  })
}

interface Ctx {
  url: string
  host: ReturnType<typeof fakeHost>
  store: EventStore & { appended: StoredEvent[] }
  errors: string[]
  secret: string
}

interface Extra {
  mcp?: Partial<McpEventsConfig>
  store?: EventStore
  runtime?: McpEventsRuntime
  options?: Partial<McpHttpOptions>
}

async function withEvents(run: (ctx: Ctx) => Promise<void>, extra: Extra = {}) {
  const host = fakeHost()
  const errors: string[] = []
  const store = recording(extra.store ?? memoryEventStore())
  const { registry } = project()
  const config: EventsConfig = {
    store,
    onerror: (error) => errors.push(error instanceof Error ? `${error.message}${error.cause instanceof Error ? ` (${error.cause.message})` : ""}` : String(error)),
    mcp: { expose: [todoCreated], callbackHosts: [HOOKS, OTHER, "localhost"], ...extra.mcp },
  }
  const runtime: McpEventsRuntime = { fetch: host.fetch, resolve: async (hostname) => RESOLVE[hostname] ?? [], ...extra.runtime }
  const secret = newSecret()
  host.secrets.add(secret)
  await withHttp({ registry, auth, events: config, eventsRuntime: runtime, ...extra.options }, ({ url }) => run({ url, host, store, errors, secret }))
}

describe("MCP Events: 발견 · 광고", () => {
  test("events/list = expose 만 (title · delivery · inputSchema · payloadSchema = external.schema), 광고 = capabilities.events · extensions", async () => {
    await withEvents(async ({ url }) => {
      const list = await events(url, "events/list", {}, { token: "alice" })
      assert.equal(list.error, undefined, JSON.stringify(list))
      assert.deepEqual(list.result.events.map((e: { name: string }) => e.name), ["todo.created"])
      const [event] = list.result.events
      assert.equal(event.title, "Todo created")
      assert.equal(event.description, "Fires when a todo is added to a list you can see")
      assert.deepEqual(event.delivery, ["webhook"])
      assert.equal(event.inputSchema.properties.keyword.type, "string")
      // 외부 표현: owner 는 밖으로 나가지 않는다
      assert.deepEqual(Object.keys(event.payloadSchema.properties).sort(), ["id", "text"])

      const discover = await readRpc(await rpc(url, "server/discover", {}))
      assert.deepEqual(discover.result.capabilities.events, {})
      assert.deepEqual(discover.result.capabilities.extensions["io.modelcontextprotocol/events"], {})
      const init = await readRpc(await legacyRpc(url, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } }))
      assert.deepEqual(init.result.capabilities.events, {})
    })
  })

  test("events.mcp 없음 = 광고 없음 · events/list = Method not found (sink 만 쓰는 기존 프로젝트 그대로)", async () => {
    const { registry } = project()
    const received: string[] = []
    await withHttp({ registry, auth, events: { sink: (event) => void received.push(event.name) } }, async ({ url }) => {
      const discover = await readRpc(await rpc(url, "server/discover", {}))
      assert.equal(discover.result.capabilities.events, undefined)
      assert.equal(discover.result.capabilities.extensions?.["io.modelcontextprotocol/events"], undefined)
      assert.equal((await events(url, "events/list", {}, { token: "alice" })).error.code, -32601)
      await exec(url, "todos.add", { text: "x" }, { token: "alice" })
      assert.deepEqual(received, ["todo.created", "todo.done"])
    })
  })

  test("명령어가 같은 이름을 다른 payload 로 선언 = 시작 실패", async () => {
    const other = defineEvent({ name: "todo.created", description: "d", payload: z.object({ id: z.number() }), canReceive: () => true })
    const { registry } = project()
    await assert.rejects(withHttp({ registry, auth, events: { mcp: { expose: [other], callbackHosts: [HOOKS] } } }, async () => {}), /payload differs from the schema declared by todos\.add/)
  })
})

describe("MCP Events: 구독 · 검증", () => {
  test("구독 → challenge 검증 → { id, refreshBefore, cursor null, truncated false }, store 에 principal 스냅숏 · 기본 TTL 15분", async () => {
    await withEvents(async ({ url, host, store, secret }) => {
      const before = Date.now()
      const sub = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h/1`, secret), { token: "alice" })
      assert.equal(sub.error, undefined, JSON.stringify(sub))
      assert.match(sub.result.id, /^sub_[0-9a-f]{24}$/)
      const refresh = Date.parse(sub.result.refreshBefore)
      assert.ok(refresh >= before + 900_000 && refresh <= Date.now() + 900_000)
      assert.equal(sub.result.cursor, null)
      assert.equal(sub.result.truncated, false)
      assert.equal(host.verifications.length, 1)
      assert.equal(host.verifications[0]!.headers["x-mcp-subscription-id"], sub.result.id)
      assert.match(host.verifications[0]!.headers["webhook-id"]!, /^msg_verification_/)
      const stored = await store.getSubscription(sub.result.id)
      assert.equal(stored?.owner, "token:alice")
      assert.deepEqual(stored?.principal, TOKENS.alice)
      assert.equal((stored!.delivery as { profile: string }).profile, "openai")
      assert.equal(stored?.expiresAt, refresh)
    })
  })

  test("위조 challenge = CallbackEndpointError (openai -32015 · sep -32027) challenge_failed, 구독 없음 · 오류에 secret 없음", async () => {
    await withEvents(async ({ url, host, store, errors, secret }) => {
      host.state.mode = "wrong-challenge"
      const openai = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h/1`, secret), { token: "alice" })
      assert.equal(openai.error.code, -32015)
      assert.equal(openai.error.data.reason, "challenge_failed")
      const sep = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h/1`, secret), { token: "alice", sep: true })
      assert.equal(sep.error.code, -32027)
      assert.equal(await store.countSubscriptions("token:alice", Date.now()), 0)
      assert.ok(errors.length > 0 && errors.every((e) => !e.includes(secret.slice(6))))
    })
  })

  test("http · 사설 IP · allowlist 밖 · 자격 증명 · fragment · 잘못된 secret = -32602, 리디렉션 응답 = 검증 실패", async () => {
    await withEvents(async ({ url, host, secret }) => {
      const cases: [string, string, RegExp][] = [
        [`http://${HOOKS}/h`, secret, /https/],
        [`https://${OTHER}/h`, secret, /non-public/],
        ["https://localhost/h", secret, /non-public/],
        ["https://evil.example.net/h", secret, /allowlist/],
        [`https://u:p@${HOOKS}/h`, secret, /credentials/],
        [`https://${HOOKS}/h#x`, secret, /fragment/],
        [`https://${HOOKS}/h`, "whsec_c2hvcnQ=", /whsec_/],
      ]
      for (const [callback, s, message] of cases) {
        const res = await events(url, "events/subscribe", subscribeParams(callback, s), { token: "alice" })
        assert.equal(res.error?.code, -32602, `${callback}: ${JSON.stringify(res)}`)
        assert.match(res.error.message, message)
      }
      host.state.mode = "redirect"
      const redirected = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, secret), { token: "alice" })
      assert.equal(redirected.error.code, -32015)
      assert.equal(redirected.error.data.reason, "http_4xx")
      assert.equal(host.verifications.length, 0)
    })
  })

  test("구독권: 익명 · scopes 부족 · canSubscribe false = -32024, canSubscribe throw = -32603 (원인은 onerror 만), 판정 전 검증 POST 없음", async () => {
    await withEvents(async ({ url, host, errors, secret }) => {
      const at = `https://${HOOKS}/h`
      assert.equal((await events(url, "events/subscribe", subscribeParams(at, secret))).error.code, -32024)
      assert.equal((await events(url, "events/subscribe", subscribeParams(at, secret), { token: "viewer" })).error.code, -32024)
      assert.equal((await events(url, "events/subscribe", subscribeParams(at, secret, { keyword: "secret" }), { token: "alice" })).error.code, -32024)
      const boom = await events(url, "events/subscribe", subscribeParams(at, secret, { keyword: "boom" }), { token: "alice" })
      assert.equal(boom.error.code, -32603)
      assert.doesNotMatch(JSON.stringify(boom.error), /authz backend/)
      assert.ok(errors.some((e) => /canSubscribe failed \(authz backend down\)/.test(e)), JSON.stringify(errors))
      assert.equal(host.verifications.length, 0)
    })
  })

  test("인자 스키마 불일치 = -32602 · 없는 이벤트 (expose 밖 포함) = -32023 · webhook 아닌 mode = -32026", async () => {
    await withEvents(async ({ url, secret }) => {
      const at = `https://${HOOKS}/h`
      assert.equal((await events(url, "events/subscribe", subscribeParams(at, secret, { keyword: 3 }), { token: "alice" })).error.code, -32602)
      for (const name of ["todo.gone", "todo.done"]) {
        const missing = await events(url, "events/subscribe", { ...subscribeParams(at, secret), name }, { token: "alice" })
        assert.equal(missing.error.code, -32023, name)
        assert.equal(missing.error.data.kind, "event")
      }
      const poll = await events(url, "events/subscribe", { ...subscribeParams(at, secret), delivery: { mode: "poll" } }, { token: "alice" })
      assert.equal(poll.error.code, -32026)
    })
  })

  test("같은 키 재구독 = 같은 id · refreshed (createdAt 유지) · secret 교체 · 검증 1회", async () => {
    await withEvents(async ({ url, host, store, secret }) => {
      const rotated = newSecret()
      host.secrets.add(rotated)
      const first = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, secret, { keyword: "a" }), { token: "alice" })
      const created = (await store.getSubscription(first.result.id))!.createdAt
      const again = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, rotated, { keyword: "a" }, { ttlMs: 120_000 }), { token: "alice" })
      assert.equal(again.result.id, first.result.id)
      assert.ok(Date.parse(again.result.refreshBefore) <= Date.now() + 120_000)
      assert.equal(host.verifications.length, 1)
      const stored = (await store.getSubscription(first.result.id))!
      assert.equal(stored.createdAt, created)
      assert.equal((stored.delivery as { secret: string }).secret, rotated)
    })
  })

  test("다른 principal = 다른 id (같은 url · 인자). 남의 해제는 원 구독에 영향 없음", async () => {
    await withEvents(async ({ url, store, secret }) => {
      const params = subscribeParams(`https://${HOOKS}/h`, secret)
      const alice = await events(url, "events/subscribe", params, { token: "alice" })
      const off = await events(url, "events/unsubscribe", { name: "todo.created", arguments: {}, delivery: { mode: "webhook", url: `https://${HOOKS}/h` } }, { token: "bob" })
      assert.equal(off.error, undefined)
      const bob = await events(url, "events/subscribe", params, { token: "bob" })
      assert.notEqual(bob.result.id, alice.result.id)
      assert.ok(await store.getSubscription(alice.result.id))
    })
  })

  test("해제 = 구독 삭제 + 대기 Delivery cancelled(unsubscribed). 없는 구독 해제 = openai {} · sep -32023", async () => {
    await withEvents(async ({ url, host, store, secret }) => {
      const sub = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, secret), { token: "alice" })
      const target = { name: "todo.created", arguments: {}, delivery: { mode: "webhook", url: `https://${HOOKS}/h` } }
      assert.equal((await events(url, "events/unsubscribe", target, { token: "alice" })).error, undefined)
      assert.equal(await store.getSubscription(sub.result.id), undefined)
      // 대기 Delivery cancelled = worker 시험 (event-worker.test.ts). 여기서는 해제 뒤 이벤트가 나가지 않음만 본다
      await exec(url, "todos.add", { text: "after" }, { token: "alice" })
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(host.deliveries.length, 0)
      assert.equal((await events(url, "events/unsubscribe", target, { token: "alice" })).error, undefined)
      const sep = await events(url, "events/unsubscribe", target, { token: "alice", sep: true })
      assert.equal(sep.error.code, -32023)
      assert.equal(sep.error.data.kind, "subscription")
    })
  })

  test("TTL: 하한 이하 = 하한 · null (무기한) = 상한 · 생략 = 기본", async () => {
    const clock = 1_800_000_000_000
    await withEvents(
      async ({ url, secret }) => {
        const at = (path: string) => `https://${HOOKS}/${path}`
        const low = await events(url, "events/subscribe", subscribeParams(at("a"), secret, {}, { ttlMs: 1 }), { token: "alice" })
        assert.equal(Date.parse(low.result.refreshBefore), clock + 1000)
        const forever = await events(url, "events/subscribe", subscribeParams(at("b"), secret, {}, { ttlMs: null }), { token: "alice" })
        assert.equal(Date.parse(forever.result.refreshBefore), clock + 5000)
        const plain = await events(url, "events/subscribe", subscribeParams(at("c"), secret), { token: "alice" })
        assert.equal(Date.parse(plain.result.refreshBefore), clock + 2000)
      },
      { mcp: { ttl: { minMs: 1000, defaultMs: 2000, maxMs: 5000 } }, runtime: { now: () => clock } },
    )
  })

  test("검증 캐시 = MextState.store → 다른 서버 인스턴스도 재검증 안 함", async () => {
    const state = memoryState()
    const shared = "whsec_" + Buffer.alloc(32, 7).toString("base64")
    let verifications = 0
    for (let i = 0; i < 2; i++) {
      await withEvents(
        async ({ url, host }) => {
          host.secrets.add(shared)
          const sub = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, shared), { token: "alice" })
          assert.equal(sub.error, undefined, JSON.stringify(sub))
          verifications += host.verifications.length
        },
        { options: { state } },
      )
    }
    assert.equal(verifications, 1)
  })
})

describe("MCP Events: 수집 (persisted)", () => {
  test("성공한 호출 = expose 이벤트만 store 에 (hash = sha256(canonical(name, payload))), 실패한 호출 = 없음", async () => {
    await withEvents(async ({ url, store }) => {
      await exec(url, "todos.add", { text: "milk" }, { token: "alice" })
      assert.equal(errorOf(await exec(url, "todos.add", { text: "fail" }, { token: "alice" })).code, "REFUSED")
      assert.deepEqual(store.appended.map((e) => e.name), ["todo.created"])
      const [event] = store.appended
      assert.match(event!.id, /^evt_/)
      assert.deepEqual(event!.payload, { id: "t-1", owner: "alice", text: "milk" })
      assert.equal(event!.hash, eventHash("todo.created", event!.payload))
      assert.deepEqual(event!.meta, { command: "todos.add" })
    })
  })

  test("store 없음 = 설정 객체당 메모리 store 1개 (어댑터 · 수집 공유)", async () => {
    const { registry } = project()
    const host = fakeHost()
    const secret = newSecret()
    host.secrets.add(secret)
    const config: EventsConfig = { mcp: { expose: [todoCreated], callbackHosts: [HOOKS] } }
    const runtime: McpEventsRuntime = { fetch: host.fetch, resolve: async () => ["93.184.216.34"] }
    await withHttp({ registry, auth, events: config, eventsRuntime: runtime }, async ({ url }) => {
      assert.equal((await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, secret), { token: "alice" })).error, undefined)
      const store = mcpEventStore(config)!
      assert.equal(store.durable, false)
      assert.equal(await store.countSubscriptions("token:alice", Date.now()), 1)
      await exec(url, "todos.add", { text: "x" }, { token: "alice" })
      assert.equal(await store.countSubscriptions("token:alice", Date.now()), 1)
    })
  })

  test("store 실패 = 명령 결과 그대로 · onerror (payload 없음)", async () => {
    const failing: EventStore = { ...memoryEventStore(), appendEvent: async () => Promise.reject(new Error("db down")) }
    await withEvents(
      async ({ url, errors }) => {
        const result = await exec(url, "todos.add", { text: "milk" }, { token: "alice" })
        assert.equal(result.error, undefined, JSON.stringify(result))
        assert.equal(errors.length, 1)
        assert.match(errors[0]!, /was not persisted: db down/)
        assert.doesNotMatch(errors[0]!, /milk/)
      },
      { store: failing },
    )
  })
})

/** 조건이 참이 될 때까지 (worker 는 append 알림 · 주기로 돈다) */
async function until(check: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe("MCP Events: 전달 (HTTP 경로 끝까지)", () => {
  test("구독 → todos.add → 서명된 envelope 1건 (data = external, owner 없음, webhook-id = eventId). keyword 불일치 · 남의 할 일 = 0건", async () => {
    await withEvents(async ({ url, host, secret }) => {
      const sub = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, secret, { keyword: "milk" }), { token: "alice" })
      assert.equal(sub.error, undefined, JSON.stringify(sub))
      await exec(url, "todos.add", { text: "buy milk" }, { token: "alice" })
      await exec(url, "todos.add", { text: "walk dog" }, { token: "alice" })
      await exec(url, "todos.add", { text: "milk for bob" }, { token: "bob" })
      await until(() => host.deliveries.length >= 1)
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(host.deliveries.length, 1)
      const [d] = host.deliveries
      assert.deepEqual(Object.keys(d!.json).sort(), ["cursor", "data", "eventId", "name", "timestamp"])
      assert.deepEqual(d!.json.data, { id: "t-1", text: "buy milk" })
      assert.equal(d!.headers["webhook-id"], d!.json.eventId)
      assert.equal(d!.headers["x-mcp-subscription-id"], sub.result.id)
      assert.ok(verify(secret, d!.headers, d!.body))
    })
  })

  test("요청 밖 발행 (createPublisher(events.store)) = 같은 worker 가 전달", async () => {
    const store = memoryEventStore()
    await withEvents(
      async ({ url, host, secret }) => {
        await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, secret), { token: "alice" })
        const publish = createPublisher(store)
        const result = await publish(todoCreated, { id: "imp-1", owner: "alice", text: "imported" }, { source: "cron:import", id: "import:1" })
        assert.deepEqual(result, { id: "import:1", status: "appended" })
        assert.equal((await publish(todoCreated, { id: "imp-1", owner: "alice", text: "imported" }, { source: "cron:import", id: "import:1" })).status, "duplicate")
        await until(() => host.deliveries.length >= 1)
        assert.equal(host.deliveries[0]!.json.eventId, "import:1")
        assert.deepEqual(host.deliveries[0]!.json.data, { id: "imp-1", text: "imported" })
      },
      { store },
    )
  })
})

describe("MCP Events: 설정 검사", () => {
  test("sink · mcp 둘 다 없음 · expose 비었음 · 정의 아님 · description · canReceive 없음 · ttl 순서 · 모르는 키 = 설정 오류", () => {
    const noReceive = defineEvent({ name: "a.b", description: "x", payload: z.object({}) })
    const noDescription = defineEvent({ name: "a.b", payload: z.object({}), canReceive: () => true })
    const ok = defineEvent({ name: "a.b", description: "x", payload: z.object({}), canReceive: () => true })
    const cases: [unknown, RegExp][] = [
      [{}, /needs sink or mcp/],
      [{ mcp: { expose: [], callbackHosts: [HOOKS] } }, /non-empty array/],
      [{ mcp: { expose: [{ name: "a.b" }], callbackHosts: [HOOKS] } }, /defineEvent results/],
      [{ mcp: { expose: [ok, ok], callbackHosts: [HOOKS] } }, /duplicate/],
      [{ mcp: { expose: [noDescription], callbackHosts: [HOOKS] } }, /needs a description/],
      [{ mcp: { expose: [noReceive], callbackHosts: [HOOKS] } }, /needs canReceive/],
      [{ mcp: { expose: [ok], callbackHosts: [] } }, /callbackHosts/],
      [{ mcp: { expose: [ok], callbackHosts: [HOOKS], ttl: { minMs: 10, defaultMs: 5 } } }, /minMs <= defaultMs/],
      [{ mcp: { expose: [ok], callbackHosts: [HOOKS], retry: { maxAttempts: 0 } } }, /positive integer/],
      [{ mcp: { expose: [ok], callbackHosts: [HOOKS], poll: true } }, /unknown events\.mcp key/],
      [{ store: {}, mcp: { expose: [ok], callbackHosts: [HOOKS] } }, /must be an EventStore/],
    ]
    for (const [value, message] of cases) assert.match(eventsConfigProblem(value) ?? "", message, JSON.stringify(value))
    assert.equal(eventsConfigProblem({ mcp: { expose: [ok], callbackHosts: [HOOKS] }, store: memoryEventStore() }), undefined)
    assert.equal(eventsConfigProblem({ sink: () => {} }), undefined)
  })
})

describe("MCP Events: examples/11-todo-app (todoEvents)", () => {
  test("TODO_EVENTS=1 → events.mcp, 구독 → todos.add → store 에 이벤트 (owner 포함, 외부 스키마에는 없음)", async () => {
    const dir = join(import.meta.dirname, "../examples/11-todo-app")
    const config = await loadConfig(dir)
    assert.equal(config.events, undefined)
    const mcpEvents = todoEvents({ TODO_EVENTS: "1", TODO_EVENT_CALLBACK_HOSTS: ` ${HOOKS} ,` })
    assert.ok(mcpEvents)
    assert.deepEqual(mcpEvents.callbackHosts, [HOOKS])
    assert.equal(mcpEvents.ttl, undefined)
    // 갱신 실측용 TODO_EVENT_TTL_MS = 기본 · 최대. 60000 미만 · 정수 아님 = 기동 오류
    assert.deepEqual(todoEvents({ TODO_EVENTS: "1", TODO_EVENT_CALLBACK_HOSTS: HOOKS, TODO_EVENT_TTL_MS: "180000" })?.ttl, { defaultMs: 180_000, maxMs: 180_000 })
    for (const bad of ["59999", "1.5", "abc", ""]) {
      assert.throws(() => todoEvents({ TODO_EVENTS: "1", TODO_EVENT_CALLBACK_HOSTS: HOOKS, TODO_EVENT_TTL_MS: bad }), /TODO_EVENT_TTL_MS/, bad)
    }
    const host = fakeHost()
    const store = recording(memoryEventStore())
    const registry = await loadRegistry(join(dir, "commands"))
    const options: McpHttpOptions = {
      registry,
      app: config.app!,
      auth: config.auth!,
      state: memoryState(),
      name: "todo",
      events: { store, mcp: mcpEvents },
      eventsRuntime: { fetch: host.fetch, resolve: async () => ["93.184.216.34"] },
    }
    await withHttp(options, async ({ url }) => {
      const list = await events(url, "events/list", {}, { token: DEMO_TOKENS.host })
      assert.deepEqual(list.result.events.map((e: { name: string }) => e.name), ["todo.created"])
      assert.deepEqual(Object.keys(list.result.events[0].payloadSchema.properties).sort(), ["id", "text"])
      const secret = newSecret()
      host.secrets.add(secret)
      const sub = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/todo`, secret, { keyword: "Milk" }), { token: DEMO_TOKENS.host })
      assert.equal(sub.error, undefined, JSON.stringify(sub))
      await exec(url, "todos.add", { text: "buy milk" }, { token: DEMO_TOKENS.host })
      assert.equal((store.appended[0]!.payload as { owner: string }).owner, "demo-host")
      await until(() => host.deliveries.length === 1)
      assert.deepEqual(host.deliveries[0]!.json.data, { id: host.deliveries[0]!.json.data.id, text: "buy milk" })
    })
  })
})

describe("MCP Events: 도우미", () => {
  test("canonicalJson = 키 순서 무관", () => {
    assert.equal(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } }), canonicalJson({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }))
  })

  test("DNS 고정 연결: check 가 검사한 주소로만 연결 (이름 해석 안 함), Host = 원래 호스트. 해석 결과 중 하나라도 사설 = 거부", async () => {
    const seen: { host?: string; body: string }[] = []
    const server = createServer((req, res) => {
      let body = ""
      req.on("data", (c) => (body += c))
      req.on("end", () => {
        seen.push({ ...(req.headers.host !== undefined ? { host: req.headers.host } : {}), body })
        res.writeHead(200, { "content-type": "application/json" }).end('{"challenge":"ok"}')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const port = (server.address() as { port: number }).port
      // 해석되지 않는 이름 (.invalid) 이어도 고정 주소로 연결된다 = 이름 해석을 다시 하지 않는다
      const result = await pinnedPost(new URL(`http://rebind.invalid:${port}/cb`), "127.0.0.1", { "content-type": "application/json" }, '{"a":1}', true)
      assert.deepEqual(result, { status: 200, text: '{"challenge":"ok"}' })
      assert.deepEqual(seen, [{ host: `rebind.invalid:${port}`, body: '{"a":1}' }])
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
    const mixed = createCallback([HOOKS], { resolve: async () => ["93.184.216.34", "10.0.0.1"] })
    assert.deepEqual(await mixed.check(new URL(`https://${HOOKS}/h`)), { problem: "delivery.url resolves to a non-public address" })
    const pinned = createCallback([HOOKS], { resolve: async () => ["93.184.216.34", "93.184.216.35"] })
    assert.deepEqual(await pinned.check(new URL(`https://${HOOKS}/h`)), { address: "93.184.216.34" })
  })

  test("isPublicAddress", () => {
    for (const a of ["93.184.216.34", "8.8.8.8", "2606:4700::1111"]) assert.equal(isPublicAddress(a), true, a)
    for (const a of ["127.0.0.1", "10.0.0.1", "172.16.5.4", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fc00::1", "fe80::1", "::ffff:10.0.0.1", "2001:db8::1"]) {
      assert.equal(isPublicAddress(a), false, a)
    }
  })

  test("요청 기록 프록시 (README L7 실측): 구독 = 이벤트 이름 · 인자 키 · callback 호스트만. secret · 경로 · 인자 값 없음", () => {
    const secret = "whsec_" + randomBytes(32).toString("base64")
    const record = describeRequest({
      jsonrpc: "2.0",
      id: 7,
      method: "events/subscribe",
      params: { name: "todo.created", arguments: { keyword: "Milk" }, delivery: { mode: "webhook", url: "https://hooks.example.com/cb/abc?token=x", secret }, ttlMs: 60000 },
    })
    assert.deepEqual(record, {
      rpc: "events/subscribe",
      id: 7,
      event: "todo.created",
      argumentKeys: ["keyword"],
      delivery: { mode: "webhook", callbackHost: "hooks.example.com", secret: `string(${secret.length})`, keys: ["mode", "secret", "url"] },
      ttlMs: 60000,
    })
    assert.doesNotMatch(JSON.stringify(record), /whsec_|Milk|token=x|\/cb\//)
    assert.deepEqual(describeRequest({ method: "events/unsubscribe", params: { name: "todo.created", delivery: { url: "not a url" } } }).delivery, {
      mode: undefined,
      callbackHost: "string(9)",
      secret: "undefined",
      keys: ["url"],
    })
  })
})
