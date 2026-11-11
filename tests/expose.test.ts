import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { z } from "zod"
import {
  buildProject,
  createRegistry,
  defineCommand,
  exposedRegistry,
  hasExposure,
  invoke,
  isExposedOn,
  isMextError,
  loadRegistry,
  localPrincipal,
  memoryState,
  registryManifestHash,
  runCli,
  serveMcpStdio,
  TASKS_EXTENSION,
  type AuditEvent,
  type BuildManifest,
  type Command,
  type Principal,
  type Registry,
  type ToolExposure,
} from "@obov/mext"
import { createFetchHandler, loadBuild } from "@obov/mext/start"
import {
  call,
  CLIENT_CAPABILITIES_KEY,
  CLIENT_INFO_KEY,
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

// 표면별 노출 (spec §4 expose): 판정 = 요청 주체의 표면 (principal.surface, 없으면 어댑터 기본).
// 숨긴 표면에서는 목록 (help · tools/list · manifestHash) 에 없고 호출 = 없는 명령어와 같은 응답.
// 구분 불가 검증 = "숨긴 명령어를 뺀 Registry (twin)" 의 응답과 비교

const root = join(import.meta.dirname, "..")
const FIXTURE = join(import.meta.dirname, "fixtures/expose")

const ran: string[] = []

/** plain = expose 를 쓰지 않는 정의 (비교용 Registry) */
function definitions(plain = false): Record<string, Command<any, any>> {
  const run = (id: string) => (_input: unknown, ctx: { caller: { surface: string } }) => {
    ran.push(`${id}@${ctx.caller.surface}`)
    return { id, surface: ctx.caller.surface }
  }
  return {
    "posts.get": defineCommand({ description: "Get a post", input: z.object({ id: z.string() }), readOnly: true, execute: run("posts.get") }),
    "posts.publish": defineCommand({
      description: "Publish a post",
      input: z.object({ id: z.string() }),
      aliases: ["release"],
      execute: run("posts.publish"),
    }),
    // 허용 목록: 사람 표면 (cli · web) 에만
    "posts.approve": defineCommand({
      description: "Approve a post for publishing",
      input: z.object({ id: z.string() }),
      aliases: ["ok"],
      expose: { "*": false, cli: true, web: true },
      execute: run("posts.approve"),
    }),
    // 숨김 목록: mcp 에서만 숨긴다
    "posts.stats": defineCommand({
      description: "Internal post statistics",
      input: z.object({}),
      readOnly: true,
      expose: { mcp: false },
      execute: run("posts.stats"),
    }),
    "review.sign": defineCommand({ description: "Sign a review", input: z.object({}), expose: { mcp: false }, execute: run("review.sign") }),
    "jobs.rebuild": defineCommand({
      description: "Rebuild the site",
      input: z.object({}),
      task: true,
      expose: { mcp: false },
      execute: run("jobs.rebuild"),
    }),
    "ops.sync": defineCommand({
      description: "Sync the search index",
      input: z.object({}),
      ...(plain ? {} : { expose: { cli: false } }),
      execute: run("ops.sync"),
    }),
  }
}

const MCP_HIDDEN = ["jobs.rebuild", "posts.approve", "posts.stats", "review.sign"]

function registryOf(keep: (id: string) => boolean = () => true, plain = false): Registry {
  return createRegistry({
    commands: Object.entries(definitions(plain))
      .filter(([id]) => keep(id))
      .map(([id, command]) => ({ id, command })),
  })
}

/** 전체 Registry · mcp 표면에서 숨긴 명령어가 처음부터 없고 expose 도 쓰지 않는 Registry */
const full = registryOf()
const twin = registryOf((id) => !MCP_HIDDEN.includes(id), true)

const TOKENS: Record<string, Principal> = {
  // 웹앱 (사람): auth 가 논리 표면 web 을 정한다
  web: { id: "user_1", kind: "token", scopes: ["*"], surface: "web", actor: { kind: "human", id: "user_1" } },
  // 봇 (에이전트): 표면을 정하지 않음 = 어댑터 기본 mcp
  bot: { id: "bot_1", kind: "token", scopes: ["*"], actor: { kind: "agent", id: "happy-bot" } },
}
const auth = ({ authorization }: { authorization: string | undefined }): Principal => {
  const principal = TOKENS[(authorization ?? "").replace(/^Bearer\s+/i, "")]
  if (!principal) throw new Error("unknown token")
  return principal
}
const web: RpcOptions = { token: "web" }
const bot: RpcOptions = { token: "bot" }
/** 클라이언트가 신고하는 값으로 web 인 척 (auth 는 Authorization 만 본다) */
const spoof: RpcOptions = {
  token: "bot",
  headers: { "X-Mext-Surface": "web", "X-Surface": "web", "User-Agent": "web" },
  meta: { [CLIENT_INFO_KEY]: { name: "web", version: "1.0.0" } },
}

async function unknownCommand(run: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await run
  } catch (error) {
    assert.ok(isMextError(error), String(error))
    assert.equal(error.code, "UNKNOWN_COMMAND")
    return error.toJSON() as unknown as Record<string, unknown>
  }
  throw new Error("expected UNKNOWN_COMMAND")
}

/** HTTP 응답의 비교 대상: 상태 · Content-Type · JSON-RPC 본문 (id 제외) */
async function shape(response: Promise<Response> | Response): Promise<{ status: number; type: string; body: unknown }> {
  const res = await response
  const type = (res.headers.get("content-type") ?? "").split(";")[0]!
  const { id: _id, ...body } = (await readRpc(res)) as { id?: unknown }
  return { status: res.status, type, body }
}

describe("expose: 판정 · defineCommand", () => {
  test("isExposedOn = expose[surface] → expose['*'] → true", () => {
    assert.equal(isExposedOn(undefined, "mcp"), true)
    assert.equal(isExposedOn({ mcp: false }, "mcp"), false)
    assert.equal(isExposedOn({ mcp: false }, "cli"), true)
    assert.equal(isExposedOn({ mcp: false }, "web"), true)
    assert.equal(isExposedOn({ "*": false, cli: true }, "cli"), true)
    assert.equal(isExposedOn({ "*": false, cli: true }, "mcp"), false)
    assert.equal(isExposedOn({ "*": false, cli: true }, "http-action"), false)
    assert.equal(isExposedOn({ "*": true, stdio: false }, "stdio"), false)
    // 표면 이름이 Object.prototype 의 키여도 own 키만 본다
    assert.equal(isExposedOn({ "*": false }, "constructor"), false)
  })

  test("defineCommand: expose 보존 (frozen) · 빈 객체 = 없음 · 형식 오류 = TypeError", () => {
    const base = { description: "x", input: z.object({}), execute: () => null }
    const command = defineCommand({ ...base, expose: { mcp: false, web: true } })
    assert.deepEqual(command.expose, { mcp: false, web: true })
    assert.ok(Object.isFrozen(command.expose))
    assert.equal("expose" in defineCommand({ ...base, expose: {} }), false)
    assert.equal("expose" in defineCommand(base), false)
    assert.throws(() => defineCommand({ ...base, expose: { mcp: "no" } as never }), /defineCommand: expose\.mcp must be a boolean/)
    assert.throws(() => defineCommand({ ...base, expose: { "Web App": true } }), /defineCommand: expose key "Web App" must be a surface name/)
    assert.throws(() => defineCommand({ ...base, expose: ["mcp"] as never }), /defineCommand: expose must be an object/)
  })

  test("exposedRegistry: 숨길 명령어가 없으면 같은 객체. 숨긴 명령어 · 별칭 · 빈 네임스페이스가 없는 보기 (같은 숨김 집합 = 같은 보기)", () => {
    const plain = registryOf((id) => id === "posts.get" || id === "posts.publish")
    assert.equal(hasExposure(plain), false)
    assert.equal(exposedRegistry(plain, "mcp"), plain)
    assert.equal(hasExposure(full), true)
    assert.equal(exposedRegistry(full, "web"), full)

    const mcp = exposedRegistry(full, "mcp")
    assert.deepEqual([...mcp.commands.keys()], [...twin.commands.keys()])
    assert.deepEqual([...mcp.aliases.keys()], [...twin.aliases.keys()])
    assert.deepEqual([...mcp.namespaces.keys()].sort(), [...twin.namespaces.keys()].sort())
    assert.deepEqual(mcp.namespaces.get("posts")!.commands, twin.namespaces.get("posts")!.commands)
    assert.equal(exposedRegistry(full, "mcp"), mcp)
    assert.equal(registryManifestHash(mcp), registryManifestHash(twin))
    assert.notEqual(registryManifestHash(mcp), registryManifestHash(full))

    const cli = exposedRegistry(full, "cli")
    assert.equal(cli.commands.has("ops.sync"), false)
    assert.equal(cli.namespaces.has("ops"), false)
    assert.equal(cli.commands.has("posts.approve"), true)
    // 이름 없는 새 표면 = "*" 규칙 (허용 목록의 명령어는 숨김)
    assert.deepEqual(
      [...full.commands.keys()].filter((id) => !exposedRegistry(full, "http-action").commands.has(id)),
      ["posts.approve"],
    )
  })
})

describe("expose: invoke (서버 강제)", () => {
  const options = (surface: string | undefined, transport: "local" | "http" | "stdio") => ({
    principal: { ...localPrincipal("tester"), ...(surface !== undefined ? { surface } : {}) },
    transport,
  })

  test("숨긴 표면 = UNKNOWN_COMMAND, 본문 = 그 명령어가 없는 Registry 와 같음 (ID · 별칭 · suggested). 실행 · 감사 이벤트 없음", async () => {
    const events: AuditEvent[] = []
    const audit = { sink: (event: AuditEvent) => void events.push(event), includeReadOnly: true }
    ran.length = 0
    for (const id of ["posts.approve", "posts.ok", "posts.stats", "review.sign", "jobs.rebuild", "posts.approv", "review"]) {
      const hidden = await unknownCommand(invoke(full, id, { id: "p1" }, { ...options(undefined, "http"), audit }))
      const missing = await unknownCommand(invoke(twin, id, { id: "p1" }, options(undefined, "http")))
      assert.deepEqual(hidden, missing, id)
    }
    assert.deepEqual(ran, [])
    assert.deepEqual(events, [])
    // 보이는 표면에서는 오타의 suggested 에 나온다
    const typo = await unknownCommand(invoke(full, "posts.approv", {}, options(undefined, "local")))
    assert.ok(JSON.stringify(typo).includes("posts.approve"), JSON.stringify(typo))
  })

  test("어댑터 기본 표면 (local = cli · http = mcp · stdio = stdio) 과 principal.surface 로 판정", async () => {
    const visible = async (id: string, surface: string | undefined, transport: "local" | "http" | "stdio"): Promise<boolean> => {
      try {
        await invoke(full, id, { id: "p1" }, options(surface, transport))
        return true
      } catch (error) {
        assert.ok(isMextError(error) && error.code === "UNKNOWN_COMMAND", String(error))
        return false
      }
    }
    const table: [string, string | undefined, "local" | "http" | "stdio", boolean][] = [
      ["posts.approve", undefined, "local", true],
      ["posts.approve", undefined, "http", false],
      ["posts.approve", undefined, "stdio", false],
      ["posts.approve", "web", "http", true],
      ["posts.approve", "kiosk", "local", false],
      ["ops.sync", undefined, "local", false],
      ["ops.sync", undefined, "http", true],
      ["ops.sync", undefined, "stdio", true],
      ["ops.sync", "cli", "http", false],
      ["posts.stats", undefined, "http", false],
      ["posts.stats", undefined, "stdio", true],
      ["posts.publish", undefined, "http", true],
      ["posts.publish", "kiosk", "stdio", true],
    ]
    for (const [id, surface, transport, expected] of table) {
      assert.equal(await visible(id, surface, transport), expected, `${id} surface=${surface} transport=${transport}`)
    }
  })
})

describe("expose: MCP HTTP (같은 POST /mcp, 요청별 호출자 기준)", () => {
  const tasksCap = { [CLIENT_CAPABILITIES_KEY]: { extensions: { [TASKS_EXTENSION]: {} } } }
  const modes: ToolExposure[] = ["execute", "split", "command"]

  /** 숨긴 명령어 · 별칭 · 없는 명령어 호출 (노출 방식별 도구) */
  function calls(mode: ToolExposure): { name: string; arguments: Record<string, unknown> }[] {
    const targets = ["posts.approve", "posts.ok", "posts.stats", "review.sign", "jobs.rebuild", "posts.nope"]
    if (mode === "command") return targets.map((name) => ({ name, arguments: { id: "p1" } }))
    const tools = mode === "split" ? ["query", "mutate"] : ["execute"]
    return tools.flatMap((name) => [
      ...targets.map((command) => ({ name, arguments: { command, args: { id: "p1" } } })),
      { name, arguments: { command: "help", args: { target: "review" } } },
      { name, arguments: { command: "help", args: { target: "posts.approve" } } },
      { name, arguments: { command: "help" } },
      { name, arguments: { command: "help", args: { target: "posts" } } },
    ])
  }

  for (const mode of modes) {
    test(`tools: ${mode} · 기본 표면 (mcp) 주체 = 숨긴 명령어가 없는 서버와 같은 응답 (목록 · help · 호출 · manifestHash · Content-Type). 신고 값으로 바뀌지 않음`, async () => {
      const serve = (registry: Registry, run: (url: string) => Promise<void>) =>
        withHttp({ registry, auth, tools: mode, state: memoryState() }, (server) => run(server.url))
      await serve(full, async (url) => {
        await serve(twin, async (twinUrl) => {
          ran.length = 0
          for (const who of [bot, spoof]) {
            // 목록: 캐시 범위만 다르다 (expose 를 쓰는 서버 = private)
            for (const method of ["tools/list", "server/discover"]) {
              const mine = await result<Record<string, unknown>>(await rpc(url, method, {}, who))
              const theirs = await result<Record<string, unknown>>(await rpc(twinUrl, method, {}, who))
              assert.equal(mine.cacheScope, "private", method)
              assert.equal(theirs.cacheScope, "public", method)
              assert.deepEqual({ ...mine, cacheScope: "" }, { ...theirs, cacheScope: "" }, method)
              const text = JSON.stringify(mine)
              for (const word of ["approve", "stats", "review", "rebuild", TASKS_EXTENSION]) assert.ok(!text.includes(word), `${method}: ${word}`)
            }
            // 호출: 일반 · task 선언 + progressToken (task 명령어 여부가 응답 형식으로 드러나지 않는다)
            for (const meta of [who.meta ?? {}, { ...who.meta, ...tasksCap, progressToken: "t1" }]) {
              for (const params of calls(mode)) {
                const mine = await shape(rpc(url, "tools/call", params, { ...who, meta }))
                const theirs = await shape(rpc(twinUrl, "tools/call", params, { ...who, meta }))
                assert.deepEqual(mine, theirs, `${JSON.stringify(params)} ${JSON.stringify(meta)}`)
              }
            }
          }
          assert.deepEqual(ran, [])
          // task 메서드: 보이는 task 명령어가 없는 주체에게는 tasks 확장이 없는 서버와 같음
          const lookup = { taskId: "00000000-0000-4000-8000-000000000000" }
          assert.deepEqual(
            await shape(rpc(url, "tasks/get", lookup, { ...bot, meta: tasksCap })),
            await shape(rpc(twinUrl, "tasks/get", lookup, { ...bot, meta: tasksCap })),
          )
          // 2025-11-25 요청도 같음
          const legacyCall = { name: mode === "command" ? "posts.approve" : mode === "split" ? "mutate" : "execute", arguments: mode === "command" ? { id: "p1" } : { command: "posts.approve", args: { id: "p1" } } }
          assert.deepEqual(await shape(legacyRpc(url, "tools/call", legacyCall, bot)), await shape(legacyRpc(twinUrl, "tools/call", legacyCall, bot)))
          assert.deepEqual(await shape(legacyRpc(url, "tools/list", {}, bot)), await shape(legacyRpc(twinUrl, "tools/list", {}, bot)))
          assert.deepEqual(ran, [])
        })
      })
    })

    test(`tools: ${mode} · auth 가 surface: "web" 을 준 주체 = 같은 URL 에서 전체 목록 · 실행 (manifestHash = 전체)`, async () => {
      await withHttp({ registry: full, auth, tools: mode, state: memoryState() }, async (server) => {
        const list = await result<{ tools: { name: string; description: string }[]; cacheScope: string }>(await rpc(server.url, "tools/list", {}, web))
        assert.equal(list.cacheScope, "private")
        assert.ok(JSON.stringify(list).includes("posts.approve"))
        const hashOf = async (who: RpcOptions) =>
          (await result<{ _meta?: Record<string, unknown> }>(await rpc(server.url, "server/discover", {}, who)))._meta?.["dev.mext/manifestHash"]
        assert.equal(await hashOf(web), registryManifestHash(full))
        assert.equal(await hashOf(bot), registryManifestHash(twin))

        ran.length = 0
        const run = (command: string, tool: string) =>
          mode === "command" ? call(server.url, command, { id: "p1" }, web) : exec(server.url, command, { id: "p1" }, { ...web, tool })
        const write = mode === "split" ? "mutate" : "execute"
        const read = mode === "split" ? "query" : "execute"
        const approved = await run("posts.approve", write)
        assert.deepEqual(approved.structuredContent, { id: "posts.approve", surface: "web" })
        assert.equal(approved._meta?.["dev.mext/manifestHash"], registryManifestHash(full))
        assert.deepEqual((await run("posts.stats", read)).structuredContent, { id: "posts.stats", surface: "web" })
        assert.deepEqual((await run("review.sign", write)).structuredContent, { id: "review.sign", surface: "web" })
        if (mode !== "command") {
          assert.deepEqual((await run("posts.ok", write)).structuredContent, { id: "posts.approve", surface: "web" })
          const help = await exec(server.url, "help", { target: "review" }, { ...web, tool: read })
          assert.ok(JSON.stringify(help.structuredContent).includes("review.sign"))
        }
        // 2025-11-25 요청
        const legacyCall = { name: mode === "command" ? "posts.approve" : write, arguments: mode === "command" ? { id: "p1" } : { command: "posts.approve", args: { id: "p1" } } }
        const legacy = await readRpc(await legacyRpc(server.url, "tools/call", legacyCall, web))
        assert.deepEqual(legacy.result.structuredContent, { id: "posts.approve", surface: "web" })

        // 보이는 주체에게는 task 확장 그대로: 선언 · CreateTaskResult · 완료 결과의 manifestHash = 전체
        const tasks = { ...web, meta: tasksCap }
        const discover = await result<{ capabilities: { extensions?: Record<string, unknown> } }>(await rpc(server.url, "server/discover", {}, tasks))
        assert.ok(discover.capabilities.extensions?.[TASKS_EXTENSION])
        const created = mode === "command" ? await call(server.url, "jobs.rebuild", {}, tasks) : await exec(server.url, "jobs.rebuild", {}, { ...tasks, tool: write })
        assert.equal(created.resultType, "task")
        let task: any
        for (let i = 0; i < 300; i++) {
          task = await result<any>(await rpc(server.url, "tasks/get", { taskId: created.taskId }, tasks))
          if (task.status === "completed") break
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        assert.deepEqual(task.result.structuredContent, { id: "jobs.rebuild", surface: "web" })
        assert.equal(task.result._meta?.["dev.mext/manifestHash"], registryManifestHash(full))
        assert.ok(ran.includes("posts.approve@web") && ran.includes("jobs.rebuild@web"), ran.join(" "))
      })
    })
  }

  test("expose 를 쓰지 않는 Registry = 주체와 무관하게 같은 목록 · cacheScope public · 지정한 manifestHash 그대로", async () => {
    const plain = registryOf((id) => id === "posts.get" || id === "posts.publish")
    await withHttp({ registry: plain, auth, manifestHash: "fixed-hash" }, async (server) => {
      const lists = []
      for (const who of [web, bot]) {
        for (const method of ["tools/list", "server/discover"]) {
          const value = await result<{ cacheScope: string; _meta?: Record<string, unknown> }>(await rpc(server.url, method, {}, who))
          assert.equal(value.cacheScope, "public", method)
          if (method === "tools/list") lists.push(value)
          else assert.equal(value._meta?.["dev.mext/manifestHash"], "fixed-hash")
        }
      }
      assert.deepEqual(lists[0], lists[1])
    })
  })

  test("auth 없는 HTTP 서버 (anonymous) = 기본 표면 mcp 로 판정", async () => {
    await withHttp({ registry: full }, async (server) => {
      assert.equal(errorOf(await exec(server.url, "posts.approve", { id: "p1" })).code, "UNKNOWN_COMMAND")
      assert.equal(errorOf(await exec(server.url, "posts.stats")).code, "UNKNOWN_COMMAND")
      assert.deepEqual((await exec(server.url, "posts.get", { id: "p1" })).structuredContent, { id: "posts.get", surface: "mcp" })
      // 보이는 변경 명령어 = 기존 anonymous 규칙 (있는 명령어의 PERMISSION_DENIED)
      assert.equal(errorOf(await exec(server.url, "ops.sync")).code, "PERMISSION_DENIED")
    })
  })
})

describe("expose: stdio", () => {
  async function withStdio(principal: Principal | undefined, run: (client: StdioClient) => Promise<void>): Promise<void> {
    const client = new StdioClient()
    const server = serveMcpStdio({ registry: full, ...(principal ? { principal } : {}), stdin: client.stdin, stdout: client.stdout })
    try {
      await run(client)
    } finally {
      client.stdin.end()
      await server.closed.catch(() => {})
    }
  }
  const tool = (command: string, args: Record<string, unknown> = {}) => ({ name: "execute", arguments: { command, args } })

  test("기본 주체 = 표면 stdio: 허용 목록 밖의 명령어 숨김, mcp · cli 에서만 숨긴 명령어는 보임 (2026 · 2025 요청)", async () => {
    await withStdio(undefined, async (client) => {
      const list = await client.request<{ tools: { description: string }[] }>("tools/list")
      assert.ok(!JSON.stringify(list).includes("posts.approve"))
      const root = await client.request<any>("tools/call", tool("help"))
      const ids = JSON.stringify(root.structuredContent)
      assert.ok(ids.includes("ops") && ids.includes("review") && !ids.includes("approve"), ids)
      assert.equal((await client.request<any>("tools/call", tool("posts.approve", { id: "p1" }))).structuredContent.error.code, "UNKNOWN_COMMAND")
      assert.deepEqual((await client.request<any>("tools/call", tool("ops.sync"))).structuredContent, { id: "ops.sync", surface: "stdio" })
      assert.deepEqual((await client.request<any>("tools/call", tool("posts.stats"))).structuredContent, { id: "posts.stats", surface: "stdio" })
    })
    await withStdio(undefined, async (client) => {
      await client.legacy("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "web", version: "1" } })
      client.send({ method: "notifications/initialized" })
      assert.equal((await client.legacy<any>("tools/call", tool("posts.approve", { id: "p1" }))).structuredContent.error.code, "UNKNOWN_COMMAND")
      assert.ok(!JSON.stringify(await client.legacy("tools/list")).includes("posts.approve"))
    })
  })

  test("principal.surface 를 정한 stdio 서버 = 그 표면으로 판정", async () => {
    await withStdio({ ...localPrincipal("tester"), surface: "cli" }, async (client) => {
      assert.deepEqual((await client.request<any>("tools/call", tool("posts.approve", { id: "p1" }))).structuredContent, {
        id: "posts.approve",
        surface: "cli",
      })
      assert.equal((await client.request<any>("tools/call", tool("ops.sync"))).structuredContent.error.code, "UNKNOWN_COMMAND")
    })
  })
})

describe("expose: 로컬 실행 (mext run · mext dev --stdio)", () => {
  async function mext(argv: string[], surface?: string): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = ""
    let stderr = ""
    const previous = process.env.EXPO_SURFACE
    if (surface === undefined) delete process.env.EXPO_SURFACE
    else process.env.EXPO_SURFACE = surface
    try {
      const code = await runCli(argv, {
        cwd: FIXTURE,
        isTTY: false,
        env: {},
        stdin: Readable.from([]),
        stdout: { write: (s: string) => (stdout += s) },
        stderr: { write: (s: string) => (stderr += s) },
      })
      return { code, stdout, stderr }
    } finally {
      if (previous === undefined) delete process.env.EXPO_SURFACE
      else process.env.EXPO_SURFACE = previous
    }
  }

  test("mext run = 표면 cli: cli 에서 숨긴 명령어 · 네임스페이스가 help 에 없고 실행 = exit 2 UNKNOWN_COMMAND (없는 명령어와 같음)", async () => {
    const help = await mext(["run", "help", "--json"])
    assert.equal(help.code, 0, help.stderr)
    assert.ok(!help.stdout.includes("ops") && help.stdout.includes("posts"), help.stdout)
    const text = await mext(["run", "help"])
    assert.ok(!text.stdout.includes("ops"), text.stdout)
    const posts = JSON.parse((await mext(["run", "help", "posts", "--json"])).stdout)
    assert.deepEqual(posts.commands.map((c: { id: string }) => c.id), ["posts.approve", "posts.get", "posts.publish"])

    const hidden = await mext(["run", "ops", "sync", "--json"])
    const missing = await mext(["run", "opz", "sync", "--json"])
    assert.equal(hidden.code, 2)
    assert.equal(missing.code, 2)
    const hiddenError = JSON.parse(hidden.stderr)
    const missingError = JSON.parse(missing.stderr)
    assert.equal(hiddenError.code, "UNKNOWN_COMMAND")
    assert.deepEqual(JSON.parse(hidden.stderr.replaceAll("ops", "opz")), missingError)
    assert.equal(hidden.stdout, "")
    assert.equal((await mext(["run", "help", "ops", "--json"])).code, 2)
    assert.equal((await mext(["run", "ops", "sync", "--help"])).code, 2)

    const approved = await mext(["run", "posts", "approve", "--id", "p1", "--json"])
    assert.equal(approved.code, 0, approved.stderr)
    assert.deepEqual(JSON.parse(approved.stdout), { id: "p1", approved: true, surface: "cli" })
    assert.equal((await mext(["run", "posts", "ok", "--id", "p1", "--json"])).code, 0)
  })

  test("localPrincipal 이 다른 표면을 정하면 그 표면으로 판정 (help · 실행)", async () => {
    const help = await mext(["run", "help", "posts", "--json"], "kiosk")
    assert.deepEqual(JSON.parse(help.stdout).commands.map((c: { id: string }) => c.id), ["posts.get", "posts.publish"])
    assert.equal((await mext(["run", "posts", "approve", "--id", "p1", "--json"], "kiosk")).code, 2)
    assert.equal((await mext(["run", "posts", "ok", "--id", "p1", "--json"], "kiosk")).code, 2)
    const sync = await mext(["run", "ops", "sync", "--json"], "kiosk")
    assert.deepEqual(JSON.parse(sync.stdout), { synced: true, surface: "kiosk" })
  })

  test("mext dev --stdio = 표면 stdio: cli 에서만 숨긴 명령어는 보이고 허용 목록 밖의 명령어는 숨김", async () => {
    const client = new StdioClient()
    let stderr = ""
    delete process.env.EXPO_SURFACE
    const exit = runCli(["dev", "--stdio"], {
      cwd: FIXTURE,
      isTTY: false,
      env: {},
      stdin: client.stdin,
      stdout: { write: (s: string) => client.stdout.write(s) },
      stderr: { write: (s: string) => (stderr += s) },
    })
    const sync = await client.request<any>("tools/call", { name: "execute", arguments: { command: "ops.sync", args: {} } })
    assert.deepEqual(sync.structuredContent, { synced: true, surface: "stdio" })
    const approve = await client.request<any>("tools/call", { name: "execute", arguments: { command: "posts.approve", args: { id: "p1" } } })
    assert.equal(approve.structuredContent.error.code, "UNKNOWN_COMMAND")
    client.stdin.end()
    assert.equal(await exit, 0, stderr)
  })
})

describe("expose: mext build (manifest · 고객 CLI · 빌드 서버 · 로컬 bin)", () => {
  interface Run {
    code: number
    stdout: string
    stderr: string
  }
  let tmp: string
  let remote: string
  let local: string
  let source: Registry
  let manifest: BuildManifest

  function node(file: string, argv: string[], cwd: string, env: Record<string, string> = {}): Promise<Run> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [file, ...argv], { cwd, env: { ...process.env, ...env } })
      let stdout = ""
      let stderr = ""
      child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c))
      child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c))
      child.on("error", reject)
      child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }))
      child.stdin.end("")
    })
  }

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "mext-expose-"))
    remote = join(tmp, "remote")
    local = join(tmp, "local")
    for (const dir of [remote, local]) {
      cpSync(FIXTURE, dir, { recursive: true })
      symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir")
    }
    // 로컬 bin 형태 (cli.local): 같은 명령어, 핸들러를 이 PC 에서 실행
    writeFileSync(
      join(local, "mext.config.ts"),
      readFileSync(join(FIXTURE, "mext.config.ts"), "utf8").replace('url: "http://127.0.0.1:9/mcp"', "local: true"),
    )
    source = await loadRegistry(join(FIXTURE, "commands"))
    manifest = (await buildProject({ cwd: remote })).manifest
    await buildProject({ cwd: local })
  })
  after(() => rmSync(tmp, { recursive: true, force: true }))

  test(".mext/manifest.json: 전체 명령어 + 명령어별 expose, manifestHash = 전체 기준 (expose 값은 해시에 없음)", () => {
    const written = JSON.parse(readFileSync(join(remote, ".mext/manifest.json"), "utf8")) as BuildManifest
    assert.equal(written.schemaVersion, 1)
    assert.deepEqual(
      written.commands.map((c) => [c.id, c.expose]),
      [
        ["ops.sync", { cli: false }],
        ["posts.approve", { "*": false, cli: true, web: true }],
        ["posts.get", undefined],
        ["posts.publish", undefined],
      ],
    )
    assert.equal(written.manifestHash, registryManifestHash(source))
    assert.equal(manifest.manifestHash, written.manifestHash)
  })

  test("고객 CLI 번들 = mcp 표면 보기: 숨긴 명령어의 ID · 설명 · expose 값이 없고 manifestHash = 그 보기의 값", async () => {
    const code = readFileSync(join(remote, ".mext/cli/bin.js"), "utf8")
    assert.ok(code.includes("Publish a post") && code.includes("Sync the search index"))
    for (const word of ["Approve a post", "posts.approve", '"expose"', "expose:"]) assert.ok(!code.includes(word), word)
    const inspect = JSON.parse((await node(join(remote, ".mext/cli/bin.js"), ["__mext_inspect"], remote)).stdout)
    assert.equal(inspect.manifestHash, registryManifestHash(exposedRegistry(source, "mcp")))
    assert.notEqual(inspect.manifestHash, manifest.manifestHash)
    const help = await node(join(remote, ".mext/cli/bin.js"), ["posts", "--help"], remote)
    assert.ok(help.stdout.includes("publish") && !help.stdout.includes("approve"), help.stdout)
  })

  test("빌드 서버 (handler.js · mext start 의 lazy Registry): manifest 의 expose 로 판정, 응답의 manifestHash = 고객 CLI 내장 값", async () => {
    const build = await loadBuild(join(remote, ".mext"))
    assert.deepEqual(build.registry.commands.get("posts.approve")!.command.expose, { "*": false, cli: true, web: true })
    const handler = createFetchHandler(join(remote, ".mext"))
    const post = (method: string, params: Record<string, unknown>) =>
      handler.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": VERSION,
            "Mcp-Method": method,
            ...(method === "tools/call" ? { "Mcp-Name": "execute", "Mcp-Param-Command": String((params.arguments as { command: string }).command) } : {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method,
            params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": VERSION, [CLIENT_CAPABILITIES_KEY]: {} } },
          }),
        }),
      )
    const hidden = await readRpc(await post("tools/call", { name: "execute", arguments: { command: "posts.approve", args: { id: "p1" } } }))
    assert.equal(hidden.result.structuredContent.error.code, "UNKNOWN_COMMAND")
    const view = registryManifestHash(exposedRegistry(source, "mcp"))
    assert.equal(hidden.result._meta["dev.mext/manifestHash"], view)
    const discover = await readRpc(await post("server/discover", {}))
    assert.equal(discover.result._meta["dev.mext/manifestHash"], view)
    const list = await readRpc(await post("tools/list", {}))
    assert.equal(list.result.cacheScope, "private")
    assert.ok(!JSON.stringify(list.result).includes("posts.approve"))
    const get = await readRpc(await post("tools/call", { name: "execute", arguments: { command: "posts.get", args: { id: "p1" } } }))
    assert.deepEqual(get.result.structuredContent, { id: "p1", title: "Hello" })
    assert.equal(get.result._meta["dev.mext/manifestHash"], view)
  })

  test("로컬 bin = 실행 시 표면 cli 로 판정 (manifest 는 전체): help · 실행 · localPrincipal 의 표면", async () => {
    const bin = join(local, ".mext/bin.js")
    const help = await node(bin, ["help"], local)
    assert.equal(help.code, 0, help.stderr)
    assert.ok(help.stdout.includes("posts") && !help.stdout.includes("ops"), help.stdout)
    assert.equal((await node(bin, ["ops", "sync", "--json"], local)).code, 2)
    const approved = await node(bin, ["posts", "approve", "--id", "p1", "--json"], local)
    assert.deepEqual(JSON.parse(approved.stdout), { id: "p1", approved: true, surface: "cli" })

    assert.equal((await node(bin, ["posts", "approve", "--id", "p1", "--json"], local, { EXPO_SURFACE: "kiosk" })).code, 2)
    const sync = await node(bin, ["ops", "sync", "--json"], local, { EXPO_SURFACE: "kiosk" })
    assert.deepEqual(JSON.parse(sync.stdout), { synced: true, surface: "kiosk" })
  })
})
