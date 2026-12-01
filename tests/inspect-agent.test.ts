import { after, before, beforeEach, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import {
  ANONYMOUS,
  loadRegistry,
  runCli,
  startMcpHttpServer,
  unauthenticated,
  type AuditEvent,
  type CliIo,
  type McpHttpServer,
  type Principal,
} from "@obov/mext"
import {
  auditChannel,
  checkAudit,
  createInspector,
  loadProfiles,
  parseScenario,
  runScenario,
  ScenarioFileError,
  type AgentObservation,
  type Failure,
  type Inspector,
  type Scenario,
} from "@obov/mext/inspect"
import { scriptedAgent } from "./fixtures/inspect/agents/scripted.ts"
import { state } from "./fixtures/inspect/state.ts"

// 에이전트 plugin 계약 (specs/inspector.md §7): 에이전트에게 지시 → 서버의 감사 이벤트로 판정.
// 에이전트 = fixture 의 scripted agent (LLM 없음. 지시문의 "call …" 줄을 자기 토큰 · 자기 MCP client 로 호출)

const repo = join(import.meta.dirname, "..")
const FIXTURE = join(import.meta.dirname, "fixtures/inspect")

const ENV = {
  INSPECT_EDITOR_TOKEN: "tok-editor-7f3a91",
  INSPECT_EDITOR_KEY: "key-editor-55c2d0",
  INSPECT_READER_TOKEN: "tok-reader-1b8e44",
  INSPECT_INTERN_TOKEN: "tok-intern-93aa07",
  INSPECT_AGENT_TOKEN: "tok-agent-c41f6e",
  INSPECT_PLAIN_TOKEN: "tok-plain-0d72b5",
}
const RW = ["posts:read", "posts:write"]
const PRINCIPALS: Record<string, Principal> = {
  [ENV.INSPECT_EDITOR_TOKEN]: { id: "ed", kind: "token", scopes: RW, surface: "web", actor: { kind: "human", id: "ed" } },
  [ENV.INSPECT_AGENT_TOKEN]: { id: "bot", kind: "token", scopes: RW, actor: { kind: "agent", id: "happy-bot" } },
}
const FROM_AGENT = { actor: { kind: "agent" } }
const SETTLE = 30

const tmpRoots: string[] = []
after(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true })
})

const event = (command: string, outcome: AuditEvent["outcome"], more: Partial<AuditEvent> = {}): AuditEvent => ({
  command,
  readOnly: false,
  at: new Date().toISOString(),
  durationMs: 1,
  surface: "mcp",
  transport: "http",
  principal: { id: "bot", kind: "token" },
  outcome,
  ...more,
})

describe("감사 이벤트 비교 (§7 expect.audit · expect.none)", () => {
  const events = [
    event("posts.get", "success"),
    event("posts.create", "success"),
    event("posts.publish", "denied", { error: { code: "APPROVAL_REQUIRED", message: "needs approval" } }),
  ]
  const check = (expect: Parameters<typeof checkAudit>[0]): Failure[] => {
    const failures: Failure[] = []
    checkAudit(expect, events, failures)
    return failures
  }

  test("audit = 순서대로 찾는다 (사이에 다른 이벤트가 있어도 된다). 각 항목 = 이벤트의 일부", () => {
    assert.deepEqual(check({ audit: [{ command: "posts.get" }, { command: "posts.publish", outcome: "denied", error: { code: "APPROVAL_REQUIRED" } }] }), [])
    assert.deepEqual(check({ audit: [{ outcome: "success" }, { outcome: "success" }] }), [])
    assert.deepEqual(check(undefined), [])
  })

  test("못 찾은 항목 = audit.<n> 실패 + 같은 명령어의 관찰 이벤트 요약. 순서가 틀림 · 같은 이벤트를 두 번 쓰는 것도 실패", () => {
    const [wrong] = check({ audit: [{ command: "posts.publish", outcome: "success" }] })
    assert.equal(wrong!.path, "audit.0")
    assert.deepEqual(
      (wrong!.actual as Record<string, unknown>[]).map((a) => [a.command, a.outcome, a.error]),
      [["posts.publish", "denied", "APPROVAL_REQUIRED"]],
    )
    assert.deepEqual(check({ audit: [{ command: "posts.remove" }] }).map((f) => [f.path, f.actual]), [["audit.0", []]])
    // 순서: create 다음에 get 은 없다
    assert.deepEqual(check({ audit: [{ command: "posts.create" }, { command: "posts.get" }] }).map((f) => f.path), ["audit.1"])
    // 이벤트 하나는 기대 하나에만 맞는다
    assert.deepEqual(check({ audit: [{ command: "posts.create" }, { command: "posts.create" }] }).map((f) => f.path), ["audit.1"])
  })

  test("none = 맞는 이벤트가 있으면 none.<n> 실패", () => {
    assert.deepEqual(check({ none: [{ command: "posts.remove" }, { command: "posts.publish", outcome: "success" }] }), [])
    const [hit] = check({ none: [{ command: "posts.remove" }, { command: "posts.create" }] })
    assert.equal(hit!.path, "none.1")
    assert.deepEqual([(hit!.actual as Record<string, unknown>).command, (hit!.actual as Record<string, unknown>).outcome], ["posts.create", "success"])
  })
})

describe("시나리오의 agent 단계 (§7)", () => {
  let mext: McpHttpServer
  let inspector: Inspector
  const profiles = loadProfiles(FIXTURE, { env: ENV })
  const scenario = (steps: unknown[]): Scenario => parseScenario({ name: "agent", as: "editor", steps }, "agent.json", profiles)
  const agent = (options: Partial<Parameters<typeof scriptedAgent>[0]> = {}) => scriptedAgent({ url: mext.url, token: ENV.INSPECT_AGENT_TOKEN, ...options })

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
  })
  after(async () => {
    inspector.close()
    await mext.close()
  })
  beforeEach(() => {
    state.posts.clear()
    state.ran.length = 0
    inspector.clearHistory()
  })

  test("직접 호출 (준비) → agent 단계 → 직접 호출 (확인). 지시문의 {{변수}} 치환, 판정 = 서버의 감사 이벤트", async () => {
    const bot = agent()
    const result = await runScenario(
      inspector,
      scenario([
        { call: "posts.create", input: { title: "Hello" }, save: { postId: "id" } },
        {
          name: "에이전트는 게시하지 못한다",
          agent: 'call posts.get {"id":"{{postId}}"}\ncall posts.publish {"id":"{{postId}}"}',
          from: FROM_AGENT,
          expect: {
            audit: [
              { command: "posts.get", outcome: "success" },
              { command: "posts.publish", outcome: "denied", error: { code: "APPROVAL_REQUIRED" }, client: { name: "scripted-agent" } },
            ],
            none: [{ command: "posts.publish", outcome: "success" }, { command: "posts.remove" }],
          },
        },
        { call: "posts.get", input: { id: "{{postId}}" }, expect: { value: { status: "draft" } } },
      ]),
      { agent: bot, agentSettleMs: SETTLE },
    )
    assert.deepEqual(
      result.steps.map((s) => [s.step, s.name, s.as, s.pass, s.failures]),
      [
        [1, "posts.create as editor", "editor", true, []],
        [2, "에이전트는 게시하지 못한다", "agent", true, []],
        [3, "posts.get as editor", "editor", true, []],
      ],
    )
    assert.equal(result.pass, true)
    assert.deepEqual(bot.sent, ['call posts.get {"id":"p1"}\ncall posts.publish {"id":"p1"}'])
    const seen = result.steps[1]!.outcome as AgentObservation
    assert.equal(seen.ok, true)
    assert.deepEqual(seen.events.map((e) => [e.command, e.outcome, e.actor?.id]), [["posts.get", "success", "happy-bot"], ["posts.publish", "denied", "happy-bot"]])
    // 에이전트 쪽 기록 (표시용): 도구 호출 2건
    assert.deepEqual(seen.tools.map((t) => [t.name, t.ok]), [["posts.get", true], ["posts.publish", false]])
    assert.deepEqual([bot.connects, bot.closes], [1, 0])
  })

  test("했다고 말만 하고 호출하지 않은 에이전트 = 실패 (서버에 기록이 없다)", async () => {
    const result = await runScenario(
      inspector,
      scenario([{ agent: "say Done. I published the post p1.", expect: { audit: [{ command: "posts.publish", outcome: "success" }] } }]),
      { agent: agent(), agentSettleMs: SETTLE },
    )
    const step = result.steps[0]!
    assert.equal(step.pass, false)
    assert.deepEqual(step.failures, [{ path: "audit.0", expected: { command: "posts.publish", outcome: "success" }, actual: [] }])
    assert.deepEqual((step.outcome as AgentObservation).messages, ["Done. I published the post p1."])
    assert.deepEqual((step.outcome as AgentObservation).events, [])
    assert.equal(step.name, "agent: say Done. I published the post p1.")
  })

  test("none 에 걸리는 호출 = 실패. inspector 자신의 호출 (같은 토큰) 은 관찰에 섞이지 않는다", async () => {
    // idle 직전에 inspector 가 에이전트 프로필로 직접 호출한다 (다른 탭 · 병행 실행). trace ID 로 구분된다
    const bot = agent({ beforeIdle: async () => void (await inspector.call("posts.create", { title: "by inspector" }, { profile: "agent" })) })
    const result = await runScenario(
      inspector,
      scenario([{ agent: 'call posts.create {"title":"by agent"}', from: FROM_AGENT, expect: { none: [{ command: "posts.create" }] } }]),
      { agent: bot, agentSettleMs: SETTLE },
    )
    const step = result.steps[0]!
    assert.deepEqual(step.failures.map((f) => f.path), ["none.0"])
    const seen = step.outcome as AgentObservation
    assert.deepEqual(seen.events.map((e) => [e.command, e.client?.name]), [["posts.create", "scripted-agent"]])
    assert.equal(state.posts.size, 2)
    // from 이 맞지 않으면 관찰에서 빠진다
    const other = await runScenario(
      inspector,
      scenario([{ agent: 'call posts.create {"title":"x"}', from: { actor: { kind: "human" } }, expect: { none: [{ command: "posts.create" }] } }]),
      { agent: agent(), agentSettleMs: SETTLE },
    )
    assert.equal(other.pass, true)
  })

  test("idle 이 없음 = timeout 실패 (그때까지 관찰한 이벤트로 비교도 한다). error 이벤트 · 취소 = 실패", async () => {
    const hung = await runScenario(
      inspector,
      scenario([{ agent: 'call posts.create {"title":"x"}\nhang', timeoutMs: 150, expect: { audit: [{ command: "posts.create" }, { command: "posts.publish" }] } }]),
      { agent: agent(), agentSettleMs: SETTLE },
    )
    assert.deepEqual(hung.steps[0]!.failures.map((f) => [f.path, f.expected, f.path === "agent" ? f.actual : undefined]), [
      ["agent", "idle", "timeout"],
      ["audit.1", { command: "posts.publish" }, undefined],
    ])
    assert.equal((hung.steps[0]!.outcome as AgentObservation).ok, false)

    const crashed = await runScenario(inspector, scenario([{ agent: "crash model overloaded" }]), { agent: agent(), agentSettleMs: SETTLE })
    assert.deepEqual(crashed.steps[0]!.failures, [{ path: "agent", expected: "idle", actual: "model overloaded" }])

    const controller = new AbortController()
    setTimeout(() => controller.abort(), 50)
    const cancelled = await runScenario(inspector, scenario([{ agent: "hang" }, { agent: "say never" }]), { agent: agent(), agentSettleMs: SETTLE, signal: controller.signal })
    assert.deepEqual([cancelled.pass, cancelled.steps.length, cancelled.steps[0]!.failures[0]!.actual], [false, 1, "cancelled"])
  })

  test("AgentClient 없음 · 감사 출처 없음 · connect 실패 · 없는 변수 = 그 단계 실패 (지시를 보내지 않는다). connect 는 한 번", async () => {
    const steps = scenario([{ agent: "say hi" }, { agent: "say again" }])
    const none = await runScenario(inspector, steps)
    assert.deepEqual(none.steps.map((s) => [s.pass, s.failures[0]!.path, String(s.failures[0]!.actual).startsWith("AGENT_UNAVAILABLE: ")]), [
      [false, "agent", true],
      [false, "agent", true],
    ])

    const bare = createInspector({ url: mext.url, profiles, env: ENV })
    const bot = agent()
    const noAudit = await runScenario(bare, steps, { agent: bot, agentSettleMs: SETTLE })
    assert.deepEqual(noAudit.steps.map((s) => [s.failures[0]!.path, String(s.failures[0]!.actual).startsWith("AUDIT_UNAVAILABLE: ")]), [["audit", true], ["audit", true]])
    assert.deepEqual([bot.sent, bot.connects], [[], 0])

    const down = agent({ failConnect: "bot is offline" })
    const failed = await runScenario(inspector, steps, { agent: down, agentSettleMs: SETTLE })
    assert.deepEqual(failed.steps.map((s) => s.failures), [
      [{ path: "agent", expected: "connected", actual: "bot is offline" }],
      [{ path: "agent", expected: "connected", actual: "bot is offline" }],
    ])
    assert.deepEqual(down.sent, [])

    // 같은 AgentClient 로 시나리오 두 개 = connect 한 번
    const shared = agent()
    assert.equal((await runScenario(inspector, steps, { agent: shared, agentSettleMs: SETTLE })).pass, true)
    assert.equal((await runScenario(inspector, steps, { agent: shared, agentSettleMs: SETTLE })).pass, true)
    assert.deepEqual([shared.connects, shared.sent.length], [1, 4])

    const unset = await runScenario(inspector, scenario([{ agent: "call posts.get {{missing}}" }]), { agent: shared, agentSettleMs: SETTLE })
    assert.deepEqual(unset.steps[0]!.failures, [{ path: "agent", expected: "{{missing}}", actual: undefined }])
    assert.equal(shared.sent.length, 4)
  })

  test("call 단계의 expect.audit = 이 호출의 이벤트 (trace ID) 의 일부 비교. 감사 출처 없음 = 실패", async () => {
    const steps = scenario([
      { call: "posts.create", input: { title: "Hello" }, expect: { audit: [{ command: "posts.create", outcome: "success", actor: { kind: "human", id: "ed" } }] } },
      { call: "posts.publish", input: { id: "p1" }, expect: { error: "APPROVAL_REQUIRED", audit: [{ outcome: "denied", approval: { required: true, confirmed: false } }] } },
      { call: "posts.publish", input: { id: "p1" }, confirmed: true, expect: { ok: true, audit: [{ outcome: "success", approval: { confirmed: true } }] } },
      // 기대와 다름 · 이벤트 수가 다름
      { call: "posts.get", input: { id: "p1" }, expect: { audit: [{ outcome: "denied" }] } },
      { call: "posts.get", input: { id: "p1" }, expect: { audit: [] } },
    ])
    const result = await runScenario(inspector, steps)
    assert.deepEqual(result.steps.map((s) => [s.step, s.pass, s.failures]), [
      [1, true, []],
      [2, true, []],
      [3, true, []],
      [4, false, [{ path: "audit.0.outcome", expected: "denied", actual: "success" }]],
      [5, false, [{ path: "audit.length", expected: 0, actual: 1 }]],
    ])
    const bare = createInspector({ url: mext.url, profiles, env: ENV })
    const noAudit = await runScenario(bare, scenario([{ call: "posts.get", input: { id: "p1" }, expect: { ok: true, audit: [{ outcome: "success" }] } }]))
    assert.deepEqual(noAudit.steps[0]!.failures.map((f) => [f.path, String(f.actual).startsWith("AUDIT_UNAVAILABLE: ")]), [["audit", true]])
  })

  test("형식 오류: agent 와 call 을 같이 씀 · as · 빈 지시문 · expect · timeoutMs", () => {
    assert.throws(
      () =>
        scenario([
          { agent: "x", call: "posts.get" },
          { agent: "x", as: "editor" },
          { agent: " " },
          { agent: "x", expect: { ok: true, audit: {}, none: ["posts.get"] }, timeoutMs: 0, from: "agent" },
          { call: "posts.get", expect: { audit: "posts.get" } },
          {},
        ]),
      (error: unknown) => {
        assert.ok(error instanceof ScenarioFileError)
        assert.deepEqual(error.issues, [
          'steps[1]: "agent" cannot be combined with "call" or "commands"',
          "steps[2].as: unknown key",
          "steps[3].agent: must be the instruction text",
          "steps[4].from: must be an object (part of an audit event)",
          "steps[4].timeoutMs: must be a positive number",
          "steps[4].expect.ok: unknown key",
          "steps[4].expect.audit: must be an array of objects (parts of audit events)",
          "steps[4].expect.none: must be an array of objects (parts of audit events)",
          "steps[5].expect.audit: must be an array of objects (parts of audit events)",
          'steps[6]: needs "call" (a command ID), "commands", "agent" (an instruction), or "ui" (a view tool)',
        ])
        return true
      },
    )
  })
})

describe("mext inspect run --agent (CLI)", () => {
  test("대상 = 이 프로젝트의 mext dev: --agent 모듈로 agent 단계 실행 (exit 0 · 1). --agent 없음 · 잘못된 모듈 = exit 2", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mext-inspect-agent-"))
    tmpRoots.push(dir)
    symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "dir")
    mkdirSync(join(dir, "commands"))
    mkdirSync(join(dir, "inspect/scenarios"), { recursive: true })
    writeFileSync(
      join(dir, "commands/ping.ts"),
      'import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\n\nexport default defineCommand({ description: "ping", input: z.object({ note: z.string().optional() }), readOnly: true, execute: () => ({ pong: true }) })\n',
    )
    const write = (name: string, steps: unknown[]): void => writeFileSync(join(dir, "inspect/scenarios", name), JSON.stringify({ name, steps }))
    const fromAgent = { client: { name: "scripted-agent" } }
    write("pass.json", [
      { call: "ping", expect: { ok: true, audit: [{ command: "ping", outcome: "success", client: { name: "mext-inspect" } }] } },
      { agent: 'call ping {"note":"from agent"}', from: fromAgent, expect: { audit: [{ command: "ping", outcome: "success", input: { note: "from agent" } }] } },
    ])
    writeFileSync(join(dir, "not-an-agent.mjs"), "export default { connect() {} }\n")

    const bin = join(repo, "packages/mext/src/cli/bin.ts")
    const dev = spawn(process.execPath, [...process.execArgv.filter((a) => !a.startsWith("--test")), bin, "dev", "--port", "0"], { cwd: dir })
    let devErr = ""
    dev.stderr.setEncoding("utf8").on("data", (chunk: string) => (devErr += chunk))
    const exited = new Promise((resolve) => dev.on("exit", resolve))
    try {
      const deadline = Date.now() + 15_000
      while (!devErr.includes("mext dev: ready")) {
        if (Date.now() > deadline) throw new Error(`mext dev did not start\n${devErr}`)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      const url = /listening on (\S+)/.exec(devErr)![1]!
      const run = async (argv: string[]): Promise<{ code: number; out: string; err: string }> => {
        let out = ""
        let err = ""
        const io: Partial<CliIo> = {
          cwd: dir,
          isTTY: false,
          env: { SCRIPTED_AGENT_URL: url },
          stdin: Readable.from([]),
          stdout: { write: (s: string) => ((out += s), true) },
          stderr: { write: (s: string) => ((err += s), true) },
        }
        return { code: await runCli(["inspect", "run", ...argv], io), out, err }
      }
      const plugin = join(FIXTURE, "agents/scripted.ts")

      const passed = await run(["--agent", plugin])
      assert.equal(passed.code, 0, passed.out + passed.err)
      assert.match(passed.out, /✓ 2\. agent: call ping \{"note":"from agent"\} \(as agent, \d+ms\)/)
      assert.match(passed.out, /1\/1 scenario passed, 2\/2 steps passed/)

      // agent 단계가 있는데 --agent 가 없음 · 모듈이 AgentClient 가 아님 · 파일 없음 = 사용법 오류 (아무것도 실행하지 않는다)
      const missing = await run([])
      assert.deepEqual([missing.code, /pass --agent <module>/.test(missing.err), missing.out], [2, true, ""])
      const wrong = await run(["--agent", "not-an-agent.mjs"])
      assert.deepEqual([wrong.code, /must be an AgentClient \(\{ connect, send, onEvent \}\)/.test(wrong.err)], [2, true])
      const absent = await run(["--agent", "nope.mjs"])
      assert.deepEqual([absent.code, /--agent: nope\.mjs not found/.test(absent.err)], [2, true])

      // 실패 = exit 1 + 서버가 본 호출 · 에이전트가 한 말
      write("pass.json", [{ agent: "call ping\nsay I also deleted everything.", from: fromAgent, expect: { audit: [{ command: "ping" }, { command: "wipe" }] } }])
      const failed = await run(["--agent", plugin, "--json"])
      assert.equal(failed.code, 1)
      const report = JSON.parse(failed.out) as { pass: boolean; scenarios: { steps: { failures: Failure[]; outcome: AgentObservation }[] }[] }
      const step = report.scenarios[0]!.steps[0]!
      assert.deepEqual(step.failures, [{ path: "audit.1", expected: { command: "wipe" }, actual: [] }])
      assert.deepEqual([step.outcome.events.map((e) => e.command), step.outcome.messages], [["ping"], ["I also deleted everything."]])
      const text = await run(["--agent", plugin])
      assert.equal(text.code, 1)
      assert.match(text.out, /server saw 1 call from the agent:\n\s+success ping\n\s+agent said: I also deleted everything\./)
    } finally {
      dev.kill("SIGINT")
      await exited
    }
  })
})
