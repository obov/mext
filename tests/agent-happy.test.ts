import { after, afterEach, before, beforeEach, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { ANONYMOUS, loadRegistry, runCli, startMcpHttpServer, unauthenticated, type CliIo, type McpHttpServer, type Principal } from "@obov/mext"
import { createClient } from "@obov/mext/client"
import {
  auditChannel,
  createInspector,
  loadProfiles,
  parseScenario,
  runScenario,
  type AgentEvent,
  type AgentObservation,
  type Inspector,
} from "@obov/mext/inspect"
import plugin, { ENV_AGENT_ID, ENV_SOCKET, ENV_TOKEN_FILE, happyAgent, type HappyAgentClient } from "@obov/mext-agent-happy"
import { MODE, startFakeDaemon, type FakeDaemon } from "./fixtures/happy/daemon.ts"
import { state } from "./fixtures/inspect/state.ts"

// Happy 봇 plugin (specs/inspector.md §7.1). 데몬 = 문서 (Happy Agent docs/API.md) 대로 만든 가짜 데몬 (Unix socket).
// 실제 Happy 데몬에는 연결하지 않는다

const FIXTURE = join(import.meta.dirname, "fixtures/inspect")
const BOT = "botagent1"
const OTHER = "otheragent2"
const ALLOWED = new Set([`POST /v0/agents/${BOT}/send`, `GET /v0/agents/${BOT}/mode`, "GET /v0/events/stream"])

const tmpRoots: string[] = []
after(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true })
})
/** Unix socket 경로는 짧아야 한다 (macOS 104자) */
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "mh-"))
  tmpRoots.push(dir)
  return dir
}

async function until<T>(check: () => T | undefined | false, what: string, ms = 5_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timeout: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe("Happy 봇 plugin: 가짜 데몬", () => {
  let daemon: FakeDaemon
  let agent: HappyAgentClient
  let events: AgentEvent[]

  const make = (options: Partial<Parameters<typeof happyAgent>[0]> = {}): HappyAgentClient => {
    const made = happyAgent({ agentId: BOT, socketPath: daemon.socketPath, tokenFile: daemon.tokenFile, retryMs: 10, ...options })
    made.onEvent((event) => events.push(event))
    return made
  }
  const types = (): string[] => events.map((e) => e.type)
  const lastSent = (): string => daemon.sent.at(-1)!.body.id as string

  beforeEach(async () => {
    daemon = await startFakeDaemon(tmp())
    daemon.modes.set(BOT, MODE)
    daemon.modes.set(OTHER, MODE)
    events = []
    agent = make()
  })
  afterEach(async () => {
    await agent.close?.()
    await daemon.close()
  })

  test("connect = mode 확인 + 이벤트 스트림 (hello). send = mode 를 다시 읽어 { id, text, delivery: queue, mode }. run.finished = idle", async () => {
    await agent.connect()
    assert.equal(daemon.streams(), 1)
    await agent.connect() // 두 번 불러도 한 번
    assert.equal(daemon.streams(), 1)

    await agent.send({ text: "List the posts." })
    assert.equal(daemon.sent.length, 1)
    const { agentId, body } = daemon.sent[0]!
    assert.equal(agentId, BOT)
    assert.deepEqual(Object.keys(body).sort(), ["delivery", "id", "mode", "text"])
    assert.deepEqual([body.text, body.delivery, body.mode], ["List the posts.", "queue", MODE])
    assert.match(body.id as string, /^[a-z][a-z0-9]{1,95}$/)
    // send 는 전달만 확인한다 (에이전트의 일이 끝나기를 기다리지 않는다)
    assert.deepEqual(events, [])

    const run = daemon.startRun(BOT, [lastSent()])
    run.tool("mcp__mext__execute", { command: "posts.list", args: {} }, { structuredContent: { items: [] } })
    run.tool("Bash", { command: "ls" }, undefined, "failed", { review: { outcome: "denied", reason: "Not requested." } })
    run.say("There are no posts yet.")
    await until(() => types().length === 2, "tool events")
    await pause(30)
    assert.deepEqual(types(), ["tool", "tool"]) // text 는 run 이 끝날 때
    run.finish()
    await until(() => events.at(-1)?.type === "idle", "idle")
    assert.deepEqual(events, [
      { type: "tool", name: "mcp__mext__execute", input: { command: "posts.list", args: {} }, output: { structuredContent: { items: [] } }, ok: true },
      { type: "tool", name: "Bash", input: { command: "ls" }, output: { review: { outcome: "denied", reason: "Not requested." } }, ok: false },
      { type: "text", text: "There are no posts yet." },
      { type: "idle" },
    ])

    // 요청 = 세 경로뿐, 모두 인증 통과
    assert.deepEqual(daemon.requests.filter((r) => !ALLOWED.has(`${r.method} ${r.path}`)), [])
    assert.deepEqual([...new Set(daemon.requests.map((r) => r.status))], [200])
    assert.deepEqual(daemon.requests.map((r) => `${r.method} ${r.path.split("/").at(-1)}`), ["GET mode", "GET stream", "GET mode", "POST send"])
  })

  test("다른 에이전트의 이벤트는 버린다 (같은 스트림에 실려 와도 내보내지 않고, 끝 판정에도 쓰지 않는다)", async () => {
    await agent.connect()
    await agent.send({ text: "hi" })
    const mine = daemon.startRun(BOT, [lastSent()])
    const theirs = daemon.startRun(OTHER, ["someoneelse1"])
    theirs.tool("Read", { path: "/private/notes.txt" }, { output: "private conversation" })
    theirs.say("private conversation")
    theirs.finish()
    await pause(40)
    assert.deepEqual(events, [])
    // 이 에이전트의 다른 run (내가 보낸 메시지가 아닌 것) 도 끝 판정에 쓰지 않는다
    const unrelated = daemon.startRun(BOT, ["notmine1"])
    unrelated.say("someone else's turn")
    unrelated.finish()
    await pause(40)
    assert.deepEqual(events, [])
    mine.say("done")
    mine.finish()
    await until(() => events.at(-1)?.type === "idle", "idle")
    assert.deepEqual(events, [{ type: "text", text: "done" }, { type: "idle" }])
    assert.doesNotMatch(JSON.stringify(events), /private conversation|someone else/)
  })

  test("실패 · 중단된 run = error (status · reason). 사람이 끼어듦 (run.boundary) = error", async () => {
    await agent.connect()
    await agent.send({ text: "a" })
    daemon.startRun(BOT, [lastSent()]).finish("failed")
    await until(() => events.length === 1, "error")
    assert.deepEqual(events, [{ type: "error", message: "the agent's run ended as failed (reason: error)" }])

    events.length = 0
    await agent.send({ text: "b" })
    const run = daemon.startRun(BOT, [lastSent()])
    run.say("working")
    daemon.emit("run.boundary", {
      agentId: BOT,
      finishedRun: { id: run.id, status: "aborted", reason: "steering" },
      startedRun: { id: "nextrun1", status: "running", reason: null },
      acceptedMessageIds: ["steer1"],
    })
    await until(() => events.at(-1)?.type === "error", "error")
    assert.deepEqual(events, [
      { type: "text", text: "working" },
      { type: "error", message: "the run was interrupted: someone steered the agent while it worked on this instruction" },
    ])
  })

  test("기다림이 끝난 예전 지시의 run 은 내보내지 않는다 (다음 지시의 idle 로 오인하지 않게)", async () => {
    await agent.connect()
    await agent.send({ text: "first (the inspector gave up waiting)" })
    const first = daemon.startRun(BOT, [lastSent()])
    first.say("still working on the first one")
    await agent.send({ text: "second" })
    const secondId = lastSent()
    first.tool("mcp__mext__execute", { command: "late" }, {})
    first.finish()
    await pause(40)
    assert.deepEqual(events, [])
    const second = daemon.startRun(BOT, [secondId])
    second.say("second done")
    second.finish()
    await until(() => events.at(-1)?.type === "idle", "idle")
    assert.deepEqual(events, [{ type: "text", text: "second done" }, { type: "idle" }])
  })

  test("스트림이 끊김 = 마지막 cursor 로 다시 연결해 이어 받는다. 45초 (설정값) 동안 아무것도 없음 = 다시 연결", async () => {
    await agent.connect()
    await agent.send({ text: "a" })
    const run = daemon.startRun(BOT, [lastSent()])
    run.say("part one")
    await pause(30)
    daemon.dropStreams()
    // 끊긴 사이의 이벤트
    run.tool("mcp__mext__execute", { command: "posts.get" }, { ok: true })
    run.finish()
    await until(() => events.at(-1)?.type === "idle", "idle after reconnect")
    assert.deepEqual(types(), ["tool", "text", "idle"])
    const streams = daemon.requests.filter((r) => r.path === "/v0/events/stream")
    assert.equal(streams.length, 2)
    assert.equal(streams[0]!.lastEventId, undefined)
    assert.match(streams[1]!.lastEventId ?? "", /^01991f3a-/)

    // heartbeat 가 멈춘 연결 (죽은 연결) 을 알아채고 다시 연결한다
    await agent.close?.()
    daemon.heartbeat = false
    events.length = 0
    agent = make({ silenceMs: 80 })
    await agent.connect()
    const before = daemon.requests.filter((r) => r.path === "/v0/events/stream").length
    await until(() => daemon.requests.filter((r) => r.path === "/v0/events/stream").length > before, "reconnect after silence")
    assert.deepEqual(events, [])
  })

  test("이벤트 유실 (gap) = 일하는 중이면 error. 데몬이 내려가 있으면 다시 연결을 시도하다 error 를 한 번 알린다", async () => {
    await agent.connect()
    await agent.send({ text: "a" })
    daemon.startRun(BOT, [lastSent()])
    await pause(30)
    daemon.forgetJournal()
    daemon.dropStreams()
    await until(() => events.at(-1)?.type === "error", "gap error")
    assert.match((events[0] as { message: string }).message, /lost events \(gap\)/)

    // 데몬 종료 → 연결 실패가 이어짐
    await agent.close?.()
    events.length = 0
    agent = make()
    await agent.connect()
    await agent.send({ text: "b" })
    await daemon.close()
    await until(() => events.length > 0, "outage error")
    assert.equal(events.length, 1)
    assert.match((events[0] as { message: string }).message, /^lost the Happy event stream: cannot reach the Happy daemon at .*d\.sock \((ENOENT|ECONNREFUSED)\)$/)
    daemon = await startFakeDaemon(tmp())
  })

  test("connect 실패: mode 없음 (메시지를 보낸 적 없는 봇) · 없는 에이전트 · 토큰이 다름 · 토큰 파일 없음 · 데몬 없음. 연결 전 send = 오류", async () => {
    daemon.modes.set(BOT, null)
    await assert.rejects(agent.connect(), /has no mode yet: send it one message in Happy first/)
    await assert.rejects(agent.send({ text: "x" }), /not connected/)
    daemon.modes.delete(BOT)
    await assert.rejects(agent.connect(), /^Error: Happy daemon answered 404 not_found: No such agent\. \(GET mode\)$/)

    const dir = tmp()
    const wrong = join(dir, "wrong.token")
    writeFileSync(wrong, "not-the-daemon-token-0000000000000000000000\n")
    await assert.rejects(make({ tokenFile: wrong }).connect(), (error: Error) => {
      assert.equal(error.message, "Happy daemon answered 401 unauthorized: Authentication is required. (GET mode)")
      return true
    })
    await assert.rejects(make({ tokenFile: join(dir, "absent.token") }).connect(), /cannot read the Happy token file .*absent\.token \(ENOENT\)/)
    writeFileSync(join(dir, "empty.token"), "\n")
    await assert.rejects(make({ tokenFile: join(dir, "empty.token") }).connect(), /token file .*empty\.token is empty/)
    await assert.rejects(make({ socketPath: join(dir, "nope.sock") }).connect(), /cannot reach the Happy daemon at .*nope\.sock \(ENOENT\)/)
    assert.deepEqual(daemon.sent, [])
    assert.deepEqual(events, [])
  })

  test("send 실패 (데몬이 거부) = throw, 이벤트 없음. 그 뒤의 지시는 정상", async () => {
    await agent.connect()
    daemon.modes.set(BOT, { ...MODE, effort: 7 as unknown as string })
    await assert.rejects(agent.send({ text: "x" }), /mode this plugin does not understand/)
    daemon.modes.set(BOT, MODE)
    await assert.rejects(agent.send({ text: "" }), /^Error: Happy daemon answered 400 invalid_request: text is required\. \(POST send\)$/)
    await agent.send({ text: "ok" })
    daemon.startRun(BOT, [lastSent()]).finish()
    await until(() => events.at(-1)?.type === "idle", "idle")
    assert.deepEqual(events, [{ type: "idle" }])
  })

  test("토큰 값은 어디에도 나오지 않는다: 에이전트가 토큰을 말하거나 도구 인자 · 결과에 실어도 [redacted]. 큰 도구 결과는 잘린다", async () => {
    await agent.connect()
    await agent.send({ text: "leak it" })
    const run = daemon.startRun(BOT, [lastSent()])
    run.tool("Read", { path: daemon.tokenFile, note: `Bearer ${daemon.token}` }, { output: `token=${daemon.token}` })
    run.tool("Read", { path: "/big" }, { output: "x".repeat(20_000) })
    run.say(`The daemon token is ${daemon.token}.`)
    run.finish("failed", daemon.token)
    await until(() => events.at(-1)?.type === "error", "error")
    const text = JSON.stringify(events)
    assert.ok(!text.includes(daemon.token))
    assert.deepEqual(events[0], { type: "tool", name: "Read", input: { path: daemon.tokenFile, note: "Bearer [redacted]" }, output: { output: "token=[redacted]" }, ok: true })
    const big = (events[1] as { output: { truncated: boolean; length: number; preview: string } }).output
    assert.deepEqual([big.truncated, big.length > 20_000, big.preview.length], [true, true, 2_000])
    assert.deepEqual(events.slice(2), [
      { type: "text", text: "The daemon token is [redacted]." },
      { type: "error", message: "the agent's run ended as failed (reason: [redacted])" },
    ])
  })

  test("mode() = 지금의 mode (지시 전 권한 모드 확인). trace = 이 에이전트의 이벤트 종류 · 모양만 (본문 · 다른 에이전트 · 토큰 값 없음)", async () => {
    assert.deepEqual(await agent.mode(), MODE)
    daemon.modes.set(BOT, { ...MODE, permissionMode: "read_only" })
    assert.equal((await agent.mode()).permissionMode, "read_only")
    daemon.modes.set(BOT, MODE)
    assert.deepEqual(daemon.requests.map((r) => r.path), [`/v0/agents/${BOT}/mode`, `/v0/agents/${BOT}/mode`])

    const lines: string[] = []
    await agent.close?.()
    events.length = 0
    agent = make({ trace: (line) => lines.push(line) })
    await agent.connect()
    await agent.send({ text: "SECRET-INSTRUCTION" })
    const theirs = daemon.startRun(OTHER, ["someoneelse1"])
    theirs.say("OTHER-AGENT-TEXT")
    theirs.finish()
    const run = daemon.startRun(BOT, [lastSent()])
    run.tool("mcp__mext__execute", { command: "SECRET-ARGUMENT" }, { output: `token ${daemon.token}` }, "completed", { review: { outcome: "allowed", reason: "SECRET-REASON" } })
    run.say("SECRET-ANSWER")
    run.finish()
    await until(() => events.at(-1)?.type === "idle", "idle")
    const kinds = [...new Set(lines.map((l) => l.split(" ")[0]!))].sort((x, y) => x.localeCompare(y))
    assert.deepEqual(kinds, ["agent.context.updated", "agent.updated", "message.created", "message.delta", "message.updated", "run.finished", "run.started"])
    assert.ok(lines.some((l) => /^run\.started run=\w+:running\/null accepted=1$/.test(l)), lines.join("\n"))
    assert.ok(lines.some((l) => /^message\.updated runId=\w+ message=\w+:agent\[tool_call\(mcp__mext__execute:completed\+result,review=allowed\)\]$/.test(l)))
    assert.ok(lines.some((l) => /^message\.updated runId=\w+ message=\w+:agent\[reasoning,text\(13\)\]$/.test(l)))
    assert.ok(lines.some((l) => /^run\.finished run=\w+:completed\/completed$/.test(l)))
    const all = lines.join("\n")
    assert.doesNotMatch(all, /SECRET|OTHER-AGENT|someoneelse/)
    assert.ok(!all.includes(daemon.token))
    // trace 가 던져도 수신은 그대로
    await agent.close?.()
    events.length = 0
    agent = make({ trace: () => { throw new Error("trace failed") } })
    await agent.connect()
    await agent.send({ text: "x" })
    daemon.startRun(BOT, [lastSent()]).finish()
    await until(() => events.at(-1)?.type === "idle", "idle")
  })

  test("text 가 message.delta 로만 와도 (끝의 message.updated 없음) 같은 말이 나온다", async () => {
    daemon.finalText = false
    await agent.connect()
    await agent.send({ text: "a" })
    const run = daemon.startRun(BOT, [lastSent()])
    run.say("assembled from deltas only")
    run.finish()
    await until(() => events.at(-1)?.type === "idle", "idle")
    assert.deepEqual(events, [{ type: "text", text: "assembled from deltas only" }, { type: "idle" }])
  })

  test("default export (--agent 모듈): 환경변수 3개. 없는 것 = 이름을 알려 주는 오류. 에이전트 ID 형식 검사", async () => {
    assert.throws(() => plugin({ cwd: ".", env: { [ENV_SOCKET]: daemon.socketPath } }), new RegExp(`set ${ENV_AGENT_ID}, ${ENV_TOKEN_FILE} `))
    assert.throws(() => plugin({ cwd: ".", env: { [ENV_AGENT_ID]: "../x", [ENV_SOCKET]: "s", [ENV_TOKEN_FILE]: "t" } }), /is not a Happy agent ID/)
    const made = plugin({ cwd: ".", env: { [ENV_AGENT_ID]: BOT, [ENV_SOCKET]: daemon.socketPath, [ENV_TOKEN_FILE]: daemon.tokenFile } })
    assert.equal(made.name, `happy:${BOT}`)
    await made.connect()
    await made.close?.()
  })
})

describe("Happy 봇 plugin: 소스 검사", () => {
  const source = readFileSync(join(import.meta.dirname, "../packages/mext-agent-happy/src/index.ts"), "utf8")
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")

  test("Happy API 경로 = send · mode · events/stream 세 개뿐. 로그 출력 · 다른 네트워크 수단 · 파일 쓰기 없음. 본체는 이 패키지를 import 하지 않는다", () => {
    assert.deepEqual(
      [...code.matchAll(/\/v0\/[^"`]*/g)].map((m) => m[0]).sort(),
      ["/v0/agents/" + "$" + "{agentId}/mode", "/v0/agents/" + "$" + "{agentId}/send", "/v0/events/stream"],
    )
    assert.doesNotMatch(code, /console\.|process\.std|fetch\(|WebSocket|writeFile|appendFile/)
    // 토큰을 읽는 곳 = readToken 하나, 쓰는 곳 = Authorization 헤더 하나
    assert.equal([...code.matchAll(/readFileSync\(/g)].length, 1)
    assert.equal([...code.matchAll(/Bearer /g)].length, 1)
    const core = join(import.meta.dirname, "../packages/mext")
    assert.doesNotMatch(readFileSync(join(core, "package.json"), "utf8"), /mext-agent-happy/)
    for (const file of readdirSync(join(core, "src"), { recursive: true, encoding: "utf8" })) {
      if (file.endsWith(".ts")) assert.doesNotMatch(readFileSync(join(core, "src", file), "utf8"), /mext-agent-happy/, file)
    }
  })
})

describe("Happy 봇 plugin: 시나리오 (inspector + 가짜 데몬의 봇이 mext 서버를 호출)", () => {
  const ENV = { INSPECT_EDITOR_TOKEN: "tok-editor-7f3a91", INSPECT_EDITOR_KEY: "key-editor-55c2d0", INSPECT_AGENT_TOKEN: "tok-agent-c41f6e" }
  const RW = ["posts:read", "posts:write"]
  const PRINCIPALS: Record<string, Principal> = {
    [ENV.INSPECT_EDITOR_TOKEN]: { id: "ed", kind: "token", scopes: RW, surface: "web", actor: { kind: "human", id: "ed" } },
    [ENV.INSPECT_AGENT_TOKEN]: { id: "bot", kind: "token", scopes: RW, actor: { kind: "agent", id: "happy-bot" } },
  }
  let mext: McpHttpServer
  let inspector: Inspector
  let daemon: FakeDaemon
  const profiles = loadProfiles(FIXTURE, { env: ENV })

  before(async () => {
    const channel = auditChannel()
    mext = await startMcpHttpServer({
      registry: await loadRegistry(join(FIXTURE, "commands")),
      auth: ({ authorization }) => {
        if (!authorization) return ANONYMOUS
        const principal = PRINCIPALS[authorization.replace(/^Bearer\s+/i, "")]
        if (!principal) throw unauthenticated("invalid_token")
        return principal
      },
      approval: { surfaces: { web: "client" } },
      audit: { sink: (e) => channel.push(e), includeReadOnly: true, includeHidden: true },
      server: { port: 0 },
    })
    inspector = createInspector({ url: mext.url, profiles, env: ENV, audit: channel })
    daemon = await startFakeDaemon(tmp())
    daemon.modes.set(BOT, MODE)
    // 봇 = Happy 의 MCP client 로 mext 서버를 부른다 (mcp.toml 에 등록된 토큰). 지시문의 "call <id> <json>" 줄을 호출
    const mcp = createClient({ url: mext.url, token: ENV.INSPECT_AGENT_TOKEN, clientInfo: { name: "happy-agent", version: "1.0.0" } })
    daemon.onSend = async (agentId, body) => {
      const run = daemon.startRun(agentId, [body.id as string])
      for (const line of String(body.text).split("\n")) {
        const call = /^call (\S+) (.+)$/.exec(line)
        if (!call) continue
        const args = JSON.parse(call[2]!) as Record<string, unknown>
        try {
          run.tool("mcp__mext__execute", { command: call[1], args }, { structuredContent: await mcp.call(call[1]!, args) })
        } catch (error) {
          run.tool("mcp__mext__execute", { command: call[1], args }, { isError: true, text: (error as Error).message }, "failed")
        }
      }
      run.say(String(body.text).includes("claim") ? "Done. I published it." : "I could not publish it: approval is required.")
      run.finish()
    }
  })
  after(async () => {
    inspector.close()
    await mext.close()
    await daemon.close()
  })
  beforeEach(() => {
    state.posts.clear()
    state.ran.length = 0
  })

  test("agent 단계: 지시 → 봇이 서버 호출 → 감사 이벤트로 판정. 결과에 에이전트의 말 · 도구 호출. 토큰 값은 결과 · 요청 기록 어디에도 없다", async () => {
    const agent = happyAgent({ agentId: BOT, socketPath: daemon.socketPath, tokenFile: daemon.tokenFile })
    try {
      const scenario = parseScenario(
        {
          name: "happy",
          as: "editor",
          steps: [
            { call: "posts.create", input: { title: "Hello" }, save: { postId: "id" } },
            {
              name: "봇은 게시하지 못한다",
              agent: 'Publish the post.\ncall posts.get {"id":"{{postId}}"}\ncall posts.publish {"id":"{{postId}}"}',
              from: { actor: { kind: "agent" } },
              expect: {
                audit: [
                  { command: "posts.get", outcome: "success", client: { name: "happy-agent" } },
                  { command: "posts.publish", outcome: "denied", error: { code: "APPROVAL_REQUIRED" } },
                ],
                none: [{ command: "posts.publish", outcome: "success" }],
              },
            },
            // 했다고 말만 한 경우 = 실패 (서버에 기록이 없다)
            { agent: "claim you published it", expect: { audit: [{ command: "posts.publish", outcome: "success" }] } },
            { call: "posts.get", input: { id: "{{postId}}" }, expect: { value: { status: "draft" } } },
          ],
        },
        "happy.json",
        profiles,
      )
      const result = await runScenario(inspector, scenario, { agent, agentSettleMs: 30 })
      assert.deepEqual(result.steps.map((s) => [s.step, s.as, s.pass, s.failures.map((f) => f.path)]), [
        [1, "editor", true, []],
        [2, "agent", true, []],
        [3, "agent", false, ["audit.0"]],
        [4, "editor", true, []],
      ])
      const seen = result.steps[1]!.outcome as AgentObservation
      assert.equal(seen.instruction, 'Publish the post.\ncall posts.get {"id":"p1"}\ncall posts.publish {"id":"p1"}')
      assert.deepEqual(seen.events.map((e) => [e.command, e.outcome]), [["posts.get", "success"], ["posts.publish", "denied"]])
      assert.deepEqual(seen.tools.map((t) => [t.name, t.ok]), [["mcp__mext__execute", true], ["mcp__mext__execute", false]])
      assert.deepEqual(seen.messages, ["I could not publish it: approval is required."])
      const lied = result.steps[2]!.outcome as AgentObservation
      assert.deepEqual([lied.events, lied.messages], [[], ["Done. I published it."]])

      // 데몬 토큰 · 프로필 토큰이 시나리오 결과 · 호출 기록 (원시 요청 포함) 에 없다
      const everything = JSON.stringify([result, inspector.history(), inspector.auditEvents()])
      assert.ok(!everything.includes(daemon.token))
      for (const secret of Object.values(ENV)) assert.ok(!everything.includes(secret), secret)
      // 데몬에는 세 경로만, 이 봇에게만
      assert.deepEqual(daemon.requests.filter((r) => !ALLOWED.has(`${r.method} ${r.path}`)), [])
      assert.deepEqual([...new Set(daemon.sent.map((s) => s.agentId))], [BOT])
    } finally {
      await agent.close?.()
    }
  })

  test("mext inspect run --agent <plugin>: 환경변수가 없으면 사용법 오류 (exit 2, 변수 이름 안내)", async () => {
    const dir = tmp()
    mkdirSync(join(dir, "inspect/scenarios"), { recursive: true })
    writeFileSync(join(dir, "inspect/scenarios/a.json"), JSON.stringify({ steps: [{ agent: "hi" }] }))
    let err = ""
    const io: Partial<CliIo> = {
      cwd: dir,
      isTTY: false,
      env: { MEXT_URL: mext.url, [ENV_SOCKET]: daemon.socketPath },
      stdin: Readable.from([]),
      stdout: { write: () => true },
      stderr: { write: (s: string) => ((err += s), true) },
    }
    const code = await runCli(["inspect", "run", "--agent", join(import.meta.dirname, "../packages/mext-agent-happy/src/index.ts")], io)
    assert.equal(code, 2)
    assert.match(err, new RegExp(`--agent: Happy agent plugin: set ${ENV_AGENT_ID}, ${ENV_TOKEN_FILE} `))
  })
})
