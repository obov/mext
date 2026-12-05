import { after, before, beforeEach, describe, test } from "node:test"
import assert from "node:assert/strict"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { z } from "zod"
import {
  APPROVAL_META_KEY,
  approvalModeOf,
  buildManifest,
  buildProject,
  clientManifest,
  CommandError,
  createRegistry,
  defineCommand,
  describeCommand,
  help,
  invoke,
  isApprovalMark,
  isMextError,
  loadConfig,
  loadRegistry,
  localPrincipal,
  manifestHash,
  manifestHelp,
  memoryState,
  registryManifestHash,
  RESERVED_ERROR_CODES,
  runCli,
  serveMcpStdio,
  TASKS_EXTENSION,
  type ApprovalConfig,
  type AuditEvent,
  type BuildManifest,
  type Command,
  type InvokeOptions,
  type Principal,
  type Registry,
  type ToolExposure,
} from "@obov/mext"
import { createFetchHandler, loadBuild } from "@obov/mext/start"
import { state } from "./fixtures/approval/state.ts"
import {
  call,
  CLIENT_CAPABILITIES_KEY,
  errorOf,
  exec,
  legacyRpc,
  readRpc,
  result,
  rpc,
  StdioClient,
  VERSION,
  withHttp,
  type RpcOptions,
} from "./support/boundary.ts"

// 승인 (spec §4 승인): needsApproval (항상 · 조건식) · requiresConfirmation = 이전 이름.
// 확인 방식 = 표면마다 한 곳: ask (ctx.ask, 기본) · client (요청 _meta 의 확인 표시 + human 행위자). agent 행위자는 승인 불가

const root = join(import.meta.dirname, "..")
const FIXTURE = join(import.meta.dirname, "fixtures/approval")

/** 조건식 · 핸들러 · ask 호출 기록 */
const log: string[] = []
/** posts.dynamic 조건식의 반환값 · 예외 (테스트가 바꾼다) */
const verdict: { value?: unknown; error?: unknown } = {}

const run = (name: string) => (input: { id?: string }, ctx: { caller: { surface: string; actor?: { id?: string } } }) => {
  log.push(`execute:${name}`)
  return { name, id: input.id ?? null, by: ctx.caller.actor?.id ?? null, surface: ctx.caller.surface }
}

const commands = {
  "posts.publish": defineCommand({
    description: "Publish a reviewed post",
    input: z.object({ id: z.string() }),
    needsApproval: true,
    audit: { target: (input) => ({ type: "post", id: input.id }) },
    execute: run("publish"),
  }),
  // 이전 이름 (같은 동작)
  "posts.remove": defineCommand({
    description: "Remove a post",
    input: z.object({ id: z.string() }),
    destructive: true,
    requiresConfirmation: true,
    execute: run("remove"),
  }),
  // 조건식: 검증된 입력 · ctx 로 판정
  "posts.update": defineCommand({
    description: "Update a post",
    input: z.object({ id: z.string(), force: z.boolean().default(false) }),
    needsApproval: (input, ctx) => {
      log.push(`condition:${input.id}:${String(input.force)}:${ctx.caller.surface}`)
      return input.force
    },
    execute: run("update"),
  }),
  "posts.dynamic": defineCommand({
    description: "Condition result set by the test",
    input: z.object({}),
    needsApproval: (async () => {
      log.push("condition")
      if (verdict.error !== undefined) throw verdict.error
      return verdict.value
    }) as never,
    execute: run("dynamic"),
  }),
  "posts.guarded": defineCommand({
    description: "Guard runs before the approval step",
    input: z.object({ id: z.string() }),
    scopes: ["posts:write"],
    authorize: (_input, ctx) => {
      log.push("authorize")
      return ctx.caller.actor?.kind !== "service"
    },
    needsApproval: () => {
      log.push("condition")
      return true
    },
    execute: run("guarded"),
  }),
  "posts.get": defineCommand({ description: "Get a post", input: z.object({ id: z.string() }), readOnly: true, execute: run("get") }),
  "jobs.rebuild": defineCommand({ description: "Rebuild the site", input: z.object({}), task: true, needsApproval: true, execute: run("rebuild") }),
}

const registry = createRegistry({ commands: Object.entries(commands).map(([id, command]) => ({ id, command: command as Command<any, any> })) })

const human: Principal = { id: "user_1", kind: "token", scopes: ["*"], surface: "web", actor: { kind: "human", id: "user_1" } }
const agent: Principal = { id: "bot_1", kind: "token", scopes: ["*"], actor: { kind: "agent", id: "happy-bot" } }
/** 행위자를 정하지 않은 주체 (기존 프로젝트의 auth 결과) */
const plain: Principal = { id: "user_2", kind: "token", scopes: ["*"] }
const TOKENS: Record<string, Principal> = { human, agent, plain }
const auth = ({ authorization }: { authorization: string | undefined }): Principal => {
  const principal = TOKENS[(authorization ?? "").replace(/^Bearer\s+/i, "")]
  if (!principal) throw new Error("unknown token")
  return principal
}
/** web 표면 = 클라이언트가 확인받는다 */
const approval: ApprovalConfig = { surfaces: { web: "client" } }
const MARK = { [APPROVAL_META_KEY]: { confirmed: true } }

const yes = async (request: { kind: string }): Promise<boolean> => {
  log.push(`ask:${request.kind}`)
  return true
}
const no = async (request: { kind: string }): Promise<boolean> => {
  log.push(`ask:${request.kind}`)
  return false
}
const on = (principal: Principal, extra: Partial<InvokeOptions> = {}): InvokeOptions => ({ principal, transport: "http", ...extra })

async function failure(promise: Promise<unknown>, code: string): Promise<Record<string, unknown> & { message: string }> {
  try {
    await promise
  } catch (error) {
    assert.ok(isMextError(error), String(error))
    assert.equal(error.code, code)
    return error.toJSON() as never
  }
  throw new Error(`expected ${code}`)
}

const UNCONFIRMED = (command: string) => ({
  code: "APPROVAL_REQUIRED",
  message: `${command} needs approval. Confirm with the person, then call again with _meta["dev.mext/approval"] = { "confirmed": true }.`,
  command,
  reason: "unconfirmed",
  meta_key: "dev.mext/approval",
})
const AGENT = (command: string) => ({
  code: "APPROVAL_REQUIRED",
  message: `${command} needs approval from a person. An agent cannot approve it; a person has to run it.`,
  command,
  reason: "human_required",
})
const NOT_HUMAN = (command: string) => ({
  code: "APPROVAL_REQUIRED",
  message: `${command} needs approval from a person, and this caller is not identified as one.`,
  command,
  reason: "human_required",
})

beforeEach(() => {
  log.length = 0
  delete verdict.value
  delete verdict.error
})

describe("승인: defineCommand · manifest", () => {
  const base = { description: "x", input: z.object({ id: z.string() }), execute: () => null }
  const entryOf = (registryOf: Registry, id = "x") => registryOf.commands.get(id)!
  const single = (command: Command<any, any>) => createRegistry({ commands: [{ id: "x", command }] })

  test("needsApproval: true = requiresConfirmation: true (같은 Command · manifest · manifestHash). false · 없음 = 승인 없음", () => {
    const always = defineCommand({ ...base, needsApproval: true })
    const legacy = defineCommand({ ...base, requiresConfirmation: true })
    assert.equal(always.requiresConfirmation, true)
    assert.equal("needsApproval" in always, false)
    assert.deepEqual(describeCommand(entryOf(single(always))), describeCommand(entryOf(single(legacy))))
    assert.equal(registryManifestHash(single(always)), registryManifestHash(single(legacy)))

    for (const none of [defineCommand(base), defineCommand({ ...base, needsApproval: false }), defineCommand({ ...base, requiresConfirmation: false })]) {
      assert.equal(none.requiresConfirmation, false)
      assert.equal("needsApproval" in none, false)
      assert.equal(registryManifestHash(single(none)), registryManifestHash(single(defineCommand(base))))
    }
  })

  test("조건식 = manifest needsApproval: \"conditional\" (requiresConfirmation false), manifestHash 는 조건식 명령어만 달라진다", () => {
    const conditional = defineCommand({ ...base, needsApproval: () => true })
    assert.equal(conditional.requiresConfirmation, false)
    assert.equal(typeof conditional.needsApproval, "function")
    const described = describeCommand(entryOf(single(conditional)))
    assert.equal(described.requiresConfirmation, false)
    assert.equal(described.needsApproval, "conditional")
    assert.equal("needsApproval" in describeCommand(entryOf(single(defineCommand(base)))), false)
    assert.notEqual(registryManifestHash(single(conditional)), registryManifestHash(single(defineCommand(base))))
    assert.notEqual(registryManifestHash(single(conditional)), registryManifestHash(single(defineCommand({ ...base, needsApproval: true }))))
    // manifestHash 입력: needsApproval 없는 명령어 = 속성 추가 전과 같은 값
    const plainCommand = describeCommand(entryOf(single(defineCommand(base))))
    assert.equal(manifestHash([plainCommand]), manifestHash([{ ...plainCommand, needsApproval: undefined } as never]))
  })

  test("requiresConfirmation: true + 조건식 = 항상 필요 (조건식 없음). 형식 오류 = TypeError. 예약 code", () => {
    const both = defineCommand({ ...base, requiresConfirmation: true, needsApproval: () => false })
    assert.equal(both.requiresConfirmation, true)
    assert.equal("needsApproval" in both, false)
    assert.throws(() => defineCommand({ ...base, needsApproval: "yes" as never }), /defineCommand: needsApproval must be a boolean or a function/)
    assert.ok(RESERVED_ERROR_CODES.includes("APPROVAL_REQUIRED"))
    assert.throws(() => new CommandError("APPROVAL_REQUIRED", "x"), /reserved by mext/)
  })

  test("타입: 조건식의 input · ctx 추론, boolean 이 아닌 반환 = 컴파일 오류", () => {
    const typed = defineCommand({
      description: "x",
      input: z.object({ id: z.string(), force: z.boolean().default(false) }),
      needsApproval: (input, ctx) => {
        const force: boolean = input.force
        return force && ctx.caller.surface === "web" && input.id !== ""
      },
      execute: ({ id }) => ({ id, count: 1 }),
    })
    type Returned = ReturnType<typeof typed.execute> extends { id: string; count: number } | Promise<{ id: string; count: number }> ? true : false
    const check: Returned = true
    assert.equal(check, true)
    const user: { isAdmin?: boolean } | undefined = undefined as { isAdmin?: boolean } | undefined
    defineCommand({
      ...base,
      // @ts-expect-error needsApproval 조건식은 boolean 을 돌려줘야 한다 (boolean | undefined)
      needsApproval: () => user?.isAdmin,
    })
    defineCommand({
      ...base,
      // @ts-expect-error needsApproval 조건식은 boolean 을 돌려줘야 한다 (문자열)
      needsApproval: () => "yes",
    })
  })

  test("확인 방식 판정 · 확인 표시 형식", () => {
    assert.equal(approvalModeOf(undefined, "web"), "ask")
    assert.equal(approvalModeOf({}, "web"), "ask")
    assert.equal(approvalModeOf(approval, "web"), "client")
    assert.equal(approvalModeOf(approval, "mcp"), "ask")
    assert.equal(approvalModeOf({ surfaces: { "*": "client", cli: "ask" } }, "mcp"), "client")
    assert.equal(approvalModeOf({ surfaces: { "*": "client", cli: "ask" } }, "cli"), "ask")
    assert.equal(approvalModeOf({ surfaces: { web: "client" } }, "constructor"), "ask")
    assert.equal(APPROVAL_META_KEY, "dev.mext/approval")
    assert.equal(isApprovalMark({ confirmed: true }), true)
    assert.equal(isApprovalMark({ confirmed: true, at: "2026-01-01" }), true)
    for (const value of [undefined, null, true, "true", {}, { confirmed: "true" }, { confirmed: 1 }, { confirmed: false }, [{ confirmed: true }]]) {
      assert.equal(isApprovalMark(value), false, JSON.stringify(value))
    }
  })
})

describe("승인: invoke · ask 방식 (기본)", () => {
  test("needsApproval: true 와 requiresConfirmation: true = 같은 확인 (ask confirm · 거절 INPUT_DECLINED · 물을 수 없음 INPUT_UNAVAILABLE)", async () => {
    for (const [id, name] of [["posts.publish", "publish"], ["posts.remove", "remove"]] as const) {
      log.length = 0
      const asked: unknown[] = []
      const done = await invoke(registry, id, { id: "p1" }, on(plain, { ask: async (request) => (asked.push(request), true) }))
      assert.deepEqual(done.value, { name, id: "p1", by: null, surface: "mcp" })
      assert.deepEqual(asked, [
        { command: id, kind: "confirm", message: `Run ${id} with {"id":"p1"}?${id === "posts.remove" ? " This command is destructive." : ""}` },
      ])
      assert.deepEqual(await failure(invoke(registry, id, { id: "p1" }, on(plain, { ask: no })), "INPUT_DECLINED"), {
        code: "INPUT_DECLINED",
        message: `${id} was not confirmed and did not run.`,
        command: id,
        kind: "confirm",
      })
      await failure(invoke(registry, id, { id: "p1" }, on(plain)), "INPUT_UNAVAILABLE")
      assert.deepEqual(log, [`execute:${name}`, "ask:confirm"])
    }
  })

  test("조건식: false = 묻지 않고 실행. true = 확인. 검증된 입력 (기본값 적용) · ctx 를 본다", async () => {
    assert.deepEqual((await invoke(registry, "posts.update", { id: "p1" }, on(plain))).value, { name: "update", id: "p1", by: null, surface: "mcp" })
    await failure(invoke(registry, "posts.update", { id: "p1", force: true }, on(plain)), "INPUT_UNAVAILABLE")
    await invoke(registry, "posts.update", { id: "p1", force: true }, on(plain, { ask: yes }))
    assert.deepEqual(log, [
      "condition:p1:false:mcp",
      "execute:update",
      "condition:p1:true:mcp",
      "condition:p1:true:mcp",
      "ask:confirm",
      "execute:update",
    ])
  })

  test("조건식: false 만 승인 불필요. 그 외 반환값 · 예외 = 승인 필요 (예외 = onCommandError 보고)", async () => {
    verdict.value = false
    await invoke(registry, "posts.dynamic", {}, on(plain))
    assert.deepEqual(log, ["condition", "execute:dynamic"])
    for (const value of [true, undefined, null, 0, "", "no", {}]) {
      log.length = 0
      verdict.value = value
      await failure(invoke(registry, "posts.dynamic", {}, on(plain)), "INPUT_UNAVAILABLE")
      assert.deepEqual(log, ["condition"], JSON.stringify(value))
    }
    const reported: [unknown, string][] = []
    const instrumentation = { onCommandError: (error: unknown, info: { command: string }) => void reported.push([error, info.command]) }
    const boom = new Error("status lookup failed")
    verdict.error = boom
    log.length = 0
    await failure(invoke(registry, "posts.dynamic", {}, on(plain, { instrumentation })), "INPUT_UNAVAILABLE")
    await invoke(registry, "posts.dynamic", {}, on(plain, { instrumentation, ask: yes }))
    assert.deepEqual(log, ["condition", "condition", "ask:confirm", "execute:dynamic"])
    assert.deepEqual(reported, [[boom, "posts.dynamic"], [boom, "posts.dynamic"]])
    // 선언 오류 (CommandError) 를 던져도 승인 필요, 보고는 없다
    reported.length = 0
    verdict.error = new CommandError("LOOKUP_FAILED", "nope")
    await failure(invoke(registry, "posts.dynamic", {}, on(plain, { instrumentation })), "INPUT_UNAVAILABLE")
    assert.deepEqual(reported, [])
  })

  test("순서: scopes · 입력 검증 · authorize 거부가 먼저 (조건식 · 확인 없음). 통과하면 authorize → 조건식 → 확인 → execute", async () => {
    await failure(invoke(registry, "posts.guarded", { id: "p1" }, on({ ...plain, scopes: [] }, { ask: yes })), "PERMISSION_DENIED")
    await failure(invoke(registry, "posts.guarded", {}, on(plain, { ask: yes })), "INVALID_ARGUMENT")
    const service: Principal = { ...plain, actor: { kind: "service" } }
    assert.equal((await failure(invoke(registry, "posts.guarded", { id: "p1" }, on(service, { ask: yes })), "PERMISSION_DENIED")).reason, "authorize")
    assert.deepEqual(log, ["authorize"])
    log.length = 0
    await invoke(registry, "posts.guarded", { id: "p1" }, on(plain, { ask: yes }))
    assert.deepEqual(log, ["authorize", "condition", "ask:confirm", "execute:guarded"])
  })

  test("ask 방식 표면은 확인 표시를 보지 않는다 (표시만으로 통과하지 않는다). 설정 없음 = 모든 표면 ask", async () => {
    await failure(invoke(registry, "posts.publish", { id: "p1" }, on(plain, { confirmed: true })), "INPUT_UNAVAILABLE")
    // 설정 없음: web 표면의 human 도 ask
    await failure(invoke(registry, "posts.publish", { id: "p1" }, on(human, { confirmed: true })), "INPUT_UNAVAILABLE")
    await invoke(registry, "posts.publish", { id: "p1" }, on(human, { ask: yes }))
    // client 설정이 있어도 그 표면이 아니면 ask
    await failure(invoke(registry, "posts.publish", { id: "p1" }, on({ ...human, surface: "kiosk" }, { approval, confirmed: true })), "INPUT_UNAVAILABLE")
    assert.deepEqual(log, ["ask:confirm", "execute:publish"])
  })

  test("취소 후 조건식 예외는 승인 필요로 바꾸지 않고 전파", async () => {
    const controller = new AbortController()
    const stopped = new Error("stopped")
    const slow = createRegistry({
      commands: [
        {
          id: "slow.condition",
          command: defineCommand({
            description: "Condition aborted mid-way",
            input: z.object({}),
            needsApproval: () => {
              controller.abort()
              throw stopped
            },
            execute: () => null,
          }),
        },
      ],
    })
    await assert.rejects(invoke(slow, "slow.condition", {}, on(plain, { signal: controller.signal, ask: yes })), (error) => error === stopped)
    assert.deepEqual(log, [])
  })
})

describe("승인: invoke · client 방식 표면 · agent 행위자", () => {
  test("client 표면: human + 확인 표시 = ask 없이 실행. 표시 없음 = APPROVAL_REQUIRED unconfirmed (meta_key)", async () => {
    const done = await invoke(registry, "posts.publish", { id: "p1" }, on(human, { approval, confirmed: true, ask: yes }))
    assert.deepEqual(done.value, { name: "publish", id: "p1", by: "user_1", surface: "web" })
    assert.deepEqual(log, ["execute:publish"])
    log.length = 0
    for (const confirmed of [undefined, false]) {
      const options = on(human, { approval, ask: yes, ...(confirmed === undefined ? {} : { confirmed }) })
      assert.deepEqual(await failure(invoke(registry, "posts.publish", { id: "p1" }, options), "APPROVAL_REQUIRED"), UNCONFIRMED("posts.publish"))
    }
    // 묻지 않는다 (왕복 없음) · 실행하지 않는다
    assert.deepEqual(log, [])
  })

  test("client 표면: human 이 아닌 행위자 (미지정 · service · system) 는 표시를 실어도 human_required", async () => {
    for (const actor of [undefined, { kind: "service" as const }, { kind: "system" as const }]) {
      const principal: Principal = { id: "x", kind: "token", scopes: ["*"], surface: "web", ...(actor ? { actor } : {}) }
      const error = await failure(invoke(registry, "posts.publish", { id: "p1" }, on(principal, { approval, confirmed: true, ask: yes })), "APPROVAL_REQUIRED")
      assert.deepEqual(error, NOT_HUMAN("posts.publish"), JSON.stringify(actor))
    }
    assert.deepEqual(log, [])
  })

  test("agent 행위자: 모든 방식에서 human_required. 확인 표시 · ask 승인 (--yes · MRTR accept) 을 줄 수 있어도 묻지 않고 거부", async () => {
    const cases: [string, Principal, Partial<InvokeOptions>][] = [
      ["ask 표면 (설정 없음)", agent, { ask: yes }],
      ["ask 표면 + 표시", agent, { ask: yes, confirmed: true }],
      ["client 표면 + 표시", { ...agent, surface: "web" }, { approval, ask: yes, confirmed: true }],
      ["client 표면", { ...agent, surface: "web" }, { approval }],
      ["로컬 cli (--yes)", { ...localPrincipal("bot"), actor: { kind: "agent" } }, { transport: "local", ask: yes }],
      ["모든 표면 client", agent, { approval: { surfaces: { "*": "client" } }, confirmed: true }],
    ]
    for (const [name, principal, extra] of cases) {
      for (const id of ["posts.publish", "posts.remove"]) {
        assert.deepEqual(await failure(invoke(registry, id, { id: "p1" }, on(principal, extra)), "APPROVAL_REQUIRED"), AGENT(id), name)
      }
    }
    assert.deepEqual(log, [])
    // 승인이 필요 없는 호출 (조건식 false · 승인 대상 아님) 은 agent 도 그대로 실행
    await invoke(registry, "posts.update", { id: "p1" }, on(agent))
    await invoke(registry, "posts.get", { id: "p1" }, on(agent))
    assert.deepEqual(await failure(invoke(registry, "posts.update", { id: "p1", force: true }, on(agent, { ask: yes })), "APPROVAL_REQUIRED"), AGENT("posts.update"))
    assert.deepEqual(log, ["condition:p1:false:mcp", "execute:update", "execute:get", "condition:p1:true:mcp"])
  })

  test("\"*\" 로 기본 방식을 client 로, 특정 표면만 ask 로", async () => {
    const config: ApprovalConfig = { surfaces: { "*": "client", cli: "ask" } }
    const person: Principal = { ...localPrincipal("alice"), actor: { kind: "human", id: "alice" } }
    await invoke(registry, "posts.publish", { id: "p1" }, { principal: person, transport: "local", approval: config, ask: yes })
    await invoke(registry, "posts.publish", { id: "p1" }, { principal: person, transport: "stdio", approval: config, confirmed: true, ask: no })
    assert.deepEqual(log, ["ask:confirm", "execute:publish", "execute:publish"])
  })
})

describe("승인: 감사 (AuditEvent.approval)", () => {
  function collector() {
    const events: AuditEvent[] = []
    return { events, audit: { sink: (event: AuditEvent) => void events.push(event), includeReadOnly: true } }
  }
  const brief = (event: AuditEvent) => [event.command, event.outcome, event.error?.code, event.surface, event.actor?.kind, event.approval]

  test("확인됨 (ask · client) · 승인 불필요 · 거부 (denied) · 물을 수 없음 (error) 의 approval 값. 승인 대상이 아닌 명령어 = 필드 없음", async () => {
    const { events, audit } = collector()
    await invoke(registry, "posts.publish", { id: "p1" }, on(plain, { audit, ask: yes }))
    await invoke(registry, "posts.publish", { id: "p1" }, on(human, { audit, approval, confirmed: true }))
    await invoke(registry, "posts.update", { id: "p1" }, on(agent, { audit }))
    await failure(invoke(registry, "posts.publish", { id: "p1" }, on(human, { audit, approval })), "APPROVAL_REQUIRED")
    await failure(invoke(registry, "posts.publish", { id: "p1" }, on(agent, { audit, confirmed: true })), "APPROVAL_REQUIRED")
    await failure(invoke(registry, "posts.remove", { id: "p1" }, on(plain, { audit, ask: no })), "INPUT_DECLINED")
    await failure(invoke(registry, "posts.remove", { id: "p1" }, on(plain, { audit })), "INPUT_UNAVAILABLE")
    await invoke(registry, "posts.get", { id: "p1" }, on(plain, { audit }))
    await failure(invoke(registry, "posts.guarded", { id: "p1" }, on({ ...plain, scopes: [] }, { audit })), "PERMISSION_DENIED")
    assert.deepEqual(events.map(brief), [
      ["posts.publish", "success", undefined, "mcp", undefined, { required: true, method: "ask", confirmed: true }],
      ["posts.publish", "success", undefined, "web", "human", { required: true, method: "client", confirmed: true }],
      ["posts.update", "success", undefined, "mcp", "agent", { required: false }],
      ["posts.publish", "denied", "APPROVAL_REQUIRED", "web", "human", { required: true, method: "client", confirmed: false }],
      ["posts.publish", "denied", "APPROVAL_REQUIRED", "mcp", "agent", { required: true, method: "ask", confirmed: false }],
      ["posts.remove", "denied", "INPUT_DECLINED", "mcp", undefined, { required: true, method: "ask", confirmed: false }],
      ["posts.remove", "error", "INPUT_UNAVAILABLE", "mcp", undefined, { required: true, method: "ask", confirmed: false }],
      ["posts.get", "success", undefined, "mcp", undefined, undefined],
      ["posts.guarded", "denied", "PERMISSION_DENIED", "mcp", undefined, undefined],
    ])
    assert.equal("approval" in events[7]!, false)
    // 누가 · 어느 표면 = 같은 이벤트의 필드
    assert.deepEqual([events[1]!.actor, events[1]!.principal, events[1]!.target], [{ kind: "human", id: "user_1" }, { id: "user_1", kind: "token" }, { type: "post", id: "p1" }])
  })
})

describe("승인: MCP (같은 POST /mcp, 요청 _meta 의 확인 표시)", () => {
  const modes: ToolExposure[] = ["execute", "split", "command"]
  const webOf = (meta: Record<string, unknown> = {}): RpcOptions => ({ token: "human", meta })
  const botOf = (meta: Record<string, unknown> = {}): RpcOptions => ({ token: "agent", meta })

  for (const mode of modes) {
    test(`tools: ${mode} · web (human) = 표시를 실으면 왕복 없이 실행 · 없으면 unconfirmed. 봇 (agent) = 표시를 실어도 human_required. 2025 요청 포함`, async () => {
      const events: AuditEvent[] = []
      await withHttp({ registry, auth, approval, tools: mode, audit: { sink: (event) => void events.push(event) } }, async (server) => {
        const write = mode === "split" ? "mutate" : "execute"
        const send = (command: string, args: Record<string, unknown>, who: RpcOptions) =>
          mode === "command" ? call(server.url, command, args, who) : exec(server.url, command, args, { ...who, tool: write })

        assert.deepEqual(errorOf(await send("posts.publish", { id: "p1" }, webOf())), UNCONFIRMED("posts.publish"))
        const done = await send("posts.publish", { id: "p1" }, webOf(MARK))
        assert.equal(done.resultType, "complete")
        assert.deepEqual(done.structuredContent, { name: "publish", id: "p1", by: "user_1", surface: "web" })
        assert.deepEqual(errorOf(await send("posts.publish", { id: "p1" }, botOf(MARK))), AGENT("posts.publish"))
        assert.deepEqual(errorOf(await send("posts.remove", { id: "p1" }, botOf({ ...MARK, [CLIENT_CAPABILITIES_KEY]: { elicitation: {} } }))), AGENT("posts.remove"))

        // 형식이 다른 표시 = 표시 없음
        for (const mark of [true, "true", { confirmed: "true" }, { approved: true }]) {
          assert.equal(errorOf(await send("posts.publish", { id: "p1" }, webOf({ [APPROVAL_META_KEY]: mark }))).reason, "unconfirmed", JSON.stringify(mark))
        }
        // 입력에 실은 값은 표시가 아니다 (입력 검증이 먼저: 모르는 키는 스키마가 처리)
        const inInput = await send("posts.publish", { id: "p1", confirmed: true, [APPROVAL_META_KEY]: { confirmed: true } }, webOf())
        assert.equal(errorOf(inInput).code, "APPROVAL_REQUIRED")

        // 조건식: 필요 없는 호출은 표시 없이 실행, 필요한 호출만 표시 요구
        assert.deepEqual((await send("posts.update", { id: "p2" }, webOf())).structuredContent, { name: "update", id: "p2", by: "user_1", surface: "web" })
        assert.deepEqual(errorOf(await send("posts.update", { id: "p2", force: true }, webOf())), UNCONFIRMED("posts.update"))
        assert.equal((await send("posts.update", { id: "p2", force: true }, webOf(MARK))).isError, undefined)

        // 2025-11-25 요청 (envelope 없음) 의 params._meta
        const name = mode === "command" ? "posts.publish" : write
        const args = mode === "command" ? { id: "p3" } : { command: "posts.publish", args: { id: "p3" } }
        const legacy = await readRpc(await legacyRpc(server.url, "tools/call", { name, arguments: args, _meta: MARK }, { token: "human" }))
        assert.deepEqual(legacy.result.structuredContent, { name: "publish", id: "p3", by: "user_1", surface: "web" })
        const legacyBare = await readRpc(await legacyRpc(server.url, "tools/call", { name, arguments: args }, { token: "human" }))
        assert.deepEqual(legacyBare.result.structuredContent, { error: UNCONFIRMED("posts.publish") })
        const legacyBot = await readRpc(await legacyRpc(server.url, "tools/call", { name, arguments: args, _meta: MARK }, { token: "agent" }))
        assert.deepEqual(legacyBot.result.structuredContent, { error: AGENT("posts.publish") })

        assert.deepEqual(log.filter((l) => l.startsWith("execute")), ["execute:publish", "execute:update", "execute:update", "execute:publish"])
      })
      assert.deepEqual(
        events.slice(0, 4).map((e) => [e.command, e.outcome, e.actor?.kind, e.surface, e.approval]),
        [
          ["posts.publish", "denied", "human", "web", { required: true, method: "client", confirmed: false }],
          ["posts.publish", "success", "human", "web", { required: true, method: "client", confirmed: true }],
          ["posts.publish", "denied", "agent", "mcp", { required: true, method: "ask", confirmed: false }],
          ["posts.remove", "denied", "agent", "mcp", { required: true, method: "ask", confirmed: false }],
        ],
      )
    })
  }

  test("ask 방식 표면 (행위자 미지정 · mcp): 지금처럼 MRTR 확인. 확인 표시로는 통과하지 않는다. 설정 없는 서버 = web 주체도 MRTR", async () => {
    const elicit = (token: string, meta: Record<string, unknown> = {}): RpcOptions => ({ token, meta: { [CLIENT_CAPABILITIES_KEY]: { elicitation: {} }, ...meta } })
    const args = { name: "execute", arguments: { command: "posts.publish", args: { id: "p1" } } }
    const accept = { "ask-0": { action: "accept", content: { confirm: true } } }
    for (const [options, token] of [[{ approval }, "plain"], [{}, "human"]] as const) {
      await withHttp({ registry, auth, ...options }, async (server) => {
        log.length = 0
        const first = await result<any>(await rpc(server.url, "tools/call", args, elicit(token, MARK)))
        assert.equal(first.resultType, "input_required")
        assert.equal(first.inputRequests["ask-0"].method, "elicitation/create")
        assert.deepEqual(log, [])
        const done = await result<any>(await rpc(server.url, "tools/call", { ...args, inputResponses: accept }, elicit(token)))
        assert.equal(done.structuredContent.name, "publish")
        // elicitation 미선언 + 표시 = INPUT_UNAVAILABLE (표시를 보지 않는다)
        assert.equal(errorOf(await exec(server.url, "posts.publish", { id: "p1" }, { token, meta: MARK })).code, "INPUT_UNAVAILABLE")
        assert.deepEqual(log, ["execute:publish"])
      })
    }
  })

  test("task 명령어: 승인 부족 = task 를 만들지 않고 동기 APPROVAL_REQUIRED. 표시가 있으면 CreateTaskResult", async () => {
    await withHttp({ registry, auth, approval, state: memoryState() }, async (server) => {
      const tasks = { [CLIENT_CAPABILITIES_KEY]: { extensions: { [TASKS_EXTENSION]: {} } } }
      const refused = await exec(server.url, "jobs.rebuild", {}, webOf(tasks))
      assert.equal(refused.resultType, "complete")
      assert.equal(refused.taskId, undefined)
      assert.deepEqual(errorOf(refused), UNCONFIRMED("jobs.rebuild"))
      assert.deepEqual(errorOf(await exec(server.url, "jobs.rebuild", {}, botOf({ ...tasks, ...MARK }))), AGENT("jobs.rebuild"))
      assert.deepEqual(log, [])
      const created = await exec(server.url, "jobs.rebuild", {}, webOf({ ...tasks, ...MARK }))
      assert.equal(created.resultType, "task")
      for (let i = 0; i < 300; i++) {
        const task = await result<any>(await rpc(server.url, "tasks/get", { taskId: created.taskId }, webOf(tasks)))
        if (task.status === "completed") break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.deepEqual(log, ["execute:rebuild"])
    })
  })

  test("stdio: 요청 _meta 의 확인 표시 (2026-07-28 · 2025-11-25). 서버 주체의 표면 · 행위자로 판정", async () => {
    const person: Principal = { ...localPrincipal("alice"), surface: "web", actor: { kind: "human", id: "alice" } }
    const tool = { name: "execute", arguments: { command: "posts.publish", args: { id: "p1" } } }
    for (const [principal, expected] of [[person, undefined], [{ ...person, actor: { kind: "agent" } } as Principal, AGENT("posts.publish")]] as const) {
      const client = new StdioClient()
      const server = serveMcpStdio({ registry, principal, approval, stdin: client.stdin, stdout: client.stdout })
      try {
        const bare = await client.request<any>("tools/call", tool)
        assert.deepEqual(bare.structuredContent, { error: expected ?? UNCONFIRMED("posts.publish") })
        const marked = await client.request<any>("tools/call", tool, MARK)
        assert.deepEqual(marked.structuredContent, expected ? { error: expected } : { name: "publish", id: "p1", by: "alice", surface: "web" })
      } finally {
        client.stdin.end()
        await server.closed.catch(() => {})
      }
    }
    const legacy = new StdioClient()
    const server = serveMcpStdio({ registry, principal: person, approval, stdin: legacy.stdin, stdout: legacy.stdout })
    try {
      await legacy.legacy("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "web", version: "1" } })
      legacy.send({ method: "notifications/initialized" })
      assert.deepEqual((await legacy.legacy<any>("tools/call", tool)).structuredContent, { error: UNCONFIRMED("posts.publish") })
      assert.deepEqual((await legacy.legacy<any>("tools/call", { ...tool, _meta: MARK })).structuredContent, { name: "publish", id: "p1", by: "alice", surface: "web" })
    } finally {
      legacy.stdin.end()
      await server.closed.catch(() => {})
    }
  })

  test("help · tools/list: 조건식 = needsApproval \"conditional\" · \"may require confirmation\". 항상 필요 = requiresConfirmation (기존 표시)", async () => {
    const update = help(registry, "posts.update") as Record<string, any>
    assert.equal(update.requiresConfirmation, false)
    assert.equal(update.needsApproval, "conditional")
    assert.deepEqual(update.errors, ["INVALID_ARGUMENT", "UNAUTHENTICATED", "PERMISSION_DENIED", "INPUT_UNAVAILABLE", "INPUT_DECLINED"])
    const publish = help(registry, "posts.publish") as Record<string, any>
    assert.equal(publish.requiresConfirmation, true)
    assert.equal("needsApproval" in publish, false)
    assert.deepEqual(publish.errors, (help(registry, "posts.remove") as Record<string, any>).errors)
    const posts = help(registry, "posts") as unknown as { commands: Record<string, unknown>[] }
    assert.deepEqual(
      posts.commands.map((c) => [c.id, c.requiresConfirmation, c.needsApproval]),
      [
        ["posts.dynamic", false, "conditional"],
        ["posts.get", false, undefined],
        ["posts.guarded", false, "conditional"],
        ["posts.publish", true, undefined],
        ["posts.remove", true, undefined],
        ["posts.update", false, "conditional"],
      ],
    )
    await withHttp({ registry, auth }, async (server) => {
      const text = (await exec(server.url, "help", { target: "posts" }, { token: "plain" })).content[0]!.text
      assert.match(text, /posts\.update .*may require confirmation/)
      assert.match(text, /posts\.publish .*requires confirmation/)
      assert.doesNotMatch(text, /posts\.get .*confirmation/)
    })
    await withHttp({ registry, auth, tools: "command" }, async (server) => {
      const list = await result<{ tools: { name: string; _meta: Record<string, Record<string, unknown>>; annotations: Record<string, unknown> }[] }>(
        await rpc(server.url, "tools/list", {}, { token: "plain" }),
      )
      const meta = (name: string) => list.tools.find((t) => t.name === name)!._meta["dev.mext/command"]!
      assert.equal(meta("posts.update").needsApproval, "conditional")
      assert.equal(meta("posts.update").requiresConfirmation, false)
      assert.equal(meta("posts.publish").requiresConfirmation, true)
      assert.equal("needsApproval" in meta("posts.publish"), false)
      // MCP 표준 annotation 에는 승인 필드가 없다 (추가하지 않는다)
      assert.deepEqual(Object.keys(list.tools.find((t) => t.name === "posts.update")!.annotations).sort(), ["destructiveHint", "readOnlyHint", "title"])
    })
  })

  test("고객 CLI 내장 manifest 의 help = 서버 help (조건식 명령어 포함, 키 순서까지)", () => {
    const manifest = clientManifest(buildManifest(registry))
    for (const target of ["posts", "posts.update", "posts.publish", "posts.dynamic", "jobs.rebuild"]) {
      assert.deepEqual(manifestHelp(manifest, target), help(registry, target), target)
      assert.equal(JSON.stringify(manifestHelp(manifest, target)), JSON.stringify(help(registry, target)), target)
    }
  })
})

describe("승인: mext run · mext dev --stdio · 빌드 (fixtures/approval)", () => {
  async function mext(argv: string[], stdin: Readable = Readable.from([])): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = ""
    let stderr = ""
    const code = await runCli(argv, {
      cwd: FIXTURE,
      isTTY: false,
      env: {},
      stdin,
      stdout: { write: (s: string) => (stdout += s) },
      stderr: { write: (s: string) => (stderr += s) },
    })
    return { code, stdout, stderr }
  }
  let tmp: string
  let project: string
  let manifest: BuildManifest

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "mext-approval-"))
    project = join(tmp, "approval")
    cpSync(FIXTURE, project, { recursive: true })
    symlinkSync(join(root, "node_modules"), join(project, "node_modules"), "dir")
    manifest = (await buildProject({ cwd: project })).manifest
  })
  after(() => rmSync(tmp, { recursive: true, force: true })) 
  beforeEach(() => {
    state.events.length = 0
    state.ran.length = 0
    delete state.principal
  })

  test("mext run (cli = ask): --yes 로 승인, 없으면 exit 2 INPUT_UNAVAILABLE. 조건식 = 필요한 호출만. help 표시", async () => {
    const refused = await mext(["run", "posts", "publish", "--id", "p1", "--json"])
    assert.equal(refused.code, 2)
    assert.equal(JSON.parse(refused.stderr).code, "INPUT_UNAVAILABLE")
    const ok = await mext(["run", "posts", "publish", "--id", "p1", "--yes", "--json"])
    assert.equal(ok.code, 0, ok.stderr)
    assert.deepEqual(JSON.parse(ok.stdout), { id: "p1", published: true, by: null, surface: "cli" })

    assert.equal((await mext(["run", "posts", "update", "--id", "p1", "--json"])).code, 0)
    assert.equal((await mext(["run", "posts", "update", "--id", "p1", "--force", "--json"])).code, 2)
    assert.equal((await mext(["run", "posts", "update", "--id", "p1", "--force", "--yes", "--json"])).code, 0)
    assert.deepEqual(state.ran, ["publish:p1", "update:p1:false", "update:p1:true"])

    assert.match((await mext(["run", "posts", "update", "--help"])).stdout, /Safety: writes, may require confirmation \(--yes to approve\)/)
    assert.match((await mext(["run", "posts", "publish", "--help"])).stdout, /Safety: writes, requires confirmation \(--yes to approve\)/)
    assert.deepEqual(
      state.events.map((e) => [e.command, e.outcome, e.error?.code, e.approval]),
      [
        ["posts.publish", "error", "INPUT_UNAVAILABLE", { required: true, method: "ask", confirmed: false }],
        ["posts.publish", "success", undefined, { required: true, method: "ask", confirmed: true }],
        ["posts.update", "success", undefined, { required: false }],
        ["posts.update", "error", "INPUT_UNAVAILABLE", { required: true, method: "ask", confirmed: false }],
        ["posts.update", "success", undefined, { required: true, method: "ask", confirmed: true }],
      ],
    )
  })

  test("mext run: 로컬 주체가 agent 면 --yes 로도 승인 불가 = exit 77 APPROVAL_REQUIRED (human_required) · 감사 denied", async () => {
    state.principal = { ...localPrincipal("bot"), actor: { kind: "agent", id: "happy-bot" } }
    const refused = await mext(["run", "posts", "publish", "--id", "p1", "--yes", "--json"])
    assert.equal(refused.code, 77)
    assert.deepEqual(JSON.parse(refused.stderr), AGENT("posts.publish"))
    const text = await mext(["run", "posts", "publish", "--id", "p1", "--yes"])
    assert.equal(text.code, 77)
    assert.match(text.stderr, /needs approval from a person/)
    assert.equal((await mext(["run", "posts", "update", "--id", "p1", "--json"])).code, 0)
    assert.deepEqual(state.ran, ["update:p1:false"])
    assert.deepEqual(state.events.map((e) => [e.outcome, e.error?.code, e.actor?.kind]), [
      ["denied", "APPROVAL_REQUIRED", "agent"],
      ["denied", "APPROVAL_REQUIRED", "agent"],
      ["success", undefined, "agent"],
    ])
  })

  test("mext dev --stdio: mext.config.ts 의 approval 이 stdio 서버에 전달 (web 표면 주체 = 확인 표시)", async () => {
    state.principal = { ...localPrincipal("alice"), surface: "web", actor: { kind: "human", id: "alice" } }
    const client = new StdioClient()
    let stderr = ""
    const exit = runCli(["dev", "--stdio"], {
      cwd: FIXTURE,
      isTTY: false,
      env: {},
      stdin: client.stdin,
      stdout: { write: (s: string) => client.stdout.write(s) },
      stderr: { write: (s: string) => (stderr += s) },
    })
    const tool = { name: "execute", arguments: { command: "posts.publish", args: { id: "p9" } } }
    assert.deepEqual((await client.request<any>("tools/call", tool)).structuredContent, { error: UNCONFIRMED("posts.publish") })
    assert.deepEqual((await client.request<any>("tools/call", tool, MARK)).structuredContent, { id: "p9", published: true, by: "alice", surface: "web" })
    client.stdin.end()
    assert.equal(await exit, 0, stderr)
  })

  test("mext build: manifest.json = 항상 필요 requiresConfirmation · 조건식 needsApproval \"conditional\" (schemaVersion 1). lazy Registry 에서 같은 판정 · 같은 해시", async () => {
    const written = JSON.parse(readFileSync(join(project, ".mext/manifest.json"), "utf8")) as BuildManifest
    assert.equal(written.schemaVersion, 1)
    assert.deepEqual(
      written.commands.map((c) => [c.id, c.requiresConfirmation, c.needsApproval]),
      [
        ["posts.get", false, undefined],
        ["posts.publish", true, undefined],
        ["posts.update", false, "conditional"],
      ],
    )
    const source = await loadRegistry(join(FIXTURE, "commands"))
    assert.equal(written.manifestHash, registryManifestHash(source))
    assert.equal(manifest.manifestHash, written.manifestHash)

    const built = (await loadBuild(join(project, ".mext"))).registry
    assert.equal(registryManifestHash(built), written.manifestHash)
    assert.deepEqual(help(built, "posts.update"), help(source, "posts.update"))
    await invoke(built, "posts.update", { id: "p1" }, on(plain))
    await failure(invoke(built, "posts.update", { id: "p1", force: true }, on(plain)), "INPUT_UNAVAILABLE")
    await invoke(built, "posts.update", { id: "p1", force: true }, on(plain, { ask: yes }))
    assert.deepEqual(await failure(invoke(built, "posts.publish", { id: "p1" }, on(agent, { ask: yes })), "APPROVAL_REQUIRED"), AGENT("posts.publish"))
    assert.deepEqual(state.ran, ["update:p1:false", "update:p1:true"])
  })

  test("빌드 서버 (handler.js): config.auth · config.approval 로 같은 /mcp 에서 web = 확인 표시 실행 · 봇 = 거부", async () => {
    const handler = createFetchHandler(join(project, ".mext"))
    const post = async (token: string, meta: Record<string, unknown>, args: Record<string, unknown> = { id: "p1" }) => {
      const response = await handler.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${token}`,
            "MCP-Protocol-Version": VERSION,
            "Mcp-Method": "tools/call",
            "Mcp-Name": "execute",
            "Mcp-Param-Command": "posts.publish",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "execute",
              arguments: { command: "posts.publish", args },
              _meta: { "io.modelcontextprotocol/protocolVersion": VERSION, [CLIENT_CAPABILITIES_KEY]: {}, ...meta },
            },
          }),
        }),
      )
      return (await readRpc(response)).result.structuredContent
    }
    assert.deepEqual(await post("web", {}), { error: UNCONFIRMED("posts.publish") })
    assert.deepEqual(await post("web", MARK), { id: "p1", published: true, by: "user_1", surface: "web" })
    assert.deepEqual(await post("bot", MARK), { error: AGENT("posts.publish") })
    assert.deepEqual(state.ran, ["publish:p1"])
    assert.deepEqual(state.events.map((e) => [e.outcome, e.surface, e.actor?.kind, e.approval?.method, e.approval?.confirmed]), [
      ["denied", "web", "human", "client", false],
      ["success", "web", "human", "client", true],
      ["denied", "mcp", "agent", "ask", false],
    ])
  })
})

describe("승인 설정 형식", () => {
  test("mext.config.ts approval: surfaces 의 키 · 값 · 모르는 키", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mext-approval-config-"))
    try {
      const cases: [string, RegExp][] = [
        ["[]", /approval must be an object/],
        ["{ surface: {} }", /unknown approval key: surface/],
        ["{ surfaces: ['web'] }", /approval\.surfaces must be an object/],
        ["{ surfaces: { web: 'attest' } }", /approval\.surfaces\.web must be "ask", "client" or "url"/],
        ["{ surfaces: { web: true } }", /approval\.surfaces\.web must be "ask", "client" or "url"/],
        ["{ surfaces: { 'Web App': 'client' } }", /approval\.surfaces key "Web App" must be a surface name/],
      ]
      for (const [i, [value, message]] of cases.entries()) {
        const sub = join(dir, String(i))
        mkdirSync(sub)
        writeFileSync(join(sub, "mext.config.ts"), `export default { approval: ${value} }\n`)
        await assert.rejects(loadConfig(sub), (e: Error) => e instanceof TypeError && message.test(e.message), value)
      }
      const ok = join(dir, "ok")
      mkdirSync(ok)
      writeFileSync(join(ok, "mext.config.ts"), "export default { approval: { surfaces: { web: 'client', cli: 'ask', '*': 'ask' } } }\n")
      assert.deepEqual((await loadConfig(ok)).approval, { surfaces: { web: "client", cli: "ask", "*": "ask" } })
      const empty = join(dir, "empty")
      mkdirSync(empty)
      writeFileSync(join(empty, "mext.config.ts"), "export default { approval: {} }\n")
      assert.deepEqual((await loadConfig(empty)).approval, {})
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
