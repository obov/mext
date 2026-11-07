import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { z } from "zod"
import {
  createMcpFetchHandler,
  createRegistry,
  createResourceSet,
  defineCommand,
  defineResource,
  memoryState,
  RESOURCE_UPDATED_CHANNEL,
  serveMcpStdio,
  startMcpHttpServer,
  unauthenticated,
  withResources,
  type McpHttpServer,
  type MextState,
  type Principal,
  type RouteEntry,
} from "@obov/mext"

// subscriptions/listen (§12.5): ack 범위 (state · subscribe 자원 · scopes · listChanged 제외) ·
// ctx.resourceUpdated (명령어 · route) → notifications/resources/updated (bus · 같은 프로세스) · 종료 · stdio · mext dev 재시작

const VERSION = "2026-07-28"
const META = { "io.modelcontextprotocol/protocolVersion": VERSION, "io.modelcontextprotocol/clientCapabilities": {} }
const SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId"

const touch = defineCommand({
  description: "Mark a resource as updated",
  input: z.object({ uri: z.string() }),
  readOnly: true,
  async execute({ uri }, ctx) {
    await ctx.resourceUpdated(uri)
    return { ok: true }
  },
})

const read = () => "x"
const resources = createResourceSet([
  { resource: defineResource({ uri: "docs://readme", description: "Readme", subscribe: true, read }) },
  { resource: defineResource({ uri: "users://{id}/profile", description: "Profile", subscribe: true, scopes: ["users:read"], read }) },
  { resource: defineResource({ uri: "app://static", description: "Not subscribable", read }) },
])
const registry = withResources(createRegistry({ commands: [{ id: "touch", command: touch }] }), resources)

const PRINCIPALS: Record<string, Principal> = {
  reader: { id: "u_reader", kind: "token", scopes: ["users:read"] },
  plain: { id: "u_plain", kind: "token", scopes: [] },
}
const auth = ({ authorization }: { authorization: string | undefined }): Principal => {
  const principal = PRINCIPALS[authorization?.replace(/^Bearer /, "") ?? ""]
  if (!principal) throw unauthenticated("invalid_token")
  return principal
}

/** route: POST /hooks/updated?uri=… → ctx.resourceUpdated */
const routes: RouteEntry[] = [
  {
    path: "/hooks/updated",
    methods: ["POST"],
    load: async () => ({
      POST: async (request, ctx) => {
        await ctx.resourceUpdated(new URL(request.url).searchParams.get("uri")!)
        return new Response("ok")
      },
    }),
  },
]

let rpcId = 0

function mcpRequest(url: string, method: string, params: Record<string, unknown>, token?: string, signal?: AbortSignal): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": VERSION,
      "Mcp-Method": method,
      ...(method === "tools/call" ? { "Mcp-Name": "execute", "Mcp-Param-Command": "touch" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: { ...params, _meta: META } }),
    ...(signal ? { signal } : {}),
  })
}

type Send = (request: Request) => Promise<Response>

/** SSE 응답의 JSON-RPC 메시지를 차례로. 끝 = undefined */
class SseReader {
  readonly comments: string[] = []
  private buffer = ""
  private readonly queue: any[] = []
  private ended = false
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private readonly decoder = new TextDecoder()
  /** 시간 초과로 버리지 않도록 진행 중 read 를 유지 */
  private pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined

  constructor(response: Response) {
    assert.equal(response.headers.get("content-type"), "text/event-stream")
    this.reader = response.body!.getReader()
  }

  async next(ms = 3_000): Promise<any> {
    const deadline = Date.now() + ms
    while (this.queue.length === 0 && !this.ended) {
      const left = deadline - Date.now()
      if (left <= 0) throw new Error("timeout waiting for an SSE message")
      let timer: NodeJS.Timeout | undefined
      this.pending ??= this.reader.read()
      const chunk = await Promise.race([
        this.pending,
        new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), left))),
      ])
      clearTimeout(timer)
      if (chunk === "timeout") continue
      this.pending = undefined
      if (chunk.done) {
        this.ended = true
        break
      }
      this.buffer += this.decoder.decode(chunk.value, { stream: true })
      let i: number
      while ((i = this.buffer.indexOf("\n\n")) >= 0) {
        const frame = this.buffer.slice(0, i)
        this.buffer = this.buffer.slice(i + 2)
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
        if (data.length > 0) this.queue.push(JSON.parse(data.join("\n")))
        else if (frame.startsWith(":")) this.comments.push(frame)
      }
    }
    return this.queue.shift()
  }

  /** ms 동안 메시지 없음 */
  async none(ms = 200): Promise<void> {
    const message = await this.next(ms).catch(() => undefined)
    assert.equal(message, undefined, `unexpected message ${JSON.stringify(message)}`)
  }

  async cancel(): Promise<void> {
    await this.reader.cancel().catch(() => {})
  }
}

async function listen(send: Send, url: string, notifications: Record<string, unknown>, token?: string): Promise<{ id: number; sse: SseReader }> {
  const request = mcpRequest(url, "subscriptions/listen", { notifications }, token)
  const id = rpcId
  return { id, sse: new SseReader(await send(request)) }
}

async function touchUri(send: Send, url: string, uri: string, token = "plain"): Promise<void> {
  const res = await send(mcpRequest(url, "tools/call", { name: "execute", arguments: { command: "touch", args: { uri } } }, token))
  const body = (await res.json()) as { result: { structuredContent: unknown } }
  assert.deepEqual(body.result.structuredContent, { ok: true })
}

async function capabilities(send: Send, url: string): Promise<any> {
  const res = await send(mcpRequest(url, "server/discover", {}, "plain"))
  return ((await res.json()) as { result: { capabilities: any } }).result.capabilities
}

function assertAck(message: any, id: number, notifications: Record<string, unknown>): void {
  assert.equal(message.method, "notifications/subscriptions/acknowledged")
  assert.deepEqual(message.params.notifications, notifications)
  assert.equal(message.params._meta[SUBSCRIPTION_ID], id)
}

function assertUpdated(message: any, id: number, uri: string): void {
  assert.equal(message.method, "notifications/resources/updated")
  assert.equal(message.params.uri, uri)
  assert.equal(message.params._meta[SUBSCRIPTION_ID], id)
}

function assertComplete(message: any, id: number): void {
  assert.equal(message.id, id)
  assert.equal(message.result.resultType, "complete")
}

const REQUESTED = {
  toolsListChanged: true,
  promptsListChanged: true,
  resourcesListChanged: true,
  resourceSubscriptions: ["docs://readme", "users://usr_1/profile", "app://static", "nope://x", "docs://readme"],
}

describe("subscriptions/listen (HTTP)", () => {
  test("state 없음 = ack 빈 집합 (listChanged · resourceSubscriptions 전부 제외) 후 완료 result, capability subscribe false", async () => {
    const handler = createMcpFetchHandler({ registry, auth })
    const send: Send = (r) => handler.fetch(r)
    const url = "http://127.0.0.1/mcp"
    const { id, sse } = await listen(send, url, REQUESTED, "reader")
    assertAck(await sse.next(), id, {})
    assertComplete(await sse.next(), id)
    assert.equal(await sse.next(), undefined)
    assert.equal((await capabilities(send, url)).resources.subscribe, false)
    // state 없음 = ctx.resourceUpdated no-op (명령어는 성공)
    await touchUri(send, url, "docs://readme")
    await handler.close()
  })

  test("subscribe 자원 없음 = state 가 있어도 capability subscribe false · ack 빈 집합", async () => {
    const plain = withResources(createRegistry({ commands: [{ id: "touch", command: touch }] }), createResourceSet([
      { resource: defineResource({ uri: "app://static", description: "d", read }) },
    ]))
    const handler = createMcpFetchHandler({ registry: plain, auth, state: memoryState() })
    const send: Send = (r) => handler.fetch(r)
    const url = "http://127.0.0.1/mcp"
    assert.equal((await capabilities(send, url)).resources.subscribe, false)
    const { id, sse } = await listen(send, url, { resourceSubscriptions: ["app://static"] }, "reader")
    assertAck(await sse.next(), id, {})
    assertComplete(await sse.next(), id)
    assert.equal(await sse.next(), undefined)
    await handler.close()
  })

  describe("memoryState + subscribe 자원", () => {
    let server: McpHttpServer
    let url: string
    const send: Send = (r) => fetch(r)
    before(async () => {
      server = await startMcpHttpServer({ registry, auth, routes, state: memoryState(), server: { port: 0 } })
      url = server.url
    })
    after(() => server.close())

    test("capability resources { subscribe: true, listChanged: false }", async () => {
      assert.deepEqual((await capabilities(send, url)).resources, { subscribe: true, listChanged: false })
    })

    test("ack = subscribe 자원 (고정 · 템플릿) 만, 중복 제거 · listChanged 제외 → ctx.resourceUpdated 후 알림 수신", async () => {
      const { id, sse } = await listen(send, url, REQUESTED, "reader")
      assertAck(await sse.next(), id, { resourceSubscriptions: ["docs://readme", "users://usr_1/profile"] })
      await touchUri(send, url, "users://usr_1/profile")
      assertUpdated(await sse.next(), id, "users://usr_1/profile")
      // ack 밖 URI = 전달 없음
      await touchUri(send, url, "app://static")
      await touchUri(send, url, "users://usr_2/profile")
      await touchUri(send, url, "docs://readme")
      assertUpdated(await sse.next(), id, "docs://readme")
      await sse.cancel()
    })

    test("scopes 없는 URI 제외", async () => {
      const { id, sse } = await listen(send, url, REQUESTED, "plain")
      assertAck(await sse.next(), id, { resourceSubscriptions: ["docs://readme"] })
      await touchUri(send, url, "users://usr_1/profile")
      await sse.none()
      await sse.cancel()
    })

    test("route ctx.resourceUpdated → 알림", async () => {
      const { id, sse } = await listen(send, url, { resourceSubscriptions: ["docs://readme"] }, "plain")
      assertAck(await sse.next(), id, { resourceSubscriptions: ["docs://readme"] })
      const res = await fetch(new URL("/hooks/updated?uri=docs://readme", url), { method: "POST" })
      assert.equal(await res.text(), "ok")
      assertUpdated(await sse.next(), id, "docs://readme")
      await sse.cancel()
    })

    test("notifications 없음 · 형식 오류 = -32602", async () => {
      const res = await send(mcpRequest(url, "subscriptions/listen", {}, "plain"))
      const body = (await res.json()) as { error: { code: number } }
      assert.equal(body.error.code, -32_602)
    })
  })

  test("서버 종료 = 열린 스트림마다 완료 result 후 닫음", async () => {
    const server = await startMcpHttpServer({ registry, auth, state: memoryState(), server: { port: 0 } })
    const { id, sse } = await listen((r) => fetch(r), server.url, { resourceSubscriptions: ["docs://readme"] }, "plain")
    assertAck(await sse.next(), id, { resourceSubscriptions: ["docs://readme"] })
    await server.close()
    assertComplete(await sse.next(), id)
    assert.equal(await sse.next(), undefined)
  })

  test("closeSubscriptions = 완료 result 후 닫음, 이후 listen 은 계속 받는다", async () => {
    const handler = createMcpFetchHandler({ registry, auth, state: memoryState() })
    const send: Send = (r) => handler.fetch(r)
    const url = "http://127.0.0.1/mcp"
    const first = await listen(send, url, { resourceSubscriptions: ["docs://readme"] }, "plain")
    assertAck(await first.sse.next(), first.id, {resourceSubscriptions: ["docs://readme"]})
    const closing = handler.closeSubscriptions()
    assertComplete(await first.sse.next(), first.id)
    assert.equal(await first.sse.next(), undefined)
    await closing
    const second = await listen(send, url, { resourceSubscriptions: ["docs://readme"] }, "plain")
    assertAck(await second.sse.next(), second.id, { resourceSubscriptions: ["docs://readme"] })
    await touchUri(send, url, "docs://readme")
    assertUpdated(await second.sse.next(), second.id, "docs://readme")
    const closed = handler.close()
    assertComplete(await second.sse.next(), second.id)
    assert.equal(await second.sse.next(), undefined)
    await closed
  })

  test("bus 있음 = 다른 인스턴스의 갱신 수신 (채널 mext:resource-updated), bus 없음 = 같은 프로세스 · 같은 state 만", async () => {
    const shared = memoryState()
    const published: string[] = []
    const bus = {
      publish: async (channel: string, message: string) => {
        published.push(`${channel} ${message}`)
        await shared.bus.publish(channel, message)
      },
      subscribe: (channel: string, onMessage: (message: string) => void) => shared.bus.subscribe(channel, onMessage),
    }
    const url = "http://127.0.0.1/mcp"
    const instance = (state: MextState) => {
      const handler = createMcpFetchHandler({ registry, auth, state })
      return { handler, send: ((r) => handler.fetch(r)) as Send }
    }
    // 인스턴스 2개 (state 객체 별개, store · bus 공유)
    const a = instance({ store: shared.store, bus })
    const b = instance({ store: shared.store, bus })
    const sub = await listen(a.send, url, { resourceSubscriptions: ["docs://readme"] }, "plain")
    assertAck(await sub.sse.next(), sub.id, { resourceSubscriptions: ["docs://readme"] })
    await touchUri(b.send, url, "docs://readme")
    assertUpdated(await sub.sse.next(), sub.id, "docs://readme")
    assert.deepEqual(published, [`${RESOURCE_UPDATED_CHANNEL} {"uri":"docs://readme"}`])
    await sub.sse.cancel()
    await Promise.all([a.handler.close(), b.handler.close()])

    // bus 없음: 다른 state (= 다른 인스턴스) 의 갱신은 오지 않고, 같은 state 의 갱신만
    const storeOnly = { store: shared.store }
    const c = instance(storeOnly)
    const d = instance({ store: shared.store })
    const local = await listen(c.send, url, { resourceSubscriptions: ["docs://readme"] }, "plain")
    assertAck(await local.sse.next(), local.id, { resourceSubscriptions: ["docs://readme"] })
    await touchUri(d.send, url, "docs://readme")
    await local.sse.none()
    const e = instance(storeOnly)
    await touchUri(e.send, url, "docs://readme")
    assertUpdated(await local.sse.next(), local.id, "docs://readme")
    await local.sse.cancel()
    await Promise.all([c.handler.close(), d.handler.close(), e.handler.close()])
  })
})

/* ---------------------------------------------------------------- stdio */

class StdioClient {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  private buffer = ""
  private readonly queue: any[] = []
  private waiter: (() => void) | undefined

  constructor() {
    this.stdout.setEncoding("utf8")
    this.stdout.on("data", (chunk: string) => {
      this.buffer += chunk
      let i: number
      while ((i = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, i)
        this.buffer = this.buffer.slice(i + 1)
        if (line.trim() !== "") this.queue.push(JSON.parse(line))
      }
      this.waiter?.()
    })
  }

  send(message: Record<string, unknown>): void {
    this.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
  }

  request(method: string, params: Record<string, unknown>): number {
    const id = ++rpcId
    this.send({ id, method, params: { ...params, _meta: META } })
    return id
  }

  /** 조건에 맞는 다음 메시지 (다른 메시지는 남겨 둔다) */
  async next(match: (message: any) => boolean = () => true, ms = 3_000): Promise<any> {
    const deadline = Date.now() + ms
    for (;;) {
      const index = this.queue.findIndex(match)
      if (index >= 0) return this.queue.splice(index, 1)[0]
      const left = deadline - Date.now()
      if (left <= 0) throw new Error("timeout waiting for a stdio message")
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left)
        this.waiter = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  }

  async touch(uri: string): Promise<void> {
    const id = this.request("tools/call", { name: "execute", arguments: { command: "touch", args: { uri } } })
    const response = await this.next((m) => m.id === id)
    assert.deepEqual(response.result.structuredContent, { ok: true })
  }
}

describe("subscriptions/listen (stdio)", () => {
  test("ack 범위 · ctx.resourceUpdated → 알림 · notifications/cancelled = 해제 · 종료 = 완료 result", async () => {
    const client = new StdioClient()
    const server = serveMcpStdio({
      registry,
      principal: PRINCIPALS.plain!,
      state: memoryState(),
      stdin: client.stdin,
      stdout: client.stdout,
    })
    const discover = client.request("server/discover", {})
    assert.deepEqual((await client.next((m) => m.id === discover)).result.capabilities.resources, { subscribe: true, listChanged: false })

    const id = client.request("subscriptions/listen", { notifications: REQUESTED })
    assertAck(await client.next((m) => m.method === "notifications/subscriptions/acknowledged"), id, {
      resourceSubscriptions: ["docs://readme"],
    })
    await client.touch("users://usr_1/profile")
    await client.touch("docs://readme")
    const updated = client.next((m) => m.method === "notifications/resources/updated")
    assertUpdated(await updated, id, "docs://readme")

    // 해제 후 = 전달 없음
    client.send({ method: "notifications/cancelled", params: { requestId: id, _meta: META } })
    await client.touch("docs://readme")
    await assert.rejects(client.next((m) => m.method === "notifications/resources/updated", 200), /timeout/)

    // 서버 종료 = 열린 구독의 완료 result
    const open = client.request("subscriptions/listen", { notifications: { resourceSubscriptions: ["docs://readme"] } })
    assertAck(await client.next((m) => m.method === "notifications/subscriptions/acknowledged"), open, {
      resourceSubscriptions: ["docs://readme"],
    })
    const completed = client.next((m) => m.id === open)
    await server.close()
    assertComplete(await completed, open)
  })

  test("state 없음 = ack 빈 집합", async () => {
    const client = new StdioClient()
    const server = serveMcpStdio({ registry, stdin: client.stdin, stdout: client.stdout })
    const id = client.request("subscriptions/listen", { notifications: REQUESTED })
    assertAck(await client.next((m) => m.method === "notifications/subscriptions/acknowledged"), id, {})
    await server.close()
  })
})

/* ---------------------------------------------------------------- mext dev 재시작 (R5) */

const repo = join(import.meta.dirname, "..")
const bin = join(repo, "packages/mext/src/cli/bin.ts")

describe("mext dev 재시작 = 새 자식의 새 state (구독은 유지되지 않는다)", () => {
  let dir: string
  let proc: ChildProcessWithoutNullStreams
  let stderr = ""
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "mext-subs-"))
    symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "dir")
    mkdirSync(join(dir, "commands"))
    mkdirSync(join(dir, "resources"))
    writeFileSync(
      join(dir, "mext.config.ts"),
      'import { defineConfig, memoryState } from "@obov/mext"\nexport default defineConfig({ state: memoryState() })\n',
    )
    writeFileSync(
      join(dir, "resources/readme.ts"),
      'import { defineResource } from "@obov/mext"\nexport default defineResource({ uri: "docs://readme", description: "d", subscribe: true, read: () => "v1" })\n',
    )
    writeFileSync(join(dir, "commands/touch.ts"), touchSource("v1"))
    proc = spawn(process.execPath, [...process.execArgv.filter((a) => !a.startsWith("--test")), bin, "dev", "--port", "0"], { cwd: dir })
    proc.stderr.setEncoding("utf8")
    proc.stderr.on("data", (chunk: string) => (stderr += chunk))
  })
  after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL")
    await rm(dir, { recursive: true, force: true })
  })

  function touchSource(version: string): string {
    return [
      'import { z } from "zod"',
      'import { defineCommand } from "@obov/mext"',
      "export default defineCommand({",
      `  description: "touch ${version}",`,
      "  input: z.object({ uri: z.string() }),",
      "  readOnly: true,",
      "  async execute({ uri }, ctx) { await ctx.resourceUpdated(uri); return { ok: true } },",
      "})",
      "",
    ].join("\n")
  }

  async function until(check: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 20_000
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}\n${stderr}`)
      await new Promise((r) => setTimeout(r, 20))
    }
  }

  test("자식 교체 = 이전 자식의 listen 스트림 완료 result 후 닫힘, 새 listen 은 새 자식에서 동작", async () => {
    await until(() => stderr.includes("mext dev: ready"), "ready")
    const url = /listening on (\S+)/.exec(stderr)![1]!
    const send: Send = (r) => fetch(r)
    const first = await listen(send, url, { resourceSubscriptions: ["docs://readme"] })
    assertAck(await first.sse.next(), first.id, { resourceSubscriptions: ["docs://readme"] })
    await touchUri(send, url, "docs://readme", "")
    assertUpdated(await first.sse.next(), first.id, "docs://readme")

    writeFileSync(join(dir, "commands/touch.ts"), touchSource("v2"))
    assertComplete(await first.sse.next(20_000), first.id)
    assert.equal(await first.sse.next(), undefined)
    await until(() => stderr.includes("mext dev: reloaded"), "reloaded")

    const second = await listen(send, url, { resourceSubscriptions: ["docs://readme"] })
    assertAck(await second.sse.next(), second.id, { resourceSubscriptions: ["docs://readme"] })
    await touchUri(send, url, "docs://readme", "")
    assertUpdated(await second.sse.next(), second.id, "docs://readme")
    await second.sse.cancel()
  })
})
