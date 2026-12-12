// MYA-353 자원 갱신 구독 · MCP Events 전달 PoC (researches/workers/subs-events.md). 제품 코드 · 저장소 package.json 은 바꾸지 않는다.
// 실행 (저장소 루트, npm install 뒤): node researches/workers/scripts/subs-events-poc.mjs
//   ONLY=<시나리오 이름 일부 (M0 · M1 · M2 · M3 · M4 · M5 · M6 · R1 · E1)> · KEEP=1 = 임시 폴더 남김 · DEBUG=1 = workerd 출력 전체를 stderr 로
// 1. packages/mext 를 임시 폴더에서 npm pack → 임시 프로젝트 (구독 자원 · touch 명령어 · events.mcp) 에 설치 → mext build
//    MYA-352 fixture (tests/fixtures/workerd/state-object.ts · do-store.ts) 를 그대로 복사해 state.store 로 쓴다
// 2. tests/support/workerd.ts 의 bundleWorker (wrangler 설정) 로 번들 → workerd 실행. 서비스 = isolate (s1 · s2 · r1 · r2 = 같은 코드, 다른 isolate)
// 3. 시나리오
//    M0     mext 그대로, bus 없음 (기준선)
//    M1-M3  mext 그대로 + MextBus = DO 허브 WebSocket (do-bus.ts). s1 의 첫 요청만 다르다 (discover · listen · touch)
//    M6     M2 와 같고 doBus 가 구독 연결을 2초 제한 · 최대 3회 재시도 (bus 쪽 우회 시험)
//    M4-M5  M1 과 같은 구성. 허브를 깨운 뒤 s2 의 첫 요청 (touch · listen) 이 bus 구독을 열고, s2 의 listen A · B 에 다른 isolate · 같은 isolate 발행
//    R1     mext 없음, 같은 허브: listen 요청마다 자기 구독 (ws · poll) 과 mext 허브 모양 (isolate 당 공유 구독, shared-*)
//    E1     Events 전달 부품: mext 의 pinnedPost (node:http(s) + lookup) · fetch (redirect manual · 기본 네트워크 정책) · cloudflare:sockets 주소 연결 · DO alarm · events.mcp 기동
// 출력 = 관찰 요약 (판정은 출력을 읽어서 한다. 시각 · 포트 · 임시 경로 · id 는 싣지 않는다). "workerd:" 줄 = 그 단계 동안 PoC 코드가 찍은 console.log
// 외부 네트워크: E1 의 events/subscribe 1건이 workerd node:dns (DoH, 1.1.1.1) 로 hooks.invalid 를 조회한다. 그 외는 127.0.0.1 만
import { execFile, spawn } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { createServer as createNetServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { bundleWorker, workerdConfig, workerdInfo } from "../../../tests/support/workerd.ts"

const exec = promisify(execFile)
const root = resolve(import.meta.dirname, "../../..")
const { NODE_OPTIONS: _n, BUN_OPTIONS: _b, ...env } = process.env
const run = (cmd, args, cwd) => exec(cmd, args, { cwd, env, maxBuffer: 64 * 1024 * 1024 })
const version = (name) => JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")).version
const TOKEN = "subs-poc-token"
const URI = "docs://readme"
const DATES = [workerdInfo().compatibilityDate, "2025-04-01"]
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/* ---------------------------------------------------------------- 임시 프로젝트 */

const FIXTURE = join(root, "tests/fixtures/workerd")
const FILES = {
  "mext.config.ts": `import { defineConfig, unauthenticated, type MextState } from "@obov/mext"
import { durableObjectStore, type StateNamespace } from "./do-store.ts"
import { doBus } from "./do-bus.ts"
import { docUpdated } from "./events/doc-updated.ts"

// 바인딩 (cloudflare:workers 의 env): MEXT_STATE = MYA-352 DO store, MEXT_HUB = PoC bus 허브, BUS = "do-ws" | "none", BUS_RETRY = "1", EVENTS = "1"
const workers = await import("cloudflare:workers").catch(() => undefined)
const env = (workers?.env ?? {}) as Record<string, any>
const state: MextState | undefined = env.MEXT_STATE
  ? { store: durableObjectStore(env.MEXT_STATE as StateNamespace), ...(env.BUS === "do-ws" ? { bus: doBus(env.MEXT_HUB, env.NAME, env.BUS_RETRY === "1") } : {}) }
  : undefined

export default defineConfig({
  auth({ authorization }) {
    if (authorization !== "Bearer ${TOKEN}") throw unauthenticated("invalid_token")
    return { id: "poc", kind: "token", scopes: [] }
  },
  ...(state ? { state } : {}),
  ...(env.EVENTS === "1" ? { events: { mcp: { expose: [docUpdated], callbackHosts: ["hooks.invalid"] } } } : {}),
})
`,
  // MextBus = DO 허브 (WebSocket Hibernation). subscribe = 이 isolate 에서 허브로 WebSocket 1개 (그 호출의 요청 컨텍스트에서 연다)
  "do-bus.ts": `import type { MextBus } from "@obov/mext"
// retry = bus 쪽 우회 시험 (mext 변경 없음): 구독 연결이 2초 안에 끝나지 않으면 새로 시도 (최대 3회)
export function doBus(namespace: any, name = "?", retry = false): MextBus {
  const log = (m: string) => console.log("poc[" + name + "]: " + m)
  const stub = () => namespace.get(namespace.idFromName("bus"))
  const open = (channel: string): Promise<any> =>
    stub()
      .fetch("http://hub/subscribe?channel=" + encodeURIComponent(channel), { headers: { Upgrade: "websocket" } })
      .catch((error: Error) => {
        log("bus.subscribe 실패 " + error.message)
        throw error
      })
  const withRetry = async (attempt: () => Promise<any>): Promise<any> => {
    for (let i = 1; ; i++) {
      const result = await Promise.race([attempt(), new Promise((done) => setTimeout(() => done(undefined), 2000))])
      if (result !== undefined) return result
      log("bus.subscribe 2초 초과 (" + i + "회)")
      if (i === 3) throw new Error("bus.subscribe timed out")
    }
  }
  return {
    async publish(channel, message) {
      const r = await stub().publish(channel, message)
      log("bus.publish → 허브 소켓 " + r.sockets)
    },
    async subscribe(channel, onMessage) {
      log("bus.subscribe 시작")
      const response = await (retry ? withRetry(() => open(channel)) : open(channel))
      const ws = response.webSocket
      if (!ws) throw new Error("hub did not upgrade: " + response.status)
      ws.accept()
      log("bus.subscribe 완료 (WebSocket accept)")
      ws.addEventListener("close", (e: any) => log("bus WebSocket close " + e.code))
      ws.addEventListener("error", (e: any) => log("bus WebSocket error " + e.message))
      ws.addEventListener("message", (event: MessageEvent) => {
        log("bus 메시지 수신")
        onMessage(String(event.data))
      })
      return async () => {
        log("bus unsubscribe")
        ws.close(1000, "unsubscribe")
      }
    },
  }
}
`,
  "events/doc-updated.ts": `import { z } from "zod"
import { defineEvent } from "@obov/mext"
export const docUpdated = defineEvent({
  name: "doc.updated",
  description: "A doc was updated",
  payload: z.object({ name: z.string() }),
  canReceive: async () => true,
})
`,
  "resources/docs.ts": `import { defineResource } from "@obov/mext"
export default defineResource({
  uri: "docs://{name}",
  description: "Docs",
  subscribe: true,
  list: () => [{ uri: "docs://readme", name: "readme" }],
  read: ({ name }) => "doc " + name,
})
`,
  "commands/touch.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({
  description: "Mark a resource as updated",
  input: z.object({ uri: z.string() }),
  readOnly: true,
  async execute({ uri }, ctx) {
    await ctx.resourceUpdated(uri)
    return { ok: true }
  },
})
`,
  // PoC 허브: WebSocket Hibernation (ctx.acceptWebSocket · getWebSockets(tag)) + 폴링용 seq 로그.
  // seq · 로그는 메모리 (PoC). 실제 구현 = storage 에 두어야 hibernation 뒤에도 남는다
  "hub.ts": `import { DurableObject } from "cloudflare:workers"
export class Hub extends DurableObject {
  seq = 0
  log: { seq: number; channel: string; message: string }[] = []
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === "/subscribe" && request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair()
      const [client, server] = Object.values(pair)
      ;(this.ctx as any).acceptWebSocket(server, [url.searchParams.get("channel") ?? ""])
      return new Response(null, { status: 101, webSocket: client } as ResponseInit)
    }
    return new Response("not found", { status: 404 })
  }
  async publish(channel: string, message: string): Promise<{ seq: number; sockets: number }> {
    const seq = ++this.seq
    this.log.push({ seq, channel, message })
    if (this.log.length > 1000) this.log.shift()
    let sockets = 0
    for (const ws of (this.ctx as any).getWebSockets(channel)) {
      try {
        ws.send(message)
        sockets++
      } catch {}
    }
    return { seq, sockets }
  }
  async poll(channel: string, after: number): Promise<{ seq: number; messages: string[] }> {
    return { seq: this.seq, messages: this.log.filter((e) => e.channel === channel && e.seq > after).map((e) => e.message) }
  }
  async sockets(channel: string): Promise<number> {
    return (this.ctx as any).getWebSockets(channel).length
  }
  webSocketMessage(): void {}
  webSocketClose(ws: WebSocket, code: number): void {
    try { ws.close(code) } catch {}
  }
}

/** 상주 구동 후보: alarm 만으로 주기 실행 (요청 없이). count = alarm 실행 횟수, 5회에서 멈춘다 */
export class Ticker extends DurableObject {
  async start(intervalMs: number): Promise<void> {
    await this.ctx.storage.put("count", 0)
    await this.ctx.storage.put("interval", intervalMs)
    await (this.ctx.storage as any).setAlarm(Date.now() + intervalMs)
  }
  async alarm(): Promise<void> {
    const count = ((await this.ctx.storage.get<number>("count")) ?? 0) + 1
    await this.ctx.storage.put("count", count)
    if (count < 5) await (this.ctx.storage as any).setAlarm(Date.now() + ((await this.ctx.storage.get<number>("interval")) ?? 500))
  }
  async count(): Promise<number> {
    return (await this.ctx.storage.get<number>("count")) ?? 0
  }
}
`,
  "state-entry.ts": `export { MextStateObject } from "./state-object.ts"
export { Hub, Ticker } from "./hub.ts"
export default { fetch: (): Response => new Response("state", { status: 404 }) }
`,
  // mext 없이 같은 허브를 쓰는 비교 Worker: listen 요청마다 자기 컨텍스트에서 구독 (WebSocket · 폴링)
  "raw.ts": `import { env } from "cloudflare:workers"
const hub = () => (env as any).MEXT_HUB.get((env as any).MEXT_HUB.idFromName("bus"))
const enc = new TextEncoder()
const sse = (body: ReadableStream) => new Response(body, { headers: { "Content-Type": "text/event-stream" } })
const log = (m: string) => console.log("poc[" + (env as any).NAME + "]: " + m)
const sinks = new Set<(m: string) => void>()
let shared: Promise<WebSocket> | undefined
function sharedSubscription(): Promise<WebSocket> {
  log("공유 구독 " + (shared ? "재사용" : "시작"))
  return (shared ??= hub()
    .fetch("http://hub/subscribe?channel=raw", { headers: { Upgrade: "websocket" } })
    .then((response: Response) => {
      const ws = (response as any).webSocket as WebSocket
      ws.accept()
      log("공유 구독 완료")
      ws.addEventListener("message", (e: MessageEvent) => {
        log("공유 구독 메시지 → 수신자 " + sinks.size)
        for (const sink of sinks) {
          try { sink(String(e.data)) } catch (error) { log("수신자 오류 " + (error as Error).message) }
        }
      })
      return ws
    }))
}
export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === "/listen-ws") {
      const response = await hub().fetch("http://hub/subscribe?channel=raw", { headers: { Upgrade: "websocket" } })
      const ws = response.webSocket!
      ws.accept()
      return sse(new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode(": open\\n\\n"))
          ws.addEventListener("message", (e: MessageEvent) => controller.enqueue(enc.encode("data: " + String(e.data) + "\\n\\n")))
        },
        cancel() { ws.close(1000, "bye") },
      }))
    }
    if (url.pathname === "/listen-poll") {
      let cursor = (await hub().poll("raw", Number.MAX_SAFE_INTEGER)).seq
      return sse(new ReadableStream({
        start(controller) { controller.enqueue(enc.encode(": open\\n\\n")) },
        async pull(controller) {
          await new Promise((done) => setTimeout(done, 200))
          const { seq, messages } = await hub().poll("raw", cursor)
          cursor = seq
          controller.enqueue(enc.encode(messages.map((m) => "data: " + m + "\\n\\n").join("") || ": tick\\n\\n"))
        },
      }, { highWaterMark: 0 }))
    }
    if (url.pathname === "/listen-shared") {
      // mext 허브와 같은 모양: isolate 당 공유 구독 1개 (첫 listen 요청이 연다) + 요청별 수신자 집합. await=1 = 응답 전에 구독 완료를 기다림
      const subscribing = sharedSubscription()
      if (url.searchParams.get("await") === "1") await subscribing
      let sink: ((m: string) => void) | undefined
      return sse(new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode(": open\\n\\n"))
          sink = (m) => controller.enqueue(enc.encode("data: " + m + "\\n\\n"))
          sinks.add(sink)
        },
        cancel() { if (sink) sinks.delete(sink) },
      }))
    }
    if (url.pathname === "/publish") return Response.json(await hub().publish("raw", url.searchParams.get("m") ?? ""))
    if (url.pathname === "/sockets") return Response.json(await hub().sockets("raw"))
    return new Response("not found", { status: 404 })
  },
}
`,
  // Events 전달 부품 시험: mext 설치본의 pinnedPost (events/callback.ts 와 같은 코드, PoC 만 dist 경로로 직접 import) · fetch · DO alarm
  "ev.ts": `import { env } from "cloudflare:workers"
import { connect } from "cloudflare:sockets"
import { pinnedPost } from "./node_modules/@obov/mext/dist/events/callback.js"
const err = (e: unknown) => ({ error: (e as Error)?.name + ": " + String((e as Error)?.message ?? e).split("\\n")[0] })
export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const port = url.searchParams.get("port")
    const headers = { "content-type": "application/json", "webhook-id": "msg_poc" }
    if (url.pathname === "/pinned") {
      // host = 이름 (lookup 으로 127.0.0.1 고정을 노림) · ip = 주소 그대로
      const target = new URL((url.searchParams.get("scheme") ?? "http") + "://" + (url.searchParams.get("host") ?? "pinned.invalid") + ":" + port + "/hook")
      try { return Response.json(await pinnedPost(target, "127.0.0.1", headers, "{}", true)) } catch (e) { return Response.json(err(e)) }
    }
    if (url.pathname === "/socket") {
      // 주소 고정 후보: cloudflare:sockets 로 주소에 직접 연결 + Host 헤더 = 이름 (평문 HTTP/1.1, TLS 는 시험 안 함)
      try {
        const socket = connect({ hostname: "127.0.0.1", port: Number(port) })
        const writer = socket.writable.getWriter()
        await writer.write(new TextEncoder().encode("POST /hook HTTP/1.1\\r\\nHost: pinned.invalid\\r\\nContent-Type: application/json\\r\\nContent-Length: 2\\r\\nConnection: close\\r\\n\\r\\n{}"))
        const reader = socket.readable.getReader()
        let text = ""
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          text += new TextDecoder().decode(value)
        }
        return Response.json({ statusLine: text.split("\\r\\n")[0] })
      } catch (e) { return Response.json(err(e)) }
    }
    if (url.pathname === "/fetch") {
      try {
        const r = await fetch("http://127.0.0.1:" + port + (url.searchParams.get("path") ?? "/hook"), { method: "POST", redirect: "manual", body: "{}" })
        return Response.json({ status: r.status, location: r.headers.get("location"), text: (await r.text()).slice(0, 80) })
      } catch (e) { return Response.json(err(e)) }
    }
    const ticker = () => (env as any).TICKER.get((env as any).TICKER.idFromName("t"))
    if (url.pathname === "/ticker/start") { await ticker().start(300); return Response.json({ started: true }) }
    if (url.pathname === "/ticker/count") return Response.json({ count: await ticker().count() })
    return new Response("not found", { status: 404 })
  },
}
`,
}

async function prepare(work) {
  const pkg = join(work, "pkg")
  mkdirSync(pkg)
  for (const f of ["package.json", "LICENSE", "README.md", "tsconfig.build.json", "src"]) cpSync(join(root, "packages/mext", f), join(pkg, f), { recursive: true })
  symlinkSync(join(root, "node_modules"), join(pkg, "node_modules"), "dir")
  const packed = JSON.parse((await run("npm", ["pack", "--json", "--pack-destination", work], pkg)).stdout)
  const dir = join(work, "project")
  mkdirSync(dir)
  // MYA-352 fixture 재사용: DO store (do-store.ts) · DO 클래스 (state-object.ts) 를 그대로 복사
  for (const f of ["do-store.ts", "state-object.ts"]) cpSync(join(FIXTURE, f), join(dir, f))
  for (const [file, content] of Object.entries(FILES)) {
    mkdirSync(join(dir, file, ".."), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  // MCP SDK = 저장소 lock 과 같은 판 (MYA-354 와 같다). 직접 의존 = 판 지정. lockfile 이 없어 간접 의존은 범위 안에서 바뀔 수 있다
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "subs-poc", private: true, type: "module", overrides: { "@modelcontextprotocol/server": version("@modelcontextprotocol/server") } }))
  await run("npm", ["install", "--prefer-offline", "--no-audit", "--no-fund", join(work, packed[0].filename), `zod@${version("zod")}`, `rolldown@${version("rolldown")}`], dir)
  await run("npx", ["--no-install", "mext", "build"], dir)
  return dir
}

/* ---------------------------------------------------------------- workerd (여러 서비스 · 선택적으로 loopback 허용) */

const freePort = () =>
  new Promise((done) => {
    const probe = createNetServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address()
      probe.close(() => done(port))
    })
  })

/** 하네스 capnp 설정 + (allowLocal) 기본 외부 연결 "internet" 을 덮어 loopback 허용. workerd 기본 = public 만 */
async function startWorkerd(services, { allowLocal = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mext-subs-poc-cfg-"))
  let config = workerdConfig(services, dir)
  if (allowLocal) config = config.replace("services = [", 'services = [(name = "internet", network = (allow = ["public", "local"])), ')
  writeFileSync(join(dir, "config.capnp"), config)
  const ports = {}
  for (const s of services) ports[s.name] = await freePort()
  const args = ["serve", join(dir, "config.capnp"), ...services.flatMap((s) => ["--socket-addr", `${s.name}=127.0.0.1:${ports[s.name]}`])]
  const child = spawn(workerdInfo().bin, args, { stdio: ["ignore", "pipe", "pipe"] })
  let output = ""
  child.stdout.setEncoding("utf8").on("data", (d) => (output += d))
  child.stderr.setEncoding("utf8").on("data", (d) => (output += d))
  const urls = Object.fromEntries(services.map((s) => [s.name, `http://127.0.0.1:${ports[s.name]}`]))
  for (let i = 0; ; i++) {
    try {
      await fetch(`${urls[services[0].name]}/__ready`)
      break
    } catch {
      if (i > 100 || child.exitCode !== null) throw new Error(`workerd did not start\n${output}`)
      await sleep(100)
    }
  }
  return {
    urls,
    output: () => output,
    close: async () => {
      if (process.env.DEBUG === "1") console.error(output)
      const exited = new Promise((done) => child.once("exit", done))
      child.kill("SIGTERM")
      await exited
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/* ---------------------------------------------------------------- MCP 요청 · SSE 수집 */

let rpcId = 0
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} }
function mcp(url, method, params, extra = {}) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method, Authorization: `Bearer ${TOKEN}`, ...extra.headers }
  if (method === "tools/call") {
    headers["Mcp-Name"] = params.name
    headers["Mcp-Param-Command"] = params.arguments.command
  }
  return fetch(`${url}/mcp`, { method: "POST", headers, signal: extra.signal, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: { ...params, _meta: META } }) })
}

/** SSE 응답을 읽어 data 줄을 모은다. close() = 연결 끊기 */
function collect(responsePromise, controller) {
  const messages = []
  let status
  const done = (async () => {
    try {
      const res = await responsePromise
      status = res.status
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let i
        while ((i = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, i)
          buffer = buffer.slice(i + 2)
          for (const line of block.split("\n")) if (line.startsWith("data:")) messages.push(line.slice(5).trim())
        }
      }
    } catch {
      // abort = 정상 종료
    }
  })()
  return {
    messages,
    status: () => status,
    close: async () => {
      controller.abort()
      await done
    },
  }
}

function listen(url) {
  const controller = new AbortController()
  return collect(mcp(url, "subscriptions/listen", { notifications: { resourceSubscriptions: [URI] } }, { signal: controller.signal }), controller)
}

const updates = (l) => l.messages.filter((m) => m.includes("notifications/resources/updated")).length
const ackOf = (l) => {
  const ack = l.messages.map((m) => JSON.parse(m)).find((m) => m.method === "notifications/subscriptions/acknowledged")
  return ack ? JSON.stringify(ack.params?.notifications ?? {}) : "(no ack)"
}

async function touch(url) {
  const res = await mcp(url, "tools/call", { name: "execute", arguments: { command: "touch", args: { uri: URI } } })
  const text = await res.text()
  return `${res.status}${text.includes('"ok":true') ? " ok" : ` ${text.slice(0, 120)}`}`
}

async function discover(url) {
  const res = await mcp(url, "server/discover", {})
  const body = await res.json()
  return { subscribe: body.result?.capabilities?.resources?.subscribe ?? null, events: Object.keys(body.result?.capabilities?.extensions ?? {}).filter((k) => k.includes("events")) }
}

const logLines = (w) =>
  [...new Set(w.output().split("\n").map((l) => l.trim()).filter((l) => /hung|rror|Disallowed|different request|Cannot perform/i.test(l)).map((l) => l.replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>")))].slice(0, 6)

/* ---------------------------------------------------------------- 시나리오 */

const WAIT = 1200

/** mext (변경 없음) · BUS = none | do-ws. s1 · s2 = 서로 다른 isolate. first = s1 의 첫 요청 (discover | listen | touch) */
async function mextScenario(work, dir, date, bus, first, retry = false) {
  const module = join(work, `handler-${date}.mjs`)
  const stateModule = join(work, `state-${date}.mjs`)
  await bundleWorker(join(dir, ".mext/handler.js"), module, { compatibilityDate: date, projectRoot: dir })
  await bundleWorker(join(dir, "state-entry.ts"), stateModule, { compatibilityDate: date, projectRoot: dir })
  const dos = { MEXT_STATE: { className: "MextStateObject", serviceName: "state" }, MEXT_HUB: { className: "Hub", serviceName: "state" } }
  const svc = (name) => ({ name, module, compatibilityDate: date, bindings: { MEXT_SECRET: "s".repeat(40), BUS: bus, BUS_RETRY: retry ? "1" : "0", NAME: name }, durableObjectBindings: dos })
  const w = await startWorkerd([svc("s1"), svc("s2"), { name: "state", module: stateModule, compatibilityDate: date, durableObjects: ["MextStateObject", "Hub", "Ticker"] }])
  const out = []
  let seen = 0
  // 이 단계 동안 workerd 가 찍은 PoC 로그 (do-bus.ts 의 console.log) 를 단계 아래에 붙인다
  const trace = () => {
    const lines = w.output().split("\n").filter((l) => l.startsWith("poc["))
    const fresh = lines.slice(seen)
    seen = lines.length
    if (fresh.length > 0) out.push(`    workerd: ${fresh.join(" · ")}`)
  }
  const step = async (label, action) => {
    const result = action ? await action() : undefined
    await sleep(WAIT)
    out.push(result === undefined ? label : `${label}: ${result}`)
    trace()
  }
  try {
    const { s1, s2 } = w.urls
    if (first === "discover") await step("s1 첫 요청 = server/discover", async () => `resources.subscribe = ${(await discover(s1)).subscribe}`)
    if (first === "touch") await step("s1 첫 요청 = touch (tools/call)", () => touch(s1))
    const a = listen(s1)
    await step(`A = s1 listen${first === "listen" ? " (s1 의 첫 요청)" : ""}`)
    out.push(`  A ack = ${ackOf(a)}`)
    await step("touch via s1 (A 와 같은 isolate, 다른 요청)", () => touch(s1))
    out.push(`  A updates = ${updates(a)}`)
    await step("touch via s2 (다른 isolate)", () => touch(s2))
    out.push(`  A updates = ${updates(a)}`)
    const b = listen(s1)
    await step("B = s1 listen (A 와 동시)")
    out.push(`  B ack = ${ackOf(b)}`)
    await step("touch via s1", () => touch(s1))
    out.push(`  A updates = ${updates(a)} · B updates = ${updates(b)}`)
    await step("touch via s2", () => touch(s2))
    out.push(`  A updates = ${updates(a)} · B updates = ${updates(b)}`)
    await step("A 닫음", () => a.close())
    await step("touch via s2", () => touch(s2))
    out.push(`  B updates = ${updates(b)}`)
    await step("B 닫음", () => b.close())
    const c = listen(s1)
    await step("C = s1 listen (A · B 닫은 뒤)")
    await step("touch via s2", () => touch(s2))
    out.push(`  C updates = ${updates(c)}`)
    await c.close()
    await sleep(300)
    trace()
    out.push(...logLines(w).map((l) => `log: ${l}`))
  } finally {
    await w.close()
  }
  return out
}

/**
 * M4: bus 구독이 완료되는 isolate 에서 mext 허브를 직접 본다.
 * s1 이 먼저 허브를 깨운 뒤 (touch), s2 의 첫 요청 (opener = touch | listen A) 이 bus 구독을 연다 → 완료 로그 확인 → s2 에 listen A · B → 다른 isolate (s1) · 같은 isolate (s2) 발행
 */
async function mextOpenedScenario(work, dir, date, opener) {
  const module = join(work, `handler-${date}.mjs`)
  const stateModule = join(work, `state-${date}.mjs`)
  await bundleWorker(join(dir, ".mext/handler.js"), module, { compatibilityDate: date, projectRoot: dir })
  await bundleWorker(join(dir, "state-entry.ts"), stateModule, { compatibilityDate: date, projectRoot: dir })
  const dos = { MEXT_STATE: { className: "MextStateObject", serviceName: "state" }, MEXT_HUB: { className: "Hub", serviceName: "state" } }
  const svc = (name) => ({ name, module, compatibilityDate: date, bindings: { MEXT_SECRET: "s".repeat(40), BUS: "do-ws", NAME: name }, durableObjectBindings: dos })
  const w = await startWorkerd([svc("s1"), svc("s2"), { name: "state", module: stateModule, compatibilityDate: date, durableObjects: ["MextStateObject", "Hub", "Ticker"] }])
  const out = []
  let seen = 0
  const trace = () => {
    const lines = w.output().split("\n").filter((l) => l.startsWith("poc["))
    const fresh = lines.slice(seen)
    seen = lines.length
    if (fresh.length > 0) out.push(`    workerd: ${fresh.join(" · ")}`)
  }
  const step = async (label, action) => {
    const result = action ? await action() : undefined
    await sleep(WAIT)
    out.push(result === undefined ? label : `${label}: ${result}`)
    trace()
  }
  try {
    const { s1, s2 } = w.urls
    await step("s1 첫 요청 = touch (허브 DO 깨우기)", () => touch(s1))
    let a
    if (opener === "touch") {
      await step("s2 첫 요청 = touch (s2 bus 구독을 연다, 요청은 곧 끝남)", () => touch(s2))
      out.push(`  s2 bus 구독 완료 = ${w.output().includes("poc[s2]: bus.subscribe 완료")}`)
      a = listen(s2)
      await step("A = s2 listen")
    } else {
      a = listen(s2)
      await step("A = s2 첫 요청 = listen (s2 bus 구독을 연다, 요청은 열린 채)")
      out.push(`  s2 bus 구독 완료 = ${w.output().includes("poc[s2]: bus.subscribe 완료")}`)
    }
    out.push(`  A ack = ${ackOf(a)}`)
    const b = listen(s2)
    await step("B = s2 listen (A 와 동시)")
    out.push(`  B ack = ${ackOf(b)}`)
    await step("touch via s1 (다른 isolate)", () => touch(s1))
    out.push(`  A updates = ${updates(a)} · B updates = ${updates(b)}`)
    await step("touch via s2 (같은 isolate)", () => touch(s2))
    out.push(`  A updates = ${updates(a)} · B updates = ${updates(b)}`)
    await step("A 닫음", () => a.close())
    await step("touch via s1", () => touch(s1))
    out.push(`  B updates = ${updates(b)}`)
    await b.close()
    await sleep(300)
    trace()
    out.push(...logLines(w).map((l) => `log: ${l}`))
  } finally {
    await w.close()
  }
  return out
}

/** mext 없이 같은 허브: ws · poll = listen 요청마다 자기 컨텍스트에서 구독. shared-* = mext 허브 모양 (isolate 당 공유 구독, 첫 listen 이 연다) */
async function rawScenario(work, dir, date) {
  const module = join(work, `raw-${date}.mjs`)
  const stateModule = join(work, `state-${date}.mjs`)
  await bundleWorker(join(dir, "raw.ts"), module, { compatibilityDate: date, projectRoot: dir })
  await bundleWorker(join(dir, "state-entry.ts"), stateModule, { compatibilityDate: date, projectRoot: dir })
  const dos = { MEXT_HUB: { className: "Hub", serviceName: "state" } }
  const svc = (name) => ({ name, module, compatibilityDate: date, bindings: { NAME: name }, durableObjectBindings: dos })
  const out = []
  for (const [mode, path] of [["ws", "/listen-ws"], ["poll", "/listen-poll"], ["shared-await", "/listen-shared?await=1"], ["shared-nowait", "/listen-shared"]]) {
    // 모드마다 새 workerd (공유 구독 = 모듈 전역이라 모드 사이에 남지 않게)
    const w = await startWorkerd([svc("r1"), svc("r2"), { name: "state", module: stateModule, compatibilityDate: date, durableObjects: ["MextStateObject", "Hub", "Ticker"] }])
    let seen = 0
    const trace = () => {
      const lines = w.output().split("\n").filter((l) => l.startsWith("poc["))
      const fresh = lines.slice(seen)
      seen = lines.length
      if (fresh.length > 0) out.push(`    workerd: ${fresh.join(" · ")}`)
    }
    try {
      const { r1, r2 } = w.urls
      const open = () => {
        const controller = new AbortController()
        return collect(fetch(`${r1}${path}`, { signal: controller.signal }), controller)
      }
      const publish = async (m) => (await fetch(`${r2}/publish?m=${m}`)).json()
      const a = open()
      await sleep(WAIT)
      const b = open()
      await sleep(WAIT)
      trace()
      const p1 = await publish(`${mode}-1`)
      await sleep(WAIT)
      out.push(`${mode}: A · B (r1, 동시) ← publish via r2 (허브 소켓 ${p1.sockets}): A = [${a.messages}] · B = [${b.messages}]`)
      trace()
      await a.close()
      await sleep(WAIT)
      const p2 = await publish(`${mode}-2`)
      await sleep(WAIT)
      out.push(`${mode}: A 닫음 → publish (허브 소켓 ${p2.sockets}): B = [${b.messages}]`)
      trace()
      await b.close()
      await sleep(WAIT)
      const soon = await (await fetch(`${r1}/sockets`)).json()
      await sleep(3000)
      out.push(`${mode}: B 닫음 → 허브 소켓 ${soon} (+3초 뒤 ${await (await fetch(`${r1}/sockets`)).json()})`)
      trace()
      out.push(...logLines(w).map((l) => `${mode}: log: ${l}`))
    } finally {
      await w.close()
    }
  }
  return out
}

/** Events 전달 부품: pinnedPost (node:http(s) + lookup) · fetch (redirect manual · loopback) · DO alarm 주기 실행 · mext events.mcp 기동 */
async function eventsScenario(work, dir, date, receiver) {
  const module = join(work, `ev-${date}.mjs`)
  const stateModule = join(work, `state-${date}.mjs`)
  const handler = join(work, `handler-${date}.mjs`)
  await bundleWorker(join(dir, "ev.ts"), module, { compatibilityDate: date, projectRoot: dir })
  await bundleWorker(join(dir, "state-entry.ts"), stateModule, { compatibilityDate: date, projectRoot: dir })
  await bundleWorker(join(dir, ".mext/handler.js"), handler, { compatibilityDate: date, projectRoot: dir })
  const state = { name: "state", module: stateModule, compatibilityDate: date, durableObjects: ["MextStateObject", "Hub", "Ticker"] }
  const ev = { name: "ev", module, compatibilityDate: date, durableObjectBindings: { TICKER: { className: "Ticker", serviceName: "state" } } }
  const dos = { MEXT_STATE: { className: "MextStateObject", serviceName: "state" }, MEXT_HUB: { className: "Hub", serviceName: "state" } }
  const mx = { name: "mx", module: handler, compatibilityDate: date, bindings: { MEXT_SECRET: "s".repeat(40), BUS: "none", EVENTS: "1" }, durableObjectBindings: dos }
  const out = []
  const get = async (w, path) => JSON.stringify(await (await fetch(`${w.urls.ev}${path}`)).json()).replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>")
  const port = receiver.port
  for (const allowLocal of [true, false]) {
    const w = await startWorkerd([ev, state, mx], { allowLocal })
    const label = allowLocal ? "loopback 허용" : "workerd 기본 (public 만)"
    try {
      receiver.hits.length = 0
      out.push(`[${label}] pinnedPost http://pinned.invalid (lookup → 127.0.0.1): ${await get(w, `/pinned?port=${port}`)}`)
      out.push(`[${label}] pinnedPost https://pinned.invalid: ${await get(w, `/pinned?port=${port}&scheme=https`)}`)
      out.push(`[${label}] pinnedPost http://127.0.0.1 (주소 그대로): ${await get(w, `/pinned?port=${port}&host=127.0.0.1`)}`)
      out.push(`[${label}] fetch POST /redirect (redirect manual): ${await get(w, `/fetch?port=${port}&path=/redirect`)}`)
      out.push(`[${label}] cloudflare:sockets connect 127.0.0.1 + Host: pinned.invalid: ${await get(w, `/socket?port=${port}`)}`)
      out.push(`[${label}] receiver hits: ${receiver.hits.join(" · ") || "(none)"}`)
      if (allowLocal) {
        await get(w, "/ticker/start")
        const first = await get(w, "/ticker/count")
        await sleep(2500)
        out.push(`[${label}] DO alarm (300ms 간격, 요청 없이 2.5초): 시작 직후 ${first} → ${await get(w, "/ticker/count")}`)
        const d = await discover(w.urls.mx)
        out.push(`[${label}] mext events.mcp: server/discover extensions = ${JSON.stringify(d.events)}`)
        const list = await (await mcp(w.urls.mx, "events/list", {})).json()
        out.push(`[${label}] events/list = ${JSON.stringify((list.result?.events ?? []).map((e) => e.name))}${list.error ? ` error ${JSON.stringify(list.error)}` : ""}`)
        const sub = await (await mcp(w.urls.mx, "events/subscribe", { name: "doc.updated", delivery: { mode: "webhook", url: "https://hooks.invalid/h", secret: `whsec_${Buffer.alloc(32, 1).toString("base64")}` } })).json()
        out.push(`[${label}] events/subscribe (allowlist 호스트, 이름 해석 = node:dns → DoH): ${JSON.stringify(sub.error ?? sub.result)}`)
        await sleep(1500)
        out.push(...logLines(w).map((l) => `[${label}] log: ${l}`))
      }
    } finally {
      await w.close()
    }
  }
  return out
}

/* ---------------------------------------------------------------- 실행 */

const receiver = { hits: [], port: 0 }
const server = createServer((req, res) => {
  receiver.hits.push(`${req.method} ${req.url} host=${req.headers.host?.replace(/:\d+$/, ":<port>")}`)
  req.resume()
  if (req.url === "/redirect") res.writeHead(302, { Location: `http://127.0.0.1:${receiver.port}/hook` }).end()
  else res.writeHead(200, { "Content-Type": "application/json" }).end('{"received":true}')
})
await new Promise((done) => server.listen(0, "127.0.0.1", done))
receiver.port = server.address().port

const work = mkdtempSync(join(tmpdir(), "mext-subs-poc-"))
const sections = []
const want = (name) => process.env.ONLY === undefined || name.includes(process.env.ONLY)
try {
  const dir = await prepare(work)
  for (const date of DATES) {
    if (want("M0")) sections.push([`[${date}] M0 mext 그대로 + DO store, bus 없음`, await mextScenario(work, dir, date, "none", "discover")])
    if (want("M1")) sections.push([`[${date}] M1 mext 그대로 + DO store + MextBus = DO 허브 (WebSocket), s1 첫 요청 = discover`, await mextScenario(work, dir, date, "do-ws", "discover")])
    if (want("M2")) sections.push([`[${date}] M2 M1 과 같고 s1 첫 요청 = listen`, await mextScenario(work, dir, date, "do-ws", "listen")])
    if (want("M3")) sections.push([`[${date}] M3 M1 과 같고 s1 첫 요청 = touch`, await mextScenario(work, dir, date, "do-ws", "touch")])
    if (want("M6")) sections.push([`[${date}] M6 M2 와 같고 doBus 가 구독 연결을 2초 제한 · 재시도 (bus 쪽 우회, mext 그대로)`, await mextScenario(work, dir, date, "do-ws", "listen", true)])
    if (want("M4")) sections.push([`[${date}] M4 mext 그대로 + DO 허브, 허브를 깨운 뒤 s2 의 첫 요청 = touch 가 bus 구독을 연다`, await mextOpenedScenario(work, dir, date, "touch")])
    if (want("M5")) sections.push([`[${date}] M5 M4 와 같고 s2 의 첫 요청 = listen A (구독을 연 요청이 열린 채)`, await mextOpenedScenario(work, dir, date, "listen")])
    if (want("R1")) sections.push([`[${date}] R1 mext 없음: listen 요청마다 자기 컨텍스트에서 구독`, await rawScenario(work, dir, date)])
    if (want("E1")) sections.push([`[${date}] E1 Events 전달 부품`, await eventsScenario(work, dir, date, receiver)])
  }
} finally {
  server.close()
  if (process.env.KEEP === "1") console.error(`kept ${work}`)
  else rmSync(work, { recursive: true, force: true })
}

console.log(JSON.stringify({ workerd: workerdInfo().version, dates: DATES, mcpServer: version("@modelcontextprotocol/server") }))
for (const [title, lines] of sections) console.log(`\n${title}\n${lines.map((l) => `  ${l}`).join("\n")}`)
