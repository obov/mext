import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { createHmac, randomBytes } from "node:crypto"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { cp, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { loadConfig, loadRegistry, memoryState, runCli, startMcpHttpServer, type CliIo, type McpHttpServer } from "@obov/mext"
import { eventStoreConformance } from "@obov/mext/testing"
import { DEMO_ENV, DEMO_TOKENS } from "../examples/13-events/demo-tokens.ts"
import { orderEvents } from "../examples/13-events/events.ts"
import { lazySqliteEventStore, sqliteEventStore } from "../examples/13-events/sqlite-event-store.ts"
import { errorOf, exec, readRpc, rpc } from "./support/boundary.ts"

// examples/13-events e2e (specs/mext.md §8 · §11.3): 서버 (이 프로세스, 가상 callback 호스트) 와 별도 OS 프로세스 (mext run · 배치 스크립트) 가
// 같은 SQLite 파일을 쓴다. CLI 가 낸 이벤트 · 배치가 요청 밖으로 낸 이벤트를 서버 worker 가 전달 (구독 필터 · 수신권 · 외부 표현) ·
// 서버 재시작 뒤 미전달 이벤트 전달 (durable) · mext test --target openai events 단계 (예제 프로필 2개)

const root = join(import.meta.dirname, "..")
const bin = join(root, "packages/mext/src/cli/bin.ts")
const EXAMPLE = join(root, "examples/13-events")
const HOOKS = "connectors.api.openai.com"

let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-example-events-"))
})
after(() => rmSync(tmp, { recursive: true, force: true }))

/* ---------------------------------------------------------------- 가상 callback 호스트 */

interface Posted {
  path: string
  headers: Record<string, string>
  body: string
  json: Record<string, any>
}

/** 서명 검증 · challenge 응답 수신기. 구독마다 secret 이 다르다 (경로 = 구독 이름) */
function fakeHost() {
  const secrets = new Map<string, string>()
  const deliveries: Posted[] = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]))
    const body = typeof init?.body === "string" ? init.body : ""
    const secret = secrets.get(url.pathname)
    assert.ok(secret !== undefined && verify(secret, headers, body), `unsigned or badly signed request to ${url.pathname}`)
    const json = JSON.parse(body)
    if (json.type === "verification") return Response.json({ challenge: json.challenge })
    deliveries.push({ path: url.pathname, headers, body, json })
    return new Response(null, { status: 204 })
  }
  /** 경로의 수신 (순서대로) */
  const at = (path: string): Posted[] => deliveries.filter((d) => d.path === path)
  return { secrets, deliveries, fetch, at }
}

function verify(secret: string, headers: Record<string, string>, body: string): boolean {
  const key = Buffer.from(secret.slice("whsec_".length), "base64")
  const expected = createHmac("sha256", key).update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`).digest("base64")
  return (headers["webhook-signature"] ?? "").split(" ").includes(`v1,${expected}`)
}

/** 조건이 참이 될 때까지 (다른 프로세스가 쓴 이벤트 = worker 의 1초 주기 확인으로 온다) */
async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 1_500))

/* ---------------------------------------------------------------- 서버 (프로세스 안) · 자식 프로세스 */

/** 예제의 명령어 · 인증 + 공유 SQLite store + 예제의 events 설정 (orderEvents). 가상 호스트 = 주입 fetch */
async function startServer(db: string, host: ReturnType<typeof fakeHost>): Promise<McpHttpServer & { store: ReturnType<typeof sqliteEventStore> }> {
  const config = await loadConfig(EXAMPLE)
  const store = sqliteEventStore(db)
  const server = await startMcpHttpServer({
    registry: await loadRegistry(join(EXAMPLE, "commands")),
    auth: config.auth!,
    state: memoryState(),
    name: "orders",
    events: { store, mcp: orderEvents({ ORDERS_CALLBACK_HOSTS: HOOKS }), onerror: (error) => void process.stderr.write(`events: ${String(error)}\n`) },
    eventsRuntime: { fetch: host.fetch, resolve: async () => ["93.184.216.34"] },
    server: { port: 0 },
  })
  return Object.assign(server, { store })
}

async function stop(server: McpHttpServer & { store: { close(): void } }): Promise<void> {
  await server.close()
  server.store.close()
}

/** 별도 OS 프로세스 (서버와 같은 DB 파일). 성공 = stdout 반환 */
async function child(args: string[], db: string): Promise<string> {
  const proc: ChildProcessWithoutNullStreams = spawn(process.execPath, args, { cwd: EXAMPLE, env: { ...process.env, ORDERS_EVENTS_DB: db } })
  let stdout = ""
  let stderr = ""
  proc.stdout.on("data", (c) => (stdout += c))
  proc.stderr.on("data", (c) => (stderr += c))
  const code = await new Promise<number | null>((resolve) => proc.on("close", resolve))
  assert.equal(code, 0, `${args.join(" ")}\n${stdout}${stderr}`)
  return stdout
}
const cli = (db: string, ...argv: string[]) => child([bin, "run", ...argv, "--json"], db)
const ship = (db: string) => child([join(EXAMPLE, "scripts/ship-batch.ts")], db)

async function subscribe(url: string, host: ReturnType<typeof fakeHost>, who: keyof typeof DEMO_TOKENS, path: string, event: string, args: Record<string, unknown> = {}) {
  const secret = `whsec_${randomBytes(32).toString("base64")}`
  host.secrets.set(path, secret)
  const response = await readRpc(
    await rpc(url, "events/subscribe", { name: event, arguments: args, delivery: { mode: "webhook", url: `https://${HOOKS}${path}`, secret }, cursor: null }, { token: DEMO_TOKENS[who], headers: { "Mcp-Name": event } }),
  )
  return response
}

/* ---------------------------------------------------------------- 시험 */

describe("examples/13-events: 별도 프로세스가 낸 이벤트를 서버 worker 가 전달", () => {
  let dir: string
  let db: string
  let host: ReturnType<typeof fakeHost>
  let server: Awaited<ReturnType<typeof startServer>>
  before(async () => {
    dir = mkdtempSync(join(tmp, "run-"))
    db = join(dir, "orders-events.db")
    host = fakeHost()
    server = await startServer(db, host)
  })
  after(() => stop(server))

  test("events/list: 두 이벤트 · 외부 표현 (customer · note 는 payloadSchema 에 없다) · viewer (scopes 없음) 구독 = 거부", async () => {
    const list = await readRpc(await rpc(server.url, "events/list", {}, { token: DEMO_TOKENS.ada }))
    assert.deepEqual(list.result.events.map((e: { name: string }) => e.name).sort(), ["order.paid", "order.shipped"])
    const paid = list.result.events.find((e: { name: string }) => e.name === "order.paid")
    assert.deepEqual(Object.keys(paid.payloadSchema.properties).sort(), ["currency", "orderId", "total"])
    assert.deepEqual(Object.keys(paid.inputSchema.properties).sort(), ["currency", "minTotal"])
    const denied = await subscribe(server.url, host, "viewer", "/viewer", "order.paid")
    assert.ok(denied.error, "viewer must not subscribe")
  })

  test("mext run (CLI 프로세스) 의 order.paid = 서명된 요청으로 ada 에게. data = 외부 표현, bob 에게는 가지 않는다 (canReceive), 필터 불일치 구독도 없다", async () => {
    const ada = await subscribe(server.url, host, "ada", "/ada-paid", "order.paid")
    assert.equal(ada.error, undefined, JSON.stringify(ada))
    assert.equal((await subscribe(server.url, host, "bob", "/bob-paid", "order.paid")).error, undefined)
    assert.equal((await subscribe(server.url, host, "ada", "/ada-eur", "order.paid", { currency: "EUR" })).error, undefined)
    assert.equal((await subscribe(server.url, host, "ada", "/ada-big", "order.paid", { minTotal: 10_000 })).error, undefined)

    const out = JSON.parse(await cli(db, "orders", "pay", "o-1", "4200", "--customer", "ada", "--note", "internal only"))
    assert.deepEqual(out, { orderId: "o-1", customer: "ada", total: 4200, currency: "USD", paid: true })
    await until(() => host.at("/ada-paid").length === 1)
    await settle()
    const [delivery] = host.at("/ada-paid")
    assert.deepEqual(delivery!.json.data, { orderId: "o-1", total: 4200, currency: "USD" })
    assert.equal(delivery!.json.name, "order.paid")
    assert.equal(delivery!.headers["webhook-id"], delivery!.json.eventId)
    assert.doesNotMatch(delivery!.body, /internal only|"customer"/)
    // bob (남의 주문) · EUR 필터 · minTotal 필터 = 받지 않는다
    for (const path of ["/bob-paid", "/ada-eur", "/ada-big"]) assert.equal(host.at(path).length, 0, path)
    // 다른 고객의 주문을 대신 낼 수 있는 건 orders:admin 뿐 (HTTP, ada 토큰)
    const forbidden = await exec(server.url, "orders.pay", { orderId: "o-9", total: 100, customer: "bob" }, { token: DEMO_TOKENS.ada })
    assert.equal(errorOf(forbidden).code, "FORBIDDEN")
  })

  test("배치 (요청 밖 발행): 구독 필터에 맞고 canReceive 인 구독에만. 같은 배치 재실행 = duplicate (전달 없음)", async () => {
    await subscribe(server.url, host, "ada", "/ada-dhl", "order.shipped", { carrier: "dhl" })
    await subscribe(server.url, host, "ada", "/ada-ups", "order.shipped", { carrier: "ups" })
    await subscribe(server.url, host, "bob", "/bob-ups", "order.shipped", { carrier: "ups" })
    await subscribe(server.url, host, "ops", "/ops-all", "order.shipped")

    const first = JSON.parse(await ship(db))
    assert.deepEqual(first.map((r: { status: string }) => r.status), ["appended", "appended", "appended"])
    await until(() => host.at("/ops-all").length === 3 && host.at("/ada-dhl").length === 1 && host.at("/ada-ups").length === 1 && host.at("/bob-ups").length === 1)
    await settle()
    const orders = (path: string) => host.at(path).map((d) => d.json.data.orderId)
    assert.deepEqual(orders("/ada-dhl"), ["o-100"])
    // ada · ups: o-101 (bob 의 주문) 은 필터에 맞아도 canReceive = false
    assert.deepEqual(orders("/ada-ups"), ["o-102"])
    assert.deepEqual(orders("/bob-ups"), ["o-101"])
    assert.deepEqual(orders("/ops-all").sort((a, b) => a.localeCompare(b)), ["o-100", "o-101", "o-102"])
    assert.deepEqual(host.at("/ada-dhl")[0]!.json.data, { orderId: "o-100", carrier: "dhl", trackingNo: "DHL-100" })

    const again = JSON.parse(await ship(db))
    assert.deepEqual(again.map((r: { status: string }) => r.status), ["duplicate", "duplicate", "duplicate"])
    const before = host.deliveries.length
    await settle()
    assert.equal(host.deliveries.length, before)
  })
})

describe("examples/13-events: 서버 재시작 뒤 미전달 이벤트 (durable)", () => {
  test("서버가 내려가 있는 동안 CLI 가 낸 이벤트 = 같은 파일을 여는 새 서버가 구독을 이어받아 전달", async () => {
    const dir = mkdtempSync(join(tmp, "restart-"))
    const db = join(dir, "orders-events.db")
    const host = fakeHost()
    const first = await startServer(db, host)
    assert.equal((await subscribe(first.url, host, "ada", "/ada", "order.paid")).error, undefined)
    await stop(first)

    await cli(db, "orders", "pay", "o-7", "700", "--customer", "ada")
    await settle()
    assert.equal(host.at("/ada").length, 0, "no server = nothing delivered yet")

    const second = await startServer(db, host)
    try {
      await until(() => host.at("/ada").length === 1)
      assert.deepEqual(host.at("/ada")[0]!.json.data, { orderId: "o-7", total: 700, currency: "USD" })
    } finally {
      await stop(second)
    }
  })

  test("lazySqliteEventStore: await · Promise.resolve 가 store 를 그대로 돌려주고 (then 없음) 메서드를 부르기 전에는 DB 를 열지 않는다", async () => {
    const path = join(mkdtempSync(join(tmp, "lazy-")), "lazy.db")
    const store = await Promise.resolve(lazySqliteEventStore(path))
    assert.equal(store.durable, true)
    assert.equal(existsSync(path), false)
    assert.equal(await store.getEvent("none"), undefined)
    assert.equal(existsSync(path), true)
  })

  test("예제 store = eventStoreConformance (durable) 통과 · mext.config.ts = ORDERS_EVENTS_DB 의 durable store", async () => {
    const dir = mkdtempSync(join(tmp, "conformance-"))
    const opened: { close(): void }[] = []
    const create = (name?: string) => {
      const store = sqliteEventStore(join(dir, `${name ?? randomBytes(6).toString("hex")}.db`))
      opened.push(store)
      return store
    }
    for (const c of eventStoreConformance(create, { durable: true })) await c.run()
    for (const store of opened) store.close()
    const config = await loadConfig(EXAMPLE)
    assert.equal(config.events?.store?.durable, true)
    assert.deepEqual(config.events?.mcp?.expose.map((d) => d.name), ["order.paid", "order.shipped"])
  })
})

describe("examples/13-events: mext test --target openai (events 단계)", () => {
  let proc: ChildProcessWithoutNullStreams
  let dir: string
  before(async () => {
    dir = join(tmp, "13-events")
    await cp(EXAMPLE, dir, { recursive: true, filter: (src) => !/[/\\](node_modules|\.mext)$/.test(src) })
    await symlink(join(root, "node_modules"), join(dir, "node_modules"), "dir")
    proc = spawn(process.execPath, [...process.execArgv.filter((a) => !a.startsWith("--test")), bin, "dev", "--port", "0"], {
      cwd: dir,
      env: { ...process.env, ORDERS_EVENTS_DB: join(tmp, "dev.db") },
    })
    let stderr = ""
    proc.stderr.setEncoding("utf8")
    await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for mext dev\n${stderr}`)), 20_000)
      proc.stderr.on("data", (chunk: string) => {
        stderr += chunk
        const m = /listening on (\S+)/.exec(stderr)
        if (m) {
          clearTimeout(timer)
          resolve(m[1]!)
        }
      })
    })
  })
  after(() => proc.kill())

  test("events 단계 pass: ada · bob, order.paid = orders.pay 예시. order.shipped = 명령어가 없어 (배치 전용) 안내만", async () => {
    let stdout = ""
    const io: Partial<CliIo> = { cwd: dir, isTTY: false, env: { ...DEMO_ENV }, stdin: Readable.from([]), stdout: { write: (s: string) => (stdout += s) }, stderr: { write: () => true } }
    const code = await runCli(["test", "--target", "openai", "--json", "--no-codex"], io)
    assert.equal(code, 0, stdout)
    const report = JSON.parse(stdout) as { steps: { name: string; status: string; items: { status: string; message: string }[] }[] }
    const events = report.steps.find((s) => s.name === "events")!
    assert.equal(events.status, "pass", JSON.stringify(events))
    assert.deepEqual(events.items.map((i) => i.message), [
      "order.shipped: no command declares it with examples (nothing to trigger)",
      "order.paid: subscribe as ada: challenge answered (signature ok)",
      "order.paid: subscribe as bob: challenge answered (signature ok)",
      'order.paid: orders.pay {"orderId":"o-1","total":4200} as ada: ada received it (signature ok, 2xx)',
      "order.paid: bob did not receive ada's event (canReceive)",
    ])
  })
})
