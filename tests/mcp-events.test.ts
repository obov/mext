import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { createHmac, randomBytes } from "node:crypto"
import { z } from "zod"
import { join } from "node:path"
import { CommandError, createRegistry, defineCommand, loadConfig, loadRegistry, memoryState, unauthenticated, type McpHttpOptions, type MextEvent, type Principal } from "@obov/mext"
import { DEMO_TOKENS } from "../examples/11-todo-app/demo-tokens.ts"
import { todoEvents } from "../examples/11-todo-app/events.ts"
import { describeRequest } from "../examples/11-todo-app/request-log.ts"
import { canonicalJson, isPublicAddress, type McpEventsExperiment } from "../packages/mext/src/mcp/events-wire.ts"
import { errorOf, exec, legacyRpc, readRpc, rpc, withHttp, CLIENT_CAPABILITIES_KEY } from "./support/boundary.ts"

// MCP Events 실험 (specs/mext.md §11.2 'MCP Events 실험', Linear MYA-67 테스트 1 ~ 13).
// 가짜 호스트 = 주입 fetch (callback 수신기: 서명 검증 · challenge 응답) + 주입 resolver (호스트 → IP)

interface Todo {
  id: string
  text: string
  owner: string
}

function project() {
  const todos: Todo[] = []
  const registry = createRegistry({
    commands: [
      {
        id: "todos.add",
        command: defineCommand({
          description: "Add a todo",
          input: z.object({ text: z.string().min(1) }),
          events: { "todo.created": z.object({ id: z.string(), text: z.string() }) },
          execute({ text }, ctx) {
            if (text === "fail") throw new CommandError("REFUSED", "refused")
            const todo = { id: `t-${todos.length + 1}`, text, owner: ctx.principal.id }
            todos.push(todo)
            ctx.emit("todo.created", { id: todo.id, text })
            return { id: todo.id }
          },
        }),
      },
    ],
  })
  return { registry, todos }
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

interface Delivery {
  url: string
  headers: Record<string, string>
  body: string
  json: Record<string, any>
}

/** 가짜 callback 수신기. secrets = 등록된 secret (서명 검증), mode = 응답 방식 */
function fakeHost() {
  const secrets = new Set<string>()
  const deliveries: Delivery[] = []
  const verifications: Delivery[] = []
  const state = { mode: "ok" as "ok" | "wrong-challenge" | "redirect" | "gone" }
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString()
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]))
    const body = typeof init?.body === "string" ? init.body : ""
    assert.equal(init?.redirect, "manual")
    const verifies = [...secrets].some((s) => verify(s, headers, body))
    assert.ok(verifies, `unsigned or badly signed delivery to ${url}`)
    const json = JSON.parse(body)
    const record = { url, headers, body, json }
    if (state.mode === "redirect") return new Response(null, { status: 302, headers: { location: "https://10.0.0.1/" } })
    if (json.type === "verification") {
      verifications.push(record)
      return Response.json({ challenge: state.mode === "wrong-challenge" ? "nope" : json.challenge })
    }
    deliveries.push(record)
    return new Response(null, { status: state.mode === "gone" ? 410 : 204 })
  }
  return { secrets, deliveries, verifications, state, fetch }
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

const RESOLVE: Record<string, string[]> = { [HOOKS]: ["93.184.216.34"], [OTHER]: ["10.1.2.3"], "localhost": ["127.0.0.1"] }

function experiment(host: ReturnType<typeof fakeHost>, extra: Partial<McpEventsExperiment> = {}, errors: string[] = []): McpEventsExperiment {
  return {
    events: {
      "todo.created": {
        title: "Todo created",
        description: "Fires when a todo is added to a list you can see",
        arguments: z.object({ keyword: z.string().optional() }),
        match: (args, event) => args.keyword === undefined || (event.payload as { text: string }).text.includes(args.keyword as string),
        // 수신 권한 = 구독자가 그 할 일을 볼 수 있는가 (할 일 소유자 = 추가한 주체)
        canReceive: (event: MextEvent, subscriber: Principal) => event.principal.id === subscriber.id,
      },
    },
    callbackHosts: [HOOKS, OTHER, "localhost"],
    fetch: host.fetch,
    resolve: async (hostname) => RESOLVE[hostname] ?? [],
    onerror: (error) => errors.push(error.message),
    ...extra,
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 30))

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

async function withEvents(run: (ctx: { url: string; host: ReturnType<typeof fakeHost>; todos: Todo[]; errors: string[] }) => Promise<void>, extra: Partial<McpEventsExperiment> = {}) {
  const host = fakeHost()
  const errors: string[] = []
  const { registry, todos } = project()
  const options: McpHttpOptions = { registry, auth, experimentalEvents: experiment(host, extra, errors) }
  await withHttp(options, ({ url }) => run({ url, host, todos, errors }))
}

describe("MCP Events 실험: 발견 · 광고", () => {
  test("1 events/list 에 todo.created · 인자 스키마 · payloadSchema, 광고 = capabilities.events · extensions", async () => {
    await withEvents(async ({ url }) => {
      const list = await events(url, "events/list", {}, { token: "alice" })
      assert.equal(list.error, undefined, JSON.stringify(list))
      const [event] = list.result.events
      assert.equal(event.name, "todo.created")
      assert.equal(event.title, "Todo created")
      assert.deepEqual(event.delivery, ["webhook"])
      assert.equal(event.inputSchema.properties.keyword.type, "string")
      assert.deepEqual(Object.keys(event.payloadSchema.properties).sort(), ["id", "text"])

      const discover = await readRpc(await rpc(url, "server/discover", {}))
      assert.deepEqual(discover.result.capabilities.events, {})
      assert.deepEqual(discover.result.capabilities.extensions["io.modelcontextprotocol/events"], {})

      const init = await readRpc(
        await legacyRpc(url, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } }),
      )
      assert.deepEqual(init.result.capabilities.events, {})
    })
  })

  test("1 실험 설정 없음 = 광고 없음 · events/list = Method not found", async () => {
    const { registry } = project()
    await withHttp({ registry, auth }, async ({ url }) => {
      const discover = await readRpc(await rpc(url, "server/discover", {}))
      assert.equal(discover.result.capabilities.events, undefined)
      assert.equal(discover.result.capabilities.extensions?.["io.modelcontextprotocol/events"], undefined)
      const list = await events(url, "events/list", {}, { token: "alice" })
      assert.equal(list.error.code, -32601)
    })
  })

  test("선언 안 된 이벤트 이름 = 시작 실패", async () => {
    const host = fakeHost()
    const { registry } = project()
    const bad = experiment(host)
    bad.events = { "todo.missing": bad.events["todo.created"]! }
    await assert.rejects(withHttp({ registry, auth, experimentalEvents: bad }, async () => {}), /not declared/)
  })
})

describe("MCP Events 실험: 구독 · 검증", () => {
  test("2 구독 → challenge 검증 성공 · 응답 { id, refreshBefore, cursor null, truncated false }", async () => {
    await withEvents(async ({ url, host }) => {
      const secret = newSecret()
      host.secrets.add(secret)
      const sub = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h/1`, secret), { token: "alice" })
      assert.equal(sub.error, undefined, JSON.stringify(sub))
      assert.match(sub.result.id, /^sub_[0-9a-f]{24}$/)
      assert.ok(Date.parse(sub.result.refreshBefore) > Date.now())
      assert.equal(sub.result.cursor, null)
      assert.equal(sub.result.truncated, false)
      assert.equal(host.verifications.length, 1)
      const [v] = host.verifications
      assert.equal(v!.headers["x-mcp-subscription-id"], sub.result.id)
      assert.match(v!.headers["webhook-id"]!, /^msg_verification_/)
    })
  })

  test("2 위조 challenge 응답 = CallbackEndpointError (openai -32015 · sep -32027) challenge_failed, 구독 안 생김", async () => {
    await withEvents(async ({ url, host, errors }) => {
      const secret = newSecret()
      host.secrets.add(secret)
      host.state.mode = "wrong-challenge"
      const openai = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h/1`, secret), { token: "alice" })
      assert.equal(openai.error.code, -32015)
      assert.equal(openai.error.data.reason, "challenge_failed")
      const sep = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h/1`, secret), { token: "alice", sep: true })
      assert.equal(sep.error.code, -32027)
      host.state.mode = "ok"
      await exec(url, "todos.add", { text: "milk" }, { token: "alice" })
      await tick()
      assert.equal(host.deliveries.length, 0)
      assert.ok(errors.every((e) => !e.includes(secret.slice(6))))
    })
  })

  test("2 http · 사설 IP · allowlist 밖 · 자격 증명 · 잘못된 secret = -32602, 리디렉션 응답 = 검증 실패", async () => {
    await withEvents(async ({ url, host }) => {
      const secret = newSecret()
      host.secrets.add(secret)
      const cases: [string, string, RegExp][] = [
        [`http://${HOOKS}/h`, secret, /https/],
        [`https://${OTHER}/h`, secret, /non-public/],
        ["https://localhost/h", secret, /non-public/],
        ["https://evil.example.net/h", secret, /allowlist/],
        [`https://u:p@${HOOKS}/h`, secret, /credentials/],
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

  test("익명 = Forbidden · 인자 스키마 불일치 = -32602 · 없는 이벤트 = -32023 · webhook 아닌 mode = -32026", async () => {
    await withEvents(async ({ url, host }) => {
      const secret = newSecret()
      host.secrets.add(secret)
      const anon = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, secret))
      assert.equal(anon.error.code, -32024)
      const bad = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, secret, { keyword: 3 }), { token: "alice" })
      assert.equal(bad.error.code, -32602)
      const missing = await events(url, "events/subscribe", { ...subscribeParams(`https://${HOOKS}/h`, secret), name: "todo.gone" }, { token: "alice" })
      assert.equal(missing.error.code, -32023)
      assert.equal(missing.error.data.kind, "event")
      const poll = await events(url, "events/subscribe", { ...subscribeParams(`https://${HOOKS}/h`, secret), delivery: { mode: "poll" } }, { token: "alice" })
      assert.equal(poll.error.code, -32026)
    })
  })
})

describe("MCP Events 실험: 전달", () => {
  test("3 keyword 일치 = 서명된 envelope 1건 (openai webhook-id = eventId) · 불일치 = 0건 · 4 명령 실패 = 미발행", async () => {
    await withEvents(async ({ url, host }) => {
      const secret = newSecret()
      host.secrets.add(secret)
      const sub = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, secret, { keyword: "milk" }), { token: "alice" })
      assert.equal(sub.error, undefined)
      await exec(url, "todos.add", { text: "buy milk" }, { token: "alice" })
      await exec(url, "todos.add", { text: "walk dog" }, { token: "alice" })
      const failed = await exec(url, "todos.add", { text: "fail" }, { token: "alice" })
      assert.equal(errorOf(failed).code, "REFUSED")
      await tick()
      assert.equal(host.deliveries.length, 1)
      const [d] = host.deliveries
      assert.deepEqual(Object.keys(d!.json).sort(), ["cursor", "data", "eventId", "name", "timestamp"])
      assert.equal(d!.json.name, "todo.created")
      assert.deepEqual(d!.json.data, { id: "t-1", text: "buy milk" })
      assert.equal(d!.json.cursor, null)
      assert.equal(d!.headers["webhook-id"], d!.json.eventId)
      assert.equal(d!.headers["x-mcp-subscription-id"], sub.result.id)
      assert.equal(d!.headers["content-type"], "application/json")
    })
  })

  test("sep 프로필 = webhook-id 가 eventId 와 다르다", async () => {
    await withEvents(async ({ url, host }) => {
      const secret = newSecret()
      host.secrets.add(secret)
      await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, secret), { token: "alice", sep: true })
      await exec(url, "todos.add", { text: "x" }, { token: "alice" })
      await tick()
      const [d] = host.deliveries
      assert.match(d!.headers["webhook-id"]!, /^msg_/)
      assert.notEqual(d!.headers["webhook-id"], d!.json.eventId)
    })
  })

  test("5 · 10 같은 키 재구독 = 같은 id · 검증 1회 · deliveryStatus, 이벤트 1건 = 전달 1건", async () => {
    await withEvents(async ({ url, host }) => {
      const secret = newSecret()
      const rotated = newSecret()
      host.secrets.add(secret)
      host.secrets.add(rotated)
      const first = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, secret, { keyword: "a" }), { token: "alice" })
      await exec(url, "todos.add", { text: "a1" }, { token: "alice" })
      // 인자 키 순서 · 공백이 달라도 같은 구독 (canonical JSON)
      const again = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, rotated, { keyword: "a" }, { ttlMs: 120_000 }), { token: "alice" })
      assert.equal(again.result.id, first.result.id)
      assert.equal(again.result.deliveryStatus.active, true)
      assert.equal(again.result.deliveryStatus.lastError, null)
      assert.ok(Date.parse(again.result.refreshBefore) <= Date.now() + 120_000 + 1000)
      assert.equal(host.verifications.length, 1)
      await exec(url, "todos.add", { text: "a2" }, { token: "alice" })
      await tick()
      assert.deepEqual(host.deliveries.map((d) => d.json.data.text), ["a1", "a2"])
      // 갱신 후 전달 = 새 secret 서명
      assert.ok(verify(rotated, host.deliveries[1]!.headers, host.deliveries[1]!.body))
    })
  })

  test("6 · 11 다른 principal 의 해제 · 같은 인자 구독은 원 구독에 영향 없음 (다른 id)", async () => {
    await withEvents(async ({ url, host }) => {
      const secret = newSecret()
      host.secrets.add(secret)
      const params = subscribeParams(`https://${HOOKS}/h`, secret)
      const alice = await events(url, "events/subscribe", params, { token: "alice" })
      const off = await events(url, "events/unsubscribe", { name: "todo.created", arguments: {}, delivery: { mode: "webhook", url: `https://${HOOKS}/h` } }, { token: "bob" })
      assert.equal(off.error, undefined)
      assert.equal(off.result.resultType, "complete")
      const bob = await events(url, "events/subscribe", params, { token: "bob" })
      assert.notEqual(bob.result.id, alice.result.id)
      await exec(url, "todos.add", { text: "mine" }, { token: "alice" })
      await tick()
      assert.equal(host.deliveries.length, 1)
      assert.equal(host.deliveries[0]!.headers["x-mcp-subscription-id"], alice.result.id)
    })
  })

  test("7 해제 후 미전달 · 없는 구독 해제 = openai {} · sep -32023", async () => {
    await withEvents(async ({ url, host }) => {
      const secret = newSecret()
      host.secrets.add(secret)
      await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, secret), { token: "alice" })
      const target = { name: "todo.created", arguments: {}, delivery: { mode: "webhook", url: `https://${HOOKS}/h` } }
      assert.equal((await events(url, "events/unsubscribe", target, { token: "alice" })).result.resultType, "complete")
      await exec(url, "todos.add", { text: "after" }, { token: "alice" })
      await tick()
      assert.equal(host.deliveries.length, 0)
      assert.equal((await events(url, "events/unsubscribe", target, { token: "alice" })).result.resultType, "complete")
      const sep = await events(url, "events/unsubscribe", target, { token: "alice", sep: true })
      assert.equal(sep.error.code, -32023)
      assert.equal(sep.error.data.kind, "subscription")
    })
  })

  test("8 전달 실패 보고 · 오류에 secret 없음 (410 = 실패, 재시도 없음)", async () => {
    await withEvents(async ({ url, host, errors }) => {
      const secret = newSecret()
      host.secrets.add(secret)
      await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, secret), { token: "alice" })
      host.state.mode = "gone"
      await exec(url, "todos.add", { text: "x" }, { token: "alice" })
      await tick()
      assert.equal(host.deliveries.length, 1)
      assert.equal(errors.length, 1)
      assert.match(errors[0]!, /http_4xx 410/)
      for (const e of errors) assert.ok(!e.includes(secret) && !e.includes(secret.slice(6)))
      host.state.mode = "ok"
      const refresh = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, secret), { token: "alice" })
      assert.equal(refresh.result.deliveryStatus.lastError, "http_4xx")
    })
  })

  test("12 만료된 구독 = 미전달 (ttl 하한 이하 요청 = 하한으로 부여)", async () => {
    let clock = Date.now()
    await withEvents(
      async ({ url, host }) => {
        const secret = newSecret()
        host.secrets.add(secret)
        const sub = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, secret, {}, { ttlMs: 1 }), { token: "alice" })
        assert.equal(Date.parse(sub.result.refreshBefore), clock + 1000)
        clock += 1001
        await exec(url, "todos.add", { text: "late" }, { token: "alice" })
        await tick()
        assert.equal(host.deliveries.length, 0)
      },
      { now: () => clock, ttl: { minMs: 1000 } },
    )
  })

  test("13 A 의 todo.created 는 B 의 구독에 가지 않는다 (keyword 가 맞아도)", async () => {
    await withEvents(async ({ url, host }) => {
      const secret = newSecret()
      host.secrets.add(secret)
      await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/b`, secret, { keyword: "milk" }), { token: "bob" })
      await exec(url, "todos.add", { text: "milk" }, { token: "alice" })
      await tick()
      assert.equal(host.deliveries.length, 0)
      await exec(url, "todos.add", { text: "milk" }, { token: "bob" })
      await tick()
      assert.equal(host.deliveries.length, 1)
    })
  })

  test("전달 시점 재확인: 구독 뒤 사설 IP 로 해석되면 보내지 않는다", async () => {
    const table: Record<string, string[]> = { [HOOKS]: ["93.184.216.34"] }
    await withEvents(
      async ({ url, host, errors }) => {
        const secret = newSecret()
        host.secrets.add(secret)
        await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/h`, secret), { token: "alice" })
        table[HOOKS] = ["127.0.0.1"]
        await exec(url, "todos.add", { text: "x" }, { token: "alice" })
        await tick()
        assert.equal(host.deliveries.length, 0)
        assert.match(errors[0]!, /non-public/)
      },
      { resolve: async (h) => table[h] ?? [] },
    )
  })
})

describe("MCP Events 실험: examples/11-todo-app (todoEvents)", () => {
  test("events/list 에 todo.created → 구독 → todos.add → 전달 1건 (다른 사람 추가 · keyword 불일치 = 0건)", async () => {
    const dir = join(import.meta.dirname, "../examples/11-todo-app")
    const config = await loadConfig(dir)
    assert.equal(config.experimental, undefined)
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
    const registry = await loadRegistry(join(dir, "commands"))
    const app = config.app!
    const options: McpHttpOptions = {
      registry,
      app,
      auth: config.auth!,
      state: memoryState(),
      name: "todo",
      experimentalEvents: { ...mcpEvents, fetch: host.fetch, resolve: async () => ["93.184.216.34"] },
    }
    await withHttp(options, async ({ url }) => {
      const list = await events(url, "events/list", {}, { token: DEMO_TOKENS.host })
      assert.deepEqual(list.result.events.map((e: { name: string }) => e.name), ["todo.created"])
      const secret = newSecret()
      host.secrets.add(secret)
      const sub = await events(url, "events/subscribe", subscribeParams(`https://${HOOKS}/todo`, secret, { keyword: "Milk" }), { token: DEMO_TOKENS.host })
      assert.equal(sub.error, undefined, JSON.stringify(sub))
      await exec(url, "todos.add", { text: "buy milk" }, { token: DEMO_TOKENS.host })
      await exec(url, "todos.add", { text: "walk dog" }, { token: DEMO_TOKENS.host })
      await exec(url, "todos.add", { text: "milk for ada" }, { token: DEMO_TOKENS.other })
      await tick()
      assert.equal(host.deliveries.length, 1)
      assert.equal(host.deliveries[0]!.json.data.text, "buy milk")
    })
  })
})

describe("MCP Events 실험: 도우미", () => {
  test("canonicalJson = 키 순서 무관", () => {
    assert.equal(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } }), canonicalJson({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }))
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
