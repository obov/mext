import { after, before, beforeEach, describe, test } from "node:test"
import assert from "node:assert/strict"
import { cpSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { z } from "zod"
import {
  buildProject,
  CommandError,
  createRegistry,
  defineCommand,
  invoke,
  isMextError,
  loadRegistry,
  localPrincipal,
  memoryState,
  runCli,
  serveMcpStdio,
  TASKS_EXTENSION,
  type AuditEvent,
  type CommandContext,
  type InvokeOptions,
  type Principal,
  type Registry,
  type ToolExposure,
} from "@obov/mext"
import { loadBuild } from "@obov/mext/start"
import { state } from "./fixtures/boundary/state.ts"
import { call, CLIENT_CAPABILITIES_KEY, errorOf, exec, result, rpc, StdioClient, withHttp, type RpcOptions } from "./support/boundary.ts"

// 실행 가드 (spec §4 authorize): 입력 검증 뒤 · 확인 (requiresConfirmation) 과 execute 전.
// true 만 통과, 그 외 반환값 (undefined 포함) · 예외 = PERMISSION_DENIED (reason "authorize"). scopes 검사는 그 전에 그대로

const root = join(import.meta.dirname, "..")
const FIXTURE = join(import.meta.dirname, "fixtures/boundary")

/** 가드 · 핸들러 호출 기록 */
const log: string[] = []
/** guarded 명령어의 가드 반환값 · 예외 (테스트가 바꾼다) */
const verdict: { value?: unknown; error?: unknown } = {}

const commands = {
  // 승인: 사람 + 확인 플래그 (A5 형태)
  "posts.approve": defineCommand({
    description: "Approve a reviewed post",
    input: z.object({ id: z.string(), confirm: z.boolean().default(false) }),
    scopes: ["posts:approve"],
    audit: { target: (input) => ({ type: "post", id: input.id }) },
    authorize(input, ctx) {
      log.push(`guard:${input.id}:${String(input.confirm)}:${ctx.caller.surface}:${ctx.caller.actor?.kind ?? "-"}`)
      if (ctx.caller.actor?.kind !== "human") return false
      if (!input.confirm) throw new CommandError("CONFIRM_REQUIRED", "Pass confirm: true to approve.", { field: "confirm" })
      return true
    },
    execute({ id }, ctx) {
      log.push(`execute:${id}`)
      return { id, approvedBy: ctx.caller.actor?.id }
    },
  }),
  // 테스트가 정한 값 · 예외를 그대로 내는 가드
  "posts.guarded": defineCommand({
    description: "Guard result set by the test",
    input: z.object({ n: z.coerce.number().default(1) }),
    async authorize(input) {
      log.push(`guard:${typeof input.n}:${input.n}`)
      if (verdict.error !== undefined) throw verdict.error
      return verdict.value as boolean
    },
    execute: ({ n }) => {
      log.push("execute")
      return { n }
    },
  }),
  "posts.remove": defineCommand({
    description: "Remove a post",
    input: z.object({ id: z.string() }),
    destructive: true,
    requiresConfirmation: true,
    authorize: (_input, ctx) => {
      log.push("guard")
      return ctx.caller.actor?.kind === "human"
    },
    execute: ({ id }) => {
      log.push("execute")
      return { id, removed: true }
    },
  }),
  "posts.peek": defineCommand({
    description: "Read-only with a guard",
    input: z.object({}),
    readOnly: true,
    authorize: (_input, ctx) => ctx.caller.surface !== "mcp",
    execute: () => ({ ok: true }),
  }),
  "posts.asks": defineCommand({
    description: "Guard that asks",
    input: z.object({}),
    async authorize(_input, ctx) {
      return ctx.ask({ kind: "confirm", message: "Sure?" })
    },
    execute: () => ({ ok: true }),
  }),
  "jobs.rebuild": defineCommand({
    description: "Rebuild the site",
    input: z.object({}),
    task: true,
    authorize: (_input, ctx) => ctx.caller.actor?.kind === "human",
    execute: () => {
      log.push("execute")
      return { rebuilt: true }
    },
  }),
}

const registry = createRegistry({ commands: Object.entries(commands).map(([id, command]) => ({ id, command })) })

const human: Principal = { id: "user_1", kind: "token", scopes: ["*"], surface: "web", actor: { kind: "human", id: "user_1" } }
const agent: Principal = { id: "bot_1", kind: "token", scopes: ["*"], actor: { kind: "agent", id: "happy-bot" } }
const noScope: Principal = { ...human, id: "user_2", scopes: [] }
const TOKENS: Record<string, Principal> = { human, agent, noScope }
const auth = ({ authorization }: { authorization: string | undefined }): Principal => {
  const principal = TOKENS[(authorization ?? "").replace(/^Bearer\s+/i, "")]
  if (!principal) throw new Error("unknown token")
  return principal
}

async function denied(run: Promise<unknown>, code = "PERMISSION_DENIED"): Promise<Record<string, unknown> & { message: string }> {
  try {
    await run
  } catch (error) {
    assert.ok(isMextError(error), String(error))
    assert.equal(error.code, code)
    return error.toJSON() as never
  }
  throw new Error(`expected ${code}`)
}

const on = (principal: Principal, extra: Partial<InvokeOptions> = {}): InvokeOptions => ({ principal, transport: "http", ...extra })

beforeEach(() => {
  log.length = 0
  delete verdict.value
  delete verdict.error
})

describe("authorize: invoke", () => {
  test("가드가 검증된 입력 · ctx.caller 를 본다. false = PERMISSION_DENIED (reason authorize), execute 없음. true = 실행", async () => {
    assert.deepEqual(await denied(invoke(registry, "posts.approve", { id: "p1", confirm: true }, on(agent))), {
      code: "PERMISSION_DENIED",
      message: "posts.approve is not permitted for this caller.",
      command: "posts.approve",
      reason: "authorize",
      required_scopes: ["posts:approve"],
      held_scopes: ["*"],
    })
    const done = await invoke(registry, "posts.approve", { id: "p1", confirm: true }, on(human))
    assert.deepEqual(done.value, { id: "p1", approvedBy: "user_1" })
    assert.deepEqual(log, ["guard:p1:true:mcp:agent", "guard:p1:true:web:human", "execute:p1"])
  })

  test("CommandError = 그 message 로 PERMISSION_DENIED (code · details 미전달, onCommandError 없음)", async () => {
    const reported: unknown[] = []
    const error = await denied(
      invoke(registry, "posts.approve", { id: "p1" }, on(human, { instrumentation: { onCommandError: (e) => void reported.push(e) } })),
    )
    assert.deepEqual(error, {
      code: "PERMISSION_DENIED",
      message: "Pass confirm: true to approve.",
      command: "posts.approve",
      reason: "authorize",
      required_scopes: ["posts:approve"],
      held_scopes: ["*"],
    })
    assert.deepEqual(reported, [])
    // 기본값이 적용된 입력을 본다
    assert.deepEqual(log, ["guard:p1:false:web:human"])
  })

  test("통과 = true 만 (Promise 포함). undefined · 반환 없음 · 그 외 반환값 = 거부", async () => {
    verdict.value = true
    assert.deepEqual((await invoke(registry, "posts.guarded", { n: "7" }, on(human))).value, { n: 7 })
    for (const value of [undefined, false, null, 0, "", "yes", "true", 1, {}]) {
      verdict.value = value
      const error = await denied(invoke(registry, "posts.guarded", {}, on(human)))
      assert.equal(error.reason, "authorize", JSON.stringify(value))
    }
    assert.equal(log.filter((l) => l === "execute").length, 1)
    // 타입을 우회한 반환 없는 가드 (JS · any) 도 거부
    const silent = createRegistry({
      commands: [
        {
          id: "silent.guard",
          command: defineCommand({ description: "Guard returns nothing", input: z.object({}), authorize: (() => {}) as never, execute: () => "ran" }),
        },
      ],
    })
    assert.equal((await denied(invoke(silent, "silent.guard", {}, on(human)))).reason, "authorize")
    // 입력 = 스키마 출력 (coerce · default 적용 후)
    assert.equal(log[0], "guard:number:7")
  })

  test("그 외 예외 = 거부 (고정 문구, 원래 message 미포함) + onCommandError 1회 · cause 보존", async () => {
    const reported: [unknown, string][] = []
    const boom = new Error("db down: secret-host:5432")
    verdict.error = boom
    let caught: unknown
    try {
      await invoke(registry, "posts.guarded", {}, on(human, { instrumentation: { onCommandError: (e, info) => void reported.push([e, info.command]) } }))
    } catch (error) {
      caught = error
    }
    assert.ok(isMextError(caught, "PERMISSION_DENIED"))
    assert.equal(caught.message, "posts.guarded is not permitted for this caller.")
    assert.ok(!JSON.stringify(caught.toJSON()).includes("secret-host"))
    assert.equal(caught.cause, boom)
    assert.deepEqual(reported, [[boom, "posts.guarded"]])
    assert.ok(!log.includes("execute"))
  })

  test("순서: scopes 거부 (reason scope) · 입력 검증 실패 (INVALID_ARGUMENT) = 가드 호출 없음", async () => {
    assert.equal((await denied(invoke(registry, "posts.approve", { id: "p1", confirm: true }, on(noScope)))).reason, "scope")
    await denied(invoke(registry, "posts.approve", { confirm: true }, on(human)), "INVALID_ARGUMENT")
    await denied(invoke(registry, "posts.approve", { id: "p1" }, on(agent, { readOnly: true })))
    assert.deepEqual(log, [])
  })

  test("순서: 가드 → 확인. 거부 = 확인 요청 없음, 통과 = 확인 후 실행", async () => {
    const asked: string[] = []
    const ask = async (request: { kind: string }) => {
      asked.push(request.kind)
      return true
    }
    await denied(invoke(registry, "posts.remove", { id: "p1" }, on(agent, { ask })))
    assert.deepEqual([log, asked], [["guard"], []])
    assert.deepEqual((await invoke(registry, "posts.remove", { id: "p1" }, on(human, { ask }))).value, { id: "p1", removed: true })
    assert.deepEqual([log, asked], [["guard", "guard", "execute"], ["confirm"]])
  })

  test("mext 오류 (가드의 ctx.ask = INPUT_UNAVAILABLE) · 취소 후 예외는 바꾸지 않고 전파", async () => {
    await denied(invoke(registry, "posts.asks", {}, on(human)), "INPUT_UNAVAILABLE")
    assert.deepEqual((await invoke(registry, "posts.asks", {}, on(human, { ask: async () => true }))).value, { ok: true })
    await denied(invoke(registry, "posts.asks", {}, on(human, { ask: async () => false })))

    const controller = new AbortController()
    const aborted = new Error("stopped")
    const slow = createRegistry({
      commands: [
        {
          id: "slow.guard",
          command: defineCommand({
            description: "Guard aborted mid-way",
            input: z.object({}),
            async authorize() {
              controller.abort()
              throw aborted
            },
            execute: () => null,
          }),
        },
      ],
    })
    await assert.rejects(invoke(slow, "slow.guard", {}, on(human, { signal: controller.signal })), (error) => error === aborted)
  })

  test("감사: 가드 거부 = denied 1건 (입력 · target · 표면 · 행위자). readOnly 명령어 = 기본 대상 아님", async () => {
    const events: AuditEvent[] = []
    const audit = { sink: (event: AuditEvent) => void events.push(event) }
    await denied(invoke(registry, "posts.approve", { id: "p1", confirm: true }, on(agent, { audit })))
    await denied(invoke(registry, "posts.peek", {}, on(agent, { audit })))
    assert.equal(events.length, 1)
    const { at: _at, durationMs: _durationMs, ...event } = events[0]!
    assert.deepEqual(event, {
      command: "posts.approve",
      readOnly: false,
      surface: "mcp",
      transport: "http",
      actor: { kind: "agent", id: "happy-bot" },
      principal: { id: "bot_1", kind: "token" },
      outcome: "denied",
      error: { code: "PERMISSION_DENIED", message: "posts.approve is not permitted for this caller." },
      input: { id: "p1", confirm: true },
      target: { type: "post", id: "p1" },
    })
  })

  test("defineCommand: authorize 는 함수만. 없으면 Command 에 키 없음. 타입 = 입력 · 반환 추론 유지", () => {
    const base = { description: "x", input: z.object({ id: z.string() }), execute: () => 1 }
    assert.throws(() => defineCommand({ ...base, authorize: true as never }), /defineCommand: authorize must be a function/)
    assert.equal("authorize" in defineCommand(base), false)
    const typed = defineCommand({
      description: "x",
      input: z.object({ id: z.string(), confirm: z.boolean().default(false) }),
      authorize: (input, ctx) => {
        const id: string = input.id
        const confirm: boolean = input.confirm
        const context: CommandContext = ctx
        return id !== "" && confirm && context.caller.surface === "web"
      },
      execute: ({ id }) => ({ id, count: 1 }),
    })
    // 반환 없는 가드 · 값이 없을 수 있는 식을 그대로 돌려주는 가드 = 컴파일 오류 (tsc 가 @ts-expect-error 를 검사한다)
    const user: { isAdmin?: boolean } | undefined = undefined as { isAdmin?: boolean } | undefined
    defineCommand({
      ...base,
      // @ts-expect-error authorize 는 boolean 을 돌려줘야 한다 (반환 없음)
      authorize: () => {},
    })
    defineCommand({
      ...base,
      // @ts-expect-error authorize 는 boolean 을 돌려줘야 한다 (boolean | undefined)
      authorize: () => user?.isAdmin,
    })
    defineCommand({
      ...base,
      // @ts-expect-error authorize 는 boolean 을 돌려줘야 한다 (Promise<void>)
      authorize: async () => {},
    })
    defineCommand({ ...base, authorize: () => user?.isAdmin === true })
    type Returned = ReturnType<typeof typed.execute> extends { id: string; count: number } | Promise<{ id: string; count: number }> ? true : false
    const check: Returned = true
    assert.equal(check, true)
    assert.equal(typeof typed.authorize, "function")
  })
})

describe("authorize: MCP · 로컬 어댑터", () => {
  const modes: ToolExposure[] = ["execute", "split", "command"]

  for (const mode of modes) {
    test(`HTTP tools: ${mode} · 같은 /mcp 에서 행위자별 판정 (agent 거부 · human + confirm 실행), 감사 denied`, async () => {
      const events: AuditEvent[] = []
      await withHttp({ registry, auth, tools: mode, audit: { sink: (event) => void events.push(event) } }, async (server) => {
        const run = (command: string, args: Record<string, unknown>, who: RpcOptions, read = false) =>
          mode === "command"
            ? call(server.url, command, args, who)
            : exec(server.url, command, args, { ...who, tool: mode === "split" ? (read ? "query" : "mutate") : "execute" })
        const refused = errorOf(await run("posts.approve", { id: "p1", confirm: true }, { token: "agent" }))
        assert.deepEqual([refused.code, refused.reason, refused.message], ["PERMISSION_DENIED", "authorize", "posts.approve is not permitted for this caller."])
        const unconfirmed = errorOf(await run("posts.approve", { id: "p1" }, { token: "human" }))
        assert.deepEqual([unconfirmed.code, unconfirmed.message, unconfirmed.field], ["PERMISSION_DENIED", "Pass confirm: true to approve.", undefined])
        assert.equal(errorOf(await run("posts.approve", { id: "p1", confirm: true }, { token: "noScope" })).reason, "scope")
        const approved = await run("posts.approve", { id: "p1", confirm: true }, { token: "human" })
        assert.deepEqual(approved.structuredContent, { id: "p1", approvedBy: "user_1" })
        // readOnly 명령어의 가드 (split 의 query 도구)
        assert.equal(errorOf(await run("posts.peek", {}, { token: "agent" }, true)).reason, "authorize")
        assert.deepEqual((await run("posts.peek", {}, { token: "human" }, true)).structuredContent, { ok: true })
        assert.deepEqual(
          events.map((e) => [e.command, e.outcome, e.actor?.kind, e.surface, e.error?.code]),
          [
            ["posts.approve", "denied", "agent", "mcp", "PERMISSION_DENIED"],
            ["posts.approve", "denied", "human", "web", "PERMISSION_DENIED"],
            ["posts.approve", "denied", "human", "web", "PERMISSION_DENIED"],
            ["posts.approve", "success", "human", "web", undefined],
          ],
        )
      })
    })
  }

  test("MRTR: 가드 거부 = 확인 라운드 없이 PERMISSION_DENIED. 통과 = InputRequiredResult → 승인 라운드에서 다시 판정 후 실행", async () => {
    await withHttp({ registry, auth }, async (server) => {
      const elicit = (token: string): RpcOptions => ({ token, meta: { [CLIENT_CAPABILITIES_KEY]: { elicitation: {} } } })
      const args = { name: "execute", arguments: { command: "posts.remove", args: { id: "p1" } } }
      const refused = await result<any>(await rpc(server.url, "tools/call", args, elicit("agent")))
      assert.equal(refused.resultType, "complete")
      assert.equal(errorOf(refused).reason, "authorize")
      assert.deepEqual(log, ["guard"])

      const first = await result<any>(await rpc(server.url, "tools/call", args, elicit("human")))
      assert.equal(first.resultType, "input_required")
      const accept = { "ask-0": { action: "accept", content: { confirm: true } } }
      const done = await result<any>(
        await rpc(server.url, "tools/call", { ...args, inputResponses: accept, requestState: first.requestState }, elicit("human")),
      )
      assert.deepEqual(done.structuredContent, { id: "p1", removed: true })
      assert.deepEqual(log, ["guard", "guard", "guard", "execute"])
    })
  })

  test("task 명령어: 가드 거부 = task 를 만들지 않고 동기 PERMISSION_DENIED. 통과 = CreateTaskResult", async () => {
    await withHttp({ registry, auth, state: memoryState() }, async (server) => {
      const tasks = (token: string): RpcOptions => ({ token, meta: { [CLIENT_CAPABILITIES_KEY]: { extensions: { [TASKS_EXTENSION]: {} } } } })
      const refused = await exec(server.url, "jobs.rebuild", {}, tasks("agent"))
      assert.equal(refused.resultType, "complete")
      assert.equal(refused.taskId, undefined)
      assert.equal(errorOf(refused).reason, "authorize")
      assert.deepEqual(log, [])
      const created = await exec(server.url, "jobs.rebuild", {}, tasks("human"))
      assert.equal(created.resultType, "task")
      for (let i = 0; i < 300; i++) {
        const task = await result<any>(await rpc(server.url, "tasks/get", { taskId: created.taskId }, tasks("human")))
        if (task.status === "completed") break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.deepEqual(log, ["execute"])
    })
  })

  test("stdio: 서버 주체의 행위자 · 표면으로 판정", async () => {
    for (const [principal, expected] of [
      [{ ...localPrincipal("tester"), actor: { kind: "agent" } } as Principal, "PERMISSION_DENIED"],
      [{ ...localPrincipal("tester"), actor: { kind: "human", id: "tester" } } as Principal, undefined],
    ] as const) {
      const client = new StdioClient()
      const server = serveMcpStdio({ registry, principal, stdin: client.stdin, stdout: client.stdout })
      try {
        const value = await client.request<any>("tools/call", {
          name: "execute",
          arguments: { command: "posts.approve", args: { id: "p1", confirm: true } },
        })
        assert.equal(value.structuredContent.error?.code, expected)
        if (expected === undefined) assert.deepEqual(value.structuredContent, { id: "p1", approvedBy: "tester" })
      } finally {
        client.stdin.end()
        await server.closed.catch(() => {})
      }
    }
  })
})

describe("authorize: mext run · 빌드한 lazy Registry (fixtures/boundary 의 posts.approve)", () => {
  async function mext(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = ""
    let stderr = ""
    const code = await runCli(argv, {
      cwd: FIXTURE,
      isTTY: false,
      env: {},
      stdin: Readable.from([]),
      stdout: { write: (s: string) => (stdout += s) },
      stderr: { write: (s: string) => (stderr += s) },
    })
    return { code, stdout, stderr }
  }
  const local = (kind: "human" | "agent", scopes = ["*"]): Principal => ({ id: `local:${kind}`, kind: "local", scopes, actor: { kind, id: kind } })
  let tmp: string
  let built: Registry

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "mext-authorize-"))
    const project = join(tmp, "boundary")
    cpSync(FIXTURE, project, { recursive: true })
    symlinkSync(join(root, "node_modules"), join(project, "node_modules"), "dir")
    await buildProject({ cwd: project })
    built = (await loadBuild(join(project, ".mext"))).registry
  })
  after(() => rmSync(tmp, { recursive: true, force: true }))
  beforeEach(() => {
    state.events.length = 0
    state.approved = 0
    delete state.principal
  })

  test("mext run: 가드 거부 = exit 77 · PERMISSION_DENIED (reason authorize) · 감사 denied (입력 · target). 통과 = 실행", async () => {
    state.principal = local("agent")
    const refused = await mext(["run", "posts", "approve", "--id", "p1", "--version-hash", "abc", "--confirm", "--json"])
    assert.equal(refused.code, 77)
    const body = JSON.parse(refused.stderr)
    assert.deepEqual([body.code, body.reason, body.command], ["PERMISSION_DENIED", "authorize", "posts.approve"])

    state.principal = local("human")
    const unconfirmed = await mext(["run", "posts", "approve", "--id", "p1", "--version-hash", "abc", "--json"])
    assert.equal(unconfirmed.code, 77)
    assert.equal(JSON.parse(unconfirmed.stderr).message, "Pass confirm: true to approve.")

    const ok = await mext(["run", "posts", "approve", "--id", "p1", "--version-hash", "abc", "--confirm", "--json"])
    assert.equal(ok.code, 0, ok.stderr)
    assert.deepEqual(JSON.parse(ok.stdout), { id: "p1", versionHash: "abc", approvedBy: "human", surface: "cli" })
    assert.equal(state.approved, 1)

    // scopes 부족 = 가드보다 먼저 (reason scope)
    state.principal = local("human", [])
    const scope = await mext(["run", "posts", "approve", "--id", "p1", "--version-hash", "abc", "--confirm", "--json"])
    assert.deepEqual([scope.code, JSON.parse(scope.stderr).reason], [77, "scope"])

    assert.deepEqual(
      state.events.map((e) => [e.outcome, e.actor?.kind, e.error?.message, e.input, e.target]),
      [
        ["denied", "agent", "posts.approve is not permitted for this caller.", { id: "p1", versionHash: "abc", confirm: true }, { type: "post", id: "p1", version: "abc" }],
        ["denied", "human", "Pass confirm: true to approve.", { id: "p1", versionHash: "abc", confirm: false }, { type: "post", id: "p1", version: "abc" }],
        ["success", "human", undefined, { id: "p1", versionHash: "abc", confirm: true }, { type: "post", id: "p1", version: "abc" }],
        ["denied", "human", "posts.approve requires scopes: posts:approve.", undefined, undefined],
      ],
    )
  })

  test("lazy Registry (mext build → loadBuild): manifest 메타데이터에는 가드가 없고, 로드한 모듈의 authorize 로 판정", async () => {
    const source = await loadRegistry(join(FIXTURE, "commands"))
    assert.equal(typeof source.commands.get("posts.approve")!.command.authorize, "function")
    assert.equal("authorize" in built.commands.get("posts.approve")!.command, false)

    const refused = await denied(invoke(built, "posts.approve", { id: "p1", versionHash: "abc", confirm: true }, on(agent)))
    assert.equal(refused.reason, "authorize")
    assert.equal(state.approved, 0)
    const done = await invoke(built, "posts.approve", { id: "p1", versionHash: "abc", confirm: true }, on(human))
    assert.deepEqual(done.value, { id: "p1", versionHash: "abc", approvedBy: "user_1", surface: "web" })
    assert.equal(state.approved, 1)
  })
})
