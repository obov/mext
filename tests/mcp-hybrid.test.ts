import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { z } from "zod"
import {
  buildProject,
  createRegistry,
  defineCommand,
  loadRegistry,
  registryManifestHash,
  runCli,
  type AuditEvent,
  type BuildManifest,
  type Command,
  type Principal,
  type Registry,
  type ToolExposure,
} from "@obov/mext"
import { createClient } from "@obov/mext/client"
import { createFetchHandler } from "@obov/mext/start"
import { call, CLIENT_CAPABILITIES_KEY, errorOf, exec, readRpc, result, rpc, VERSION, withHttp, type RpcOptions } from "./support/boundary.ts"

// 별도 도구 (spec §12.2 tool: "standalone"): execute · split 노출에서도 명령어별 도구로 노출하고 dispatcher 경로에서 뺀다

const root = join(import.meta.dirname, "..")
const FIXTURE = join(import.meta.dirname, "fixtures/hybrid")

const ran: string[] = []

function definitions(standalone = true): Record<string, Command<any, any>> {
  const run = (id: string) => (input: Record<string, unknown>) => {
    ran.push(id)
    return { id, input }
  }
  const tool = standalone ? { tool: "standalone" as const } : {}
  return {
    "posts.get": defineCommand({ description: "Get a post", input: z.object({ id: z.string() }), readOnly: true, execute: run("posts.get") }),
    "posts.publish": defineCommand({ description: "Publish a post", input: z.object({ id: z.string() }), execute: run("posts.publish") }),
    "projects.delete": defineCommand({
      description: "Delete a project",
      title: "Delete project",
      input: z.object({ id: z.string() }),
      output: z.object({ id: z.string(), input: z.object({ id: z.string() }) }),
      destructive: true,
      aliases: ["rm"],
      ...tool,
      execute: run("projects.delete"),
    }),
    "reports.export": defineCommand({
      description: "Export a report",
      input: z.object({}),
      readOnly: true,
      ...tool,
      execute: run("reports.export"),
    }),
    // 숨긴 별도 도구 (mcp 표면)
    "vault.wipe": defineCommand({
      description: "Wipe the vault",
      input: z.object({}),
      destructive: true,
      expose: { mcp: false },
      ...tool,
      execute: run("vault.wipe"),
    }),
  }
}

function registryOf(standalone = true): Registry {
  return createRegistry({ commands: Object.entries(definitions(standalone)).map(([id, command]) => ({ id, command })) })
}

const admin: Principal = { id: "admin", kind: "token", scopes: ["*"] }
const auth = (): Principal => admin
const who: RpcOptions = { token: "admin" }

type ListedTool = {
  name: string
  title?: string
  description: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  annotations: Record<string, unknown>
  _meta?: Record<string, unknown>
}

async function toolsOf(url: string): Promise<ListedTool[]> {
  return (await result<{ tools: ListedTool[] }>(await rpc(url, "tools/list", {}, who))).tools
}

describe("hybrid: defineCommand tool", () => {
  test('tool = "standalone" 만. 그 외 = TypeError', () => {
    const base = { description: "x", input: z.object({}), execute: () => null }
    assert.equal(defineCommand({ ...base, tool: "standalone" }).tool, "standalone")
    assert.equal(defineCommand(base).tool, undefined)
    assert.throws(() => defineCommand({ ...base, tool: "split" as never }), /tool must be "standalone"/)
  })

  test("manifestHash = 별도 도구 명령어만 바뀐다 (standalone: true 입력)", () => {
    const plain = createRegistry({ commands: [{ id: "posts.get", command: definitions(false)["posts.get"]! }] })
    const same = createRegistry({ commands: [{ id: "posts.get", command: definitions(true)["posts.get"]! }] })
    assert.equal(registryManifestHash(plain), registryManifestHash(same))
    assert.notEqual(registryManifestHash(registryOf(true)), registryManifestHash(registryOf(false)))
  })
})

describe("hybrid: MCP HTTP", () => {
  const audited = () => {
    const events: AuditEvent[] = []
    return { events, audit: { sink: (e: AuditEvent) => void events.push(e), includeHidden: true } }
  }

  test("execute: tools/list = execute + 별도 도구 (ID 순). dispatcher 설명 · annotations 에서 빠진다", async () => {
    await withHttp({ registry: registryOf(), auth, tools: "execute" }, async (server) => {
      const tools = await toolsOf(server.url)
      assert.deepEqual(
        tools.map((t) => t.name),
        ["execute", "projects.delete", "reports.export"],
      )
      const execute = tools[0]!
      assert.ok(execute.description.includes("posts.publish"))
      assert.ok(!execute.description.includes("projects.delete") && !execute.description.includes("reports.export"))
      // dispatcher 로 부를 수 있는 명령어 (posts.get · posts.publish) 만으로 계산: destructive 없음
      assert.deepEqual(execute.annotations, { title: "Execute", readOnlyHint: false, destructiveHint: false })
      const del = tools[1]!
      assert.equal(del.title, "Delete project")
      assert.deepEqual(del.annotations, { title: "Delete project", readOnlyHint: false, destructiveHint: true })
      assert.equal((del.inputSchema.properties as Record<string, unknown>).id !== undefined, true)
      assert.ok(del.outputSchema !== undefined)
      const meta = del._meta?.["dev.mext/command"] as Record<string, unknown>
      assert.equal(meta.standalone, true)
      assert.deepEqual(meta.aliases, ["projects.rm"])
      assert.deepEqual(tools[2]!.annotations, { title: "reports.export", readOnlyHint: true, destructiveHint: false })
    })
  })

  test("split: query · mutate + 별도 도구. readOnly 별도 도구도 query 에서 빠진다", async () => {
    await withHttp({ registry: registryOf(), auth, tools: "split" }, async (server) => {
      const tools = await toolsOf(server.url)
      assert.deepEqual(
        tools.map((t) => t.name),
        ["query", "mutate", "projects.delete", "reports.export"],
      )
      assert.ok(tools[0]!.description.includes("posts.get") && !tools[0]!.description.includes("reports.export"))
      assert.ok(!tools[1]!.description.includes("projects.delete"))
      const viaQuery = errorOf(await exec(server.url, "reports.export", {}, { ...who, tool: "query" }))
      assert.equal(viaQuery.code, "UNKNOWN_COMMAND")
      ran.length = 0
      const direct = await call(server.url, "reports.export", {}, who)
      assert.equal(direct.isError, undefined)
      assert.deepEqual(ran, ["reports.export"])
    })
  })

  test("command: 효과 없음 (모든 명령어가 도구). _meta 의 standalone 표시는 싣는다", async () => {
    await withHttp({ registry: registryOf(), auth, tools: "command" }, async (server) => {
      await withHttp({ registry: registryOf(false), auth, tools: "command" }, async (plain) => {
        const mine = await toolsOf(server.url)
        const theirs = await toolsOf(plain.url)
        assert.deepEqual(
          mine.map((t) => t.name),
          theirs.map((t) => t.name),
        )
        const strip = (tools: ListedTool[]) =>
          tools.map((t) => {
            const { standalone: _s, ...meta } = (t._meta?.["dev.mext/command"] ?? {}) as Record<string, unknown>
            return { ...t, _meta: { ...t._meta, "dev.mext/command": meta } }
          })
        assert.deepEqual(strip(mine), strip(theirs))
      })
    })
  })

  for (const mode of ["execute", "split"] as ToolExposure[]) {
    test(`${mode}: 별도 도구 호출 = 실행 · 감사, dispatcher 호출 (ID · 별칭) = UNKNOWN_COMMAND + 도구 안내, 감사 없음`, async () => {
      const { events, audit } = audited()
      await withHttp({ registry: registryOf(), auth, tools: mode, audit }, async (server) => {
        ran.length = 0
        const direct = await call(server.url, "projects.delete", { id: "p1" }, who)
        assert.deepEqual(direct.structuredContent, { id: "projects.delete", input: { id: "p1" } })
        assert.deepEqual(ran, ["projects.delete"])
        assert.equal(events.length, 1)
        assert.equal(events[0]!.command, "projects.delete")
        assert.equal(events[0]!.outcome, "success")
        const dispatcher = mode === "split" ? "mutate" : "execute"
        for (const id of ["projects.delete", "projects.rm"]) {
          const error = errorOf(await exec(server.url, id, { id: "p1" }, { ...who, tool: dispatcher }))
          assert.equal(error.code, "UNKNOWN_COMMAND")
          assert.equal(error.message, 'Command "projects.delete" is a separate tool. Call the "projects.delete" tool directly.')
          assert.deepEqual(
            { command: error.command, suggested: error.suggested, usage: error.usage, tool: error.tool },
            { command: "projects.delete", suggested: [], usage: "help projects.delete", tool: "projects.delete" },
          )
        }
        assert.deepEqual(ran, ["projects.delete"])
        assert.equal(events.length, 1)
        // 다른 명령어는 그대로 dispatcher
        const get = await exec(server.url, "posts.get", { id: "p2" }, { ...who, tool: mode === "split" ? "query" : "execute" })
        assert.equal(get.isError, undefined)
      })
    })

    test(`${mode}: help = 별도 도구 명령어도 목록 · 대상. tool = 명령어 ID, "(separate tool)"`, async () => {
      await withHttp({ registry: registryOf(), auth, tools: mode }, async (server) => {
        const helpTool = mode === "split" ? "query" : "execute"
        const ns = await exec(server.url, "help", { target: "projects" }, { ...who, tool: helpTool })
        const value = ns.structuredContent as { commands: { id: string; tool?: string }[] }
        assert.equal(value.commands.find((c) => c.id === "projects.delete")!.tool, "projects.delete")
        assert.ok(ns.content[0]!.text.includes("(separate tool)"), ns.content[0]!.text)
        const posts = await exec(server.url, "help", { target: "posts" }, { ...who, tool: helpTool })
        const listed = (posts.structuredContent as { commands: { id: string; tool?: string }[] }).commands
        assert.deepEqual(
          listed.map((c) => c.tool),
          mode === "split" ? ["query", "mutate"] : [undefined, undefined],
        )
        const detail = await exec(server.url, "help", { target: "projects.rm" }, { ...who, tool: helpTool })
        const command = detail.structuredContent as { tool?: string; standalone?: boolean }
        assert.equal(command.tool, "projects.delete")
        assert.equal(command.standalone, true)
        assert.ok(detail.content[0]!.text.includes("Tool: projects.delete (separate tool)"))
      })
    })
  }

  test("별도 도구가 없으면 help 의 tool 필드 = 지금과 같다 (execute = 없음)", async () => {
    await withHttp({ registry: registryOf(false), auth, tools: "execute" }, async (server) => {
      const value = (await exec(server.url, "help", { target: "projects" }, who)).structuredContent as { commands: { tool?: string }[] }
      assert.ok(value.commands.every((c) => c.tool === undefined))
    })
  })

  test("expose: 숨긴 별도 도구 = 목록에 없고 이름 호출 = 등록되지 않은 도구 + includeHidden 기록", async () => {
    const { events, audit } = audited()
    await withHttp({ registry: registryOf(), auth, tools: "execute", audit }, async (server) => {
      const names = (await toolsOf(server.url)).map((t) => t.name)
      assert.ok(!names.includes("vault.wipe"))
      ran.length = 0
      const rejected = await readRpc(await rpc(server.url, "tools/call", { name: "vault.wipe", arguments: {} }, who))
      assert.ok(rejected.error !== undefined || rejected.result?.isError === true, JSON.stringify(rejected))
      assert.deepEqual(ran, [])
      for (let i = 0; i < 100 && events.length === 0; i++) await new Promise((r) => setTimeout(r, 5))
      assert.equal(events.length, 1)
      assert.equal(events[0]!.command, "vault.wipe")
      assert.equal(events[0]!.outcome, "hidden")
      // dispatcher 로 부른 숨긴 명령어 = 숨김 기록 (별도 도구 거부보다 먼저)
      const viaExecute = errorOf(await exec(server.url, "vault.wipe", {}, who))
      assert.equal(viaExecute.code, "UNKNOWN_COMMAND")
      assert.equal(viaExecute.tool, undefined)
      for (let i = 0; i < 100 && events.length === 1; i++) await new Promise((r) => setTimeout(r, 5))
      assert.equal(events.length, 2)
      assert.equal(events[1]!.outcome, "hidden")
    })
  })
})

describe("hybrid: 원격 CLI · 타입 client", () => {
  async function mext(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = ""
    let stderr = ""
    const code = await runCli(argv, {
      cwd: FIXTURE,
      isTTY: false,
      env: { MEXT_TOKEN: "admin" },
      stdin: Readable.from([]),
      stdout: { write: (s: string) => (stdout += s) },
      stderr: { write: (s: string) => (stderr += s) },
    })
    return { code, stdout, stderr }
  }

  for (const mode of ["execute", "split", "command"] as ToolExposure[]) {
    test(`${mode}: mext run --url = 별도 도구 명령어는 명령어 ID 도구로 (별칭 포함), 그 외는 그대로`, async () => {
      await withHttp({ registry: registryOf(), auth, tools: mode }, async (server) => {
        ran.length = 0
        for (const argv of [
          ["projects", "delete", "--id", "p1"],
          ["projects", "rm", "--id", "p2"],
          ["reports", "export"],
          ["posts", "get", "--id", "p3"],
        ]) {
          const r = await mext(["run", "--url", server.url, ...argv, "--yes", "--json"])
          assert.equal(r.code, 0, `${argv.join(" ")}: ${r.stderr}`)
        }
        assert.deepEqual(ran, ["projects.delete", "projects.delete", "reports.export", "posts.get"])
        const help = await mext(["run", "--url", server.url, "projects", "--help"])
        assert.equal(help.code, 0, help.stderr)
      })
    })

    test(`${mode}: 타입 client call = 별도 도구로 (execute = dispatcher 안내를 배운 뒤 바로 그 도구)`, async () => {
      await withHttp({ registry: registryOf(), auth, tools: mode }, async (server) => {
        const requests: string[] = []
        const fetchRecording: typeof fetch = async (input, init) => {
          const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { method?: string; params?: { name?: string } }) : {}
          requests.push(`${body.method}:${body.params?.name ?? ""}`)
          return fetch(input, init)
        }
        const client = createClient({ url: server.url, token: "admin", fetch: fetchRecording })
        ran.length = 0
        assert.deepEqual(await client.call("projects.rm", { id: "p1" }), { id: "projects.delete", input: { id: "p1" } })
        const before = requests.length
        assert.deepEqual(await client.call("projects.rm", { id: "p2" }), { id: "projects.delete", input: { id: "p2" } })
        // command 노출의 별칭 = 지금 동작 (없는 도구 → 정식 ID 로 다시, specs/client.md) 이라 요청 수는 보지 않는다
        if (mode !== "command") assert.deepEqual(requests.slice(before), ["tools/call:projects.delete"])
        assert.deepEqual(ran, ["projects.delete", "projects.delete"])
      })
    })
  }
})

describe("hybrid: mext build → 빌드 서버", () => {
  let tmp: string
  let project: string
  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "mext-hybrid-"))
    project = join(tmp, "project")
    cpSync(FIXTURE, project, { recursive: true })
    symlinkSync(join(root, "node_modules"), join(project, "node_modules"), "dir")
    await buildProject({ cwd: project })
  })
  after(() => rmSync(tmp, { recursive: true, force: true }))

  test(".mext/manifest.json: standalone: true · manifestHash = 소스 Registry 기준", async () => {
    const written = JSON.parse(readFileSync(join(project, ".mext/manifest.json"), "utf8")) as BuildManifest
    assert.deepEqual(
      written.commands.map((c) => [c.id, c.standalone]),
      [
        ["posts.get", undefined],
        ["projects.delete", true],
      ],
    )
    assert.equal(written.manifestHash, registryManifestHash(await loadRegistry(join(FIXTURE, "commands"))))
  })

  test("빌드 서버 (lazy Registry): 별도 도구 목록 · 호출, dispatcher 거부가 manifest 만으로", async () => {
    const handler = createFetchHandler(join(project, ".mext"))
    const post = (method: string, params: Record<string, unknown>, name?: string, command?: string) =>
      handler.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": VERSION,
            "Mcp-Method": method,
            ...(name !== undefined ? { "Mcp-Name": name } : {}),
            ...(command !== undefined ? { "Mcp-Param-Command": command } : {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method,
            params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": VERSION, [CLIENT_CAPABILITIES_KEY]: {} } },
          }),
        }),
      )
    const list = await readRpc(await post("tools/list", {}))
    assert.deepEqual(
      list.result.tools.map((t: { name: string }) => t.name),
      ["execute", "projects.delete"],
    )
    const rejected = await readRpc(
      await post("tools/call", { name: "execute", arguments: { command: "projects.rm", args: { id: "p1" } } }, "execute", "projects.rm"),
    )
    assert.equal(rejected.result.structuredContent.error.code, "UNKNOWN_COMMAND")
    assert.equal(rejected.result.structuredContent.error.tool, "projects.delete")
    // auth 없는 빌드 서버 = anonymous → 별도 도구까지 닿아 같은 권한 판정 (readOnly 아닌 명령어 거부)
    const direct = await readRpc(await post("tools/call", { name: "projects.delete", arguments: { id: "p1" } }, "projects.delete"))
    assert.equal(direct.result.structuredContent.error.code, "PERMISSION_DENIED")
    assert.equal(direct.result.structuredContent.error.reason, "anonymous")
  })
})
