import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import {
  CommandError,
  createMcpFetchHandler,
  createRegistry,
  defineCommand,
  invoke,
  loadConfig,
  loadRegistry,
  mcpInstallText,
  OutputValidationError,
  startMcpHttpServer,
  unauthenticated,
  type McpAuthContext,
  type McpAuthRequest,
  type McpHttpOptions,
  type MextApp,
  type McpHttpServer,
  type Principal,
  type Registry,
} from "@obov/mext"
import type { AbortReason } from "@obov/mext"
import { originAllowed } from "../packages/mext/src/mcp/http.ts"
import { state as waitState } from "./fixtures/mcp/commands/jobs/wait.ts"

const VERSION = "2026-07-28"
const commandsDir = join(import.meta.dirname, "fixtures/mcp/commands")

let registry: Registry
before(async () => {
  registry = await loadRegistry(commandsDir)
})

interface RpcOptions {
  /** 헤더 덮어쓰기. undefined 값 = 헤더 제거 */
  headers?: Record<string, string | undefined>
  meta?: Record<string, unknown>
  version?: string
  id?: number
}

/** 2026-07-28 요청: _meta envelope + MCP-Protocol-Version · Mcp-Method · Mcp-Name · Mcp-Param-Command 헤더 */
function rpc(url: string, method: string, params: Record<string, unknown> = {}, options: RpcOptions = {}) {
  const version = options.version ?? VERSION
  const body = {
    jsonrpc: "2.0",
    id: options.id ?? 1,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientCapabilities": {},
        ...options.meta,
      },
    },
  }
  const headers: Record<string, string | undefined> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": version,
    "Mcp-Method": method,
  }
  if (method === "tools/call") {
    headers["Mcp-Name"] = String(params.name)
    const command = (params.arguments as { command?: unknown } | undefined)?.command
    if (typeof command === "string") headers["Mcp-Param-Command"] = command
  }
  Object.assign(headers, options.headers)
  return fetch(url, {
    method: "POST",
    headers: Object.fromEntries(Object.entries(headers).filter((e): e is [string, string] => e[1] !== undefined)),
    body: JSON.stringify(body),
  })
}

async function call(url: string, tool: string, args: Record<string, unknown>, options: RpcOptions = {}) {
  const res = await rpc(url, "tools/call", { name: tool, arguments: args }, options)
  assert.equal(res.status, 200, await res.clone().text())
  assert.match(res.headers.get("content-type") ?? "", /application\/json/)
  const body = (await res.json()) as { result: CallResult }
  return body.result
}

interface CallResult {
  content: { type: string; text: string }[]
  structuredContent?: unknown
  isError?: boolean
}

function errorCode(result: CallResult): unknown {
  assert.equal(result.isError, true, JSON.stringify(result))
  return (result.structuredContent as { error: { code: string } }).error.code
}

async function withServer(options: Partial<McpHttpOptions>, run: (server: McpHttpServer) => Promise<void>) {
  const server = await startMcpHttpServer({ registry, ...options, server: { port: 0, ...options.server } })
  try {
    await run(server)
  } finally {
    await server.close()
  }
}

const TOKENS: Record<string, Principal> = {
  admin: { id: "user_admin", kind: "token", scopes: ["*"] },
  reader: { id: "user_reader", kind: "token", scopes: [] },
}

function bearerAuth({ authorization }: { authorization: string | undefined }): Principal {
  if (authorization === undefined) throw unauthenticated("missing_token")
  const principal = TOKENS[authorization.replace(/^Bearer\s+/i, "")]
  if (!principal) throw unauthenticated("invalid_token")
  return principal
}

describe("MCP Streamable HTTP", () => {
  let server: McpHttpServer
  before(async () => {
    server = await startMcpHttpServer({ registry, auth: bearerAuth, server: { port: 0 } })
  })
  after(() => server.close())
  const admin = { headers: { Authorization: "Bearer admin" } }

  test("기본 바인딩 127.0.0.1 · 경로 /mcp", () => {
    assert.equal(server.host, "127.0.0.1")
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
  })

  test("tools/call 성공: structuredContent = 핸들러 반환값 + text", async () => {
    const result = await call(server.url, "execute", { command: "users.get", args: { id: "usr_1" } }, admin)
    assert.equal(result.isError, undefined)
    assert.deepEqual(result.structuredContent, { id: "usr_1", name: "Ada" })
    assert.deepEqual(JSON.parse(result.content[0]!.text), { id: "usr_1", name: "Ada" })
  })

  test("principal 은 auth 결과 · 별칭 호출", async () => {
    const renamed = await call(server.url, "execute", { command: "users.rename", args: { id: "u", name: "B" } }, admin)
    assert.deepEqual(renamed.structuredContent, { id: "u", name: "B", by: "user_admin" })
    const alias = await call(server.url, "execute", { command: "users.fetch", args: { id: "u" } }, admin)
    assert.deepEqual(alias.structuredContent, { id: "u", name: "Ada" })
  })

  test("헤더 불일치 · 누락 = 400 -32020", async () => {
    const cases: RpcOptions[] = [
      { headers: { "Mcp-Method": "tools/list" } },
      { headers: { "Mcp-Name": "query" } },
      { headers: { "Mcp-Param-Command": "users.rename" } },
      { headers: { "MCP-Protocol-Version": undefined } },
      { headers: { "Mcp-Method": undefined } },
      { headers: { "Mcp-Name": undefined } },
      { headers: { "Mcp-Param-Command": undefined } },
    ]
    for (const options of cases) {
      const res = await rpc(server.url, "tools/call", { name: "execute", arguments: { command: "users.get", args: { id: "u" } } }, {
        headers: { ...admin.headers, ...options.headers },
      })
      assert.equal(res.status, 400, JSON.stringify(options))
      const body = (await res.json()) as { error: { code: number } }
      assert.equal(body.error.code, -32020, JSON.stringify(options))
    }
  })

  test("GET · DELETE = 405 (Allow: POST)", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await fetch(server.url, { method, headers: { Accept: "text/event-stream", "Mcp-Session-Id": "s1" } })
      assert.equal(res.status, 405, method)
      assert.equal(res.headers.get("allow"), "POST")
      await res.body?.cancel()
    }
  })

  test("허용 목록 밖 Origin = 403 · loopback Origin 과 Origin 없음은 통과", async () => {
    const bad = await rpc(server.url, "tools/list", {}, { headers: { Origin: "https://evil.example" } })
    assert.equal(bad.status, 403)
    await bad.body?.cancel()
    for (const origin of ["http://localhost:5173", "http://127.0.0.1:8080", undefined]) {
      const res = await rpc(server.url, "tools/list", {}, { headers: { ...admin.headers, Origin: origin } })
      assert.equal(res.status, 200, String(origin))
      await res.body?.cancel()
    }
  })

  test("미지원 버전 = 400 UnsupportedProtocolVersionError", async () => {
    const res = await rpc(server.url, "tools/list", {}, { ...admin, version: "2099-01-01" })
    assert.equal(res.status, 400)
    const body = (await res.json()) as { error: { code: number; data: { supported: string[]; requested: string } } }
    assert.equal(body.error.code, -32022)
    assert.deepEqual(body.error.data.supported, [VERSION])
    assert.equal(body.error.data.requested, "2099-01-01")
  })

  test("server/discover", async () => {
    const res = await rpc(server.url, "server/discover", {}, admin)
    assert.equal(res.status, 200)
    const { result } = (await res.json()) as {
      result: { supportedVersions: string[]; capabilities: { tools?: unknown }; ttlMs: number }
    }
    assert.ok(result.supportedVersions.includes(VERSION))
    assert.ok(result.capabilities.tools)
    assert.equal(typeof result.ttlMs, "number")
    assert.equal((result as { _meta?: Record<string, unknown> })._meta?.["dev.mext/tools"], "execute")
  })

  test("tools/list: execute 1개 · x-mcp-header · ttlMs · cacheScope · 최악값 annotations", async () => {
    const res = await rpc(server.url, "tools/list", {}, admin)
    const { result } = (await res.json()) as {
      result: {
        tools: { name: string; inputSchema: { properties: Record<string, Record<string, unknown>> }; annotations: Record<string, unknown> }[]
        ttlMs: number
        cacheScope: string
      }
    }
    assert.deepEqual(
      result.tools.map((t) => t.name),
      ["execute"],
    )
    const tool = result.tools[0]!
    assert.equal(tool.inputSchema.properties.command!["x-mcp-header"], "Command")
    assert.equal(tool.annotations.readOnlyHint, false)
    assert.equal(tool.annotations.destructiveHint, true)
    assert.equal(result.ttlMs, 300_000)
    assert.equal(result.cacheScope, "public")
  })

  test("help 3단계", async () => {
    const root = await call(server.url, "execute", { command: "help" }, admin)
    const rootValue = root.structuredContent as { kind: string; namespaces: { id: string }[]; commands: { id: string }[] }
    assert.equal(rootValue.kind, "root")
    assert.deepEqual(
      rootValue.namespaces.map((n) => n.id),
      ["jobs", "users"],
    )
    assert.deepEqual(
      rootValue.commands.map((c) => c.id),
      ["ping"],
    )
    assert.match(root.content[0]!.text, /users\s+User management/)

    const ns = await call(server.url, "execute", { command: "help", args: { target: "users" } }, admin)
    const nsValue = ns.structuredContent as { kind: string; commands: { id: string }[] }
    assert.equal(nsValue.kind, "namespace")
    assert.deepEqual(
      nsValue.commands.map((c) => c.id),
      ["users.delete", "users.get", "users.rename"],
    )

    const cmd = await call(server.url, "execute", { command: "help", args: { target: "users.fetch" } }, admin)
    const cmdValue = cmd.structuredContent as Record<string, unknown>
    assert.equal(cmdValue.kind, "command")
    assert.equal(cmdValue.id, "users.get")
    assert.equal(cmdValue.readOnly, true)
    assert.deepEqual(cmdValue.examples, [{ id: "usr_123" }])
    assert.ok(cmdValue.inputSchema)
    assert.ok(Array.isArray(cmdValue.errors))

    const unknown = await call(server.url, "execute", { command: "help", args: { target: "users.gte" } }, admin)
    assert.equal(errorCode(unknown), "UNKNOWN_COMMAND")
  })

  test("구조화 오류 = isError + structuredContent.error", async () => {
    const unknown = await call(server.url, "execute", { command: "users.gte" }, admin)
    assert.equal(errorCode(unknown), "UNKNOWN_COMMAND")
    assert.deepEqual((unknown.structuredContent as { error: { suggested: string[] } }).error.suggested, ["users.get"])
    const invalid = await call(server.url, "execute", { command: "users.get", args: {} }, admin)
    assert.equal(errorCode(invalid), "INVALID_ARGUMENT")
    assert.deepEqual((invalid.structuredContent as { error: { missing_fields: string[] } }).error.missing_fields, ["id"])
    const scope = await call(server.url, "execute", { command: "users.delete", args: { id: "u" } }, {
      headers: { Authorization: "Bearer reader" },
    })
    assert.equal(errorCode(scope), "PERMISSION_DENIED")
  })

  test("잘못된 토큰 · 토큰 없음 = 401 UNAUTHENTICATED (anonymous 로 낮추지 않음)", async () => {
    for (const authorization of ["Bearer nope", undefined]) {
      const res = await rpc(server.url, "tools/call", { name: "execute", arguments: { command: "ping" } }, {
        headers: { Authorization: authorization },
      })
      assert.equal(res.status, 401, String(authorization))
      assert.match(res.headers.get("www-authenticate") ?? "", /^Bearer/)
      const body = (await res.json()) as { error: { data: { code: string; reason: string } } }
      assert.equal(body.error.data.code, "UNAUTHENTICATED")
      assert.equal(body.error.data.reason, authorization ? "invalid_token" : "missing_token")
    }
  })

  test("Mcp-Session-Id 무시 (stateless)", async () => {
    const result = await call(server.url, "execute", { command: "ping" }, {
      headers: { ...admin.headers, "Mcp-Session-Id": "does-not-exist" },
    })
    assert.deepEqual(result.structuredContent, { pong: true, principal: "user_admin" })
  })

  test("2025-11-25 요청 (envelope 없음) 도 stateless 로 응답", async () => {
    const legacy = (method: string, params: Record<string, unknown>, id: number) =>
      fetch(server.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-11-25",
          Authorization: "Bearer admin",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      })
    const init = await legacy(
      "initialize",
      { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "old-client", version: "1.0.0" } },
      1,
    )
    assert.equal(init.status, 200)
    const initBody = await readRpc(init)
    assert.equal((initBody.result as { protocolVersion: string }).protocolVersion, "2025-11-25")

    const res = await legacy("tools/call", { name: "execute", arguments: { command: "users.get", args: { id: "u" } } }, 2)
    assert.equal(res.status, 200)
    const body = await readRpc(res)
    assert.deepEqual((body.result as CallResult).structuredContent, { id: "u", name: "Ada" })
  })

  test("2025-11-25 동기 요청: 응답 전 연결 끊김 = reason.kind disconnected, 응답 완료 뒤 abort 없음", async () => {
    const legacy = (ms: number, id: number, signal?: AbortSignal) =>
      fetch(server.url, {
        method: "POST",
        ...(signal ? { signal } : {}),
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-11-25",
          Authorization: "Bearer admin",
          Connection: "close",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "execute", arguments: { command: "jobs.wait", args: { ms } } },
        }),
      })

    const before = { started: waitState.started, reasons: waitState.reasons.length, finished: waitState.finished.length }
    const controller = new AbortController()
    const pending = legacy(10_000, 20, controller.signal).catch((error: unknown) => error)
    await waitFor(() => waitState.started === before.started + 1)
    controller.abort()
    await pending
    await waitFor(() => waitState.reasons.length === before.reasons + 1)
    const reason = waitState.reasons.at(-1) as AbortReason
    assert.ok(reason instanceof Error && reason.name === "AbortError", String(reason))
    assert.equal(reason.kind, "disconnected")

    const done = await legacy(10, 21)
    assert.match(await done.text(), /"waited":true/)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const finished = waitState.finished.at(-1) as AbortSignal
    assert.equal(waitState.finished.length, before.finished + 2)
    assert.equal(finished.aborted, false, "응답 완료 뒤 abort 없음")
  })

  test("progressToken 있는 요청 = SSE (X-Accel-Buffering: no) · 스트림 종료 = 취소", async () => {
    const before = { ...waitState }
    const controller = new AbortController()
    const res = await fetch(server.url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": VERSION,
        "Mcp-Method": "tools/call",
        "Mcp-Name": "execute",
        "Mcp-Param-Command": "jobs.wait",
        Authorization: "Bearer admin",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "execute",
          arguments: { command: "jobs.wait", args: { ms: 10_000 } },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
            progressToken: "p1",
          },
        },
      }),
    })
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/)
    assert.equal(res.headers.get("x-accel-buffering"), "no")
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let text = ""
    while (!text.includes("notifications/progress")) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
    }
    assert.match(text, /"progressToken":"p1"/)
    assert.equal(waitState.started, before.started + 1)
    controller.abort()
    await reader.cancel().catch(() => {})
    await waitFor(() => waitState.aborted === before.aborted + 1)
    const reason = waitState.reasons.at(-1) as AbortReason
    assert.ok(reason instanceof Error && reason.name === "AbortError", String(reason))
    assert.equal(reason.kind, "disconnected")
  })

  test("응답을 다 보낸 뒤 연결이 닫혀도 ctx.signal 은 abort 되지 않는다 (JSON · SSE)", async () => {
    for (const progressToken of [undefined, "p2"]) {
      const finishedBefore = waitState.finished.length
      const res = await fetch(server.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": VERSION,
          "Mcp-Method": "tools/call",
          "Mcp-Name": "execute",
          "Mcp-Param-Command": "jobs.wait",
          Authorization: "Bearer admin",
          Connection: "close",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "execute",
            arguments: { command: "jobs.wait", args: { ms: 10 } },
            _meta: {
              "io.modelcontextprotocol/protocolVersion": VERSION,
              "io.modelcontextprotocol/clientCapabilities": {},
              ...(progressToken ? { progressToken } : {}),
            },
          },
        }),
      })
      assert.match(await res.text(), /"waited":true/)
      await new Promise((resolve) => setTimeout(resolve, 100))
      const signal = waitState.finished[finishedBefore] as AbortSignal
      assert.ok(signal, "핸들러가 끝났다")
      assert.equal(signal.aborted, false, `응답 완료 뒤 abort 없음 (${progressToken ? "SSE" : "JSON"})`)
    }
  })

  test("서버 종료 (close) = 진행 중 요청의 ctx.signal.reason.kind shutdown", async () => {
    const own = await startMcpHttpServer({ registry, server: { port: 0 } })
    const before = waitState.reasons.length
    const startedBefore = waitState.started
    const controller = new AbortController()
    const pending = fetch(own.url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": VERSION,
        "Mcp-Method": "tools/call",
        "Mcp-Name": "execute",
        "Mcp-Param-Command": "jobs.wait",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "execute",
          arguments: { command: "jobs.wait", args: { ms: 10_000 } },
          _meta: { "io.modelcontextprotocol/protocolVersion": VERSION, "io.modelcontextprotocol/clientCapabilities": {}, progressToken: "p3" },
        },
      }),
    }).catch(() => undefined)
    await waitFor(() => waitState.started === startedBefore + 1)
    await own.close()
    controller.abort()
    await pending
    await waitFor(() => waitState.reasons.length > before)
    assert.equal((waitState.reasons.at(-1) as AbortReason).kind, "shutdown")
  })
})

describe("노출 방식 split", () => {
  test("query (readOnly · help) + mutate. query 로 쓰기 명령어 = PERMISSION_DENIED", async () => {
    await withServer({ tools: "split", auth: bearerAuth }, async ({ url }) => {
      const admin = { headers: { Authorization: "Bearer admin" } }
      const list = (await (await rpc(url, "tools/list", {}, admin)).json()) as {
        result: { tools: { name: string; annotations: Record<string, unknown> }[] }
      }
      assert.deepEqual(
        list.result.tools.map((t) => [t.name, t.annotations.readOnlyHint, t.annotations.destructiveHint]),
        [
          ["query", true, false],
          ["mutate", false, true],
        ],
      )

      const denied = await call(url, "query", { command: "users.rename", args: { id: "u", name: "B" } }, admin)
      assert.equal(errorCode(denied), "PERMISSION_DENIED")
      assert.equal((denied.structuredContent as { error: { reason: string } }).error.reason, "read_only")

      const read = await call(url, "query", { command: "users.get", args: { id: "u" } }, admin)
      assert.deepEqual(read.structuredContent, { id: "u", name: "Ada" })
      const write = await call(url, "mutate", { command: "users.rename", args: { id: "u", name: "B" } }, admin)
      assert.deepEqual(write.structuredContent, { id: "u", name: "B", by: "user_admin" })

      const help = await call(url, "query", { command: "help", args: { target: "users" } }, admin)
      const commands = (help.structuredContent as { commands: { id: string; tool: string }[] }).commands
      assert.deepEqual(
        commands.map((c) => [c.id, c.tool]),
        [
          ["users.delete", "mutate"],
          ["users.get", "query"],
          ["users.rename", "mutate"],
        ],
      )
    })
  })
})

describe("노출 방식 command (§12.2)", () => {
  const user = z.object({ id: z.string(), name: z.string() })
  const commandRegistry = () =>
    createRegistry({
      commands: [
        {
          id: "users.get",
          command: defineCommand({
            description: "Get a user by ID",
            input: z.object({ id: z.string() }),
            output: user,
            readOnly: true,
            aliases: ["fetch"],
            positional: ["id"],
            examples: [{ id: "u1" }],
            // output 에 없는 키 = 파싱 결과에서 빠진다
            execute: ({ id }) => ({ id, name: "Ada", secret: "x" }),
          }),
        },
        {
          id: "users.delete",
          command: defineCommand({
            description: "Delete a user",
            input: z.object({ id: z.string() }),
            destructive: true,
            scopes: ["users:write"],
            execute: ({ id }) => ({ deleted: id }),
          }),
        },
        {
          id: "users.find",
          command: defineCommand({
            description: "Find a user",
            input: z.object({ id: z.string() }),
            output: user,
            readOnly: true,
            execute: ({ id }) => {
              throw new CommandError("USER_NOT_FOUND", `no user ${id}`)
            },
          }),
        },
        {
          id: "stats",
          command: defineCommand({
            description: "Count things",
            input: z.object({}),
            output: z.object({ count: z.number() }),
            readOnly: true,
            execute: () => ({ count: "many" }),
          }),
        },
      ],
    })
  const admin = { headers: { Authorization: "Bearer admin" } }

  test("tools/list = 명령어별 도구 (ID 순) + inputSchema · outputSchema · annotations, discover _meta tools", async () => {
    const registry = commandRegistry()
    await withServer({ registry, tools: "command", auth: bearerAuth }, async ({ url }) => {
      const res = await rpc(url, "tools/list", {}, admin)
      const { result } = (await res.json()) as {
        result: {
          tools: {
            name: string
            title?: string
            description: string
            inputSchema: Record<string, unknown>
            outputSchema?: Record<string, unknown>
            annotations: Record<string, unknown>
            _meta?: Record<string, unknown>
          }[]
          ttlMs: number
        }
      }
      assert.deepEqual(
        result.tools.map((t) => t.name),
        ["stats", "users.delete", "users.find", "users.get"],
      )
      const byName = new Map(result.tools.map((t) => [t.name, t]))
      const get = byName.get("users.get")!
      assert.equal(get.description, "Get a user by ID")
      assert.deepEqual(get.inputSchema, registry.commands.get("users.get")!.inputSchema)
      assert.deepEqual(get.outputSchema, registry.commands.get("users.get")!.outputSchema)
      assert.deepEqual(get.annotations, { title: "users.get", readOnlyHint: true, destructiveHint: false })
      assert.deepEqual(get._meta?.["dev.mext/command"], {
        aliases: ["users.fetch"],
        readOnly: true,
        destructive: false,
        requiresConfirmation: false,
        scopes: [],
        positional: ["id"],
        examples: [{ id: "u1" }],
      })
      const del = byName.get("users.delete")!
      assert.equal(del.outputSchema, undefined)
      assert.deepEqual(del.annotations, { title: "users.delete", readOnlyHint: false, destructiveHint: true })
      assert.equal(JSON.stringify(result.tools).includes("x-mcp-header"), false)
      assert.equal(result.ttlMs, 300_000)

      const discover = await rpc(url, "server/discover", {}, admin)
      const d = (await discover.json()) as { result: { _meta: Record<string, unknown> } }
      assert.equal(d.result._meta["dev.mext/tools"], "command")
      assert.equal(typeof d.result._meta["dev.mext/manifestHash"], "string")
    })
  })

  test("tools/call: 인자 = input, structuredContent = output 파싱 결과, 오류 결과는 검증 안 함, 별칭 = 도구 아님", async () => {
    await withServer({ registry: commandRegistry(), tools: "command", auth: bearerAuth }, async ({ url }) => {
      const ok = await call(url, "users.get", { id: "u1" }, admin)
      assert.equal(ok.isError, undefined)
      assert.deepEqual(ok.structuredContent, { id: "u1", name: "Ada" })
      assert.deepEqual(JSON.parse(ok.content[0]!.text), { id: "u1", name: "Ada" })

      const invalid = await call(url, "users.get", {}, admin)
      assert.equal(errorCode(invalid), "INVALID_ARGUMENT")
      assert.deepEqual((invalid.structuredContent as { error: { missing_fields: string[] } }).error.missing_fields, ["id"])

      const declared = await call(url, "users.find", { id: "u9" }, admin)
      assert.equal(errorCode(declared), "USER_NOT_FOUND")

      const write = await call(url, "users.delete", { id: "u1" }, admin)
      assert.deepEqual(write.structuredContent, { deleted: "u1" })
      const reader = await call(url, "users.delete", { id: "u1" }, { headers: { Authorization: "Bearer reader" } })
      assert.equal(errorCode(reader), "PERMISSION_DENIED")

      const alias = await rpc(url, "tools/call", { name: "users.fetch", arguments: { id: "u1" } }, admin)
      const body = (await readRpc(alias)) as { result?: CallResult; error?: unknown }
      assert.ok(body.error !== undefined || body.result?.isError === true, JSON.stringify(body))
    })
  })

  test("output 불일치 = EXECUTION_ERROR (onCommandError 보고) · execute 노출 · 로컬 invoke 도 같음", async () => {
    const registry = commandRegistry()
    const reported: { error: unknown; command: string; transport: string }[] = []
    const instrumentation = {
      onCommandError: (error: unknown, info: { command: string; transport: string }) => {
        reported.push({ error, command: info.command, transport: info.transport })
      },
    }
    for (const [tools, tool, args] of [
      ["command", "stats", {}],
      ["execute", "execute", { command: "stats" }],
    ] as const) {
      await withServer({ registry, tools, auth: bearerAuth, instrumentation }, async ({ url }) => {
        const bad = await call(url, tool, args, admin)
        assert.equal(errorCode(bad), "EXECUTION_ERROR", tools)
        const error = (bad.structuredContent as { error: Record<string, unknown> }).error
        assert.deepEqual(Object.keys(error).sort(), ["code", "message"])
        assert.match(String(error.message), /^stats returned a value that does not match its output schema: count: /)
      })
    }
    assert.equal(reported.length, 2)
    for (const r of reported) {
      assert.ok(r.error instanceof OutputValidationError)
      assert.equal(r.command, "stats")
      assert.equal(r.transport, "http")
    }
    const principal = { id: "local:test", kind: "local" as const, scopes: ["*"] }
    await assert.rejects(invoke(registry, "stats", {}, { principal }), OutputValidationError)
    assert.deepEqual((await invoke(registry, "users.fetch", { id: "u2" }, { principal })).value, { id: "u2", name: "Ada" })
  })
})

describe("auth 미설정 = anonymous", () => {
  test("readOnly 명령어만 실행, 쓰기 명령어 거부", async () => {
    await withServer({}, async ({ url }) => {
      const read = await call(url, "execute", { command: "ping" })
      assert.deepEqual(read.structuredContent, { pong: true, principal: "anonymous" })
      const write = await call(url, "execute", { command: "users.rename", args: { id: "u", name: "B" } }, {
        headers: { Authorization: "Bearer admin" },
      })
      assert.equal(errorCode(write), "PERMISSION_DENIED")
      assert.equal((write.structuredContent as { error: { reason: string } }).error.reason, "anonymous")
    })
  })
})

describe("allowedOrigins 지정", () => {
  test("목록의 origin 만 허용", async () => {
    await withServer({ server: { allowedOrigins: ["https://app.example.com"] } }, async ({ url }) => {
      const ok = await rpc(url, "tools/list", {}, { headers: { Origin: "https://app.example.com" } })
      assert.equal(ok.status, 200)
      await ok.body?.cancel()
      for (const origin of ["http://localhost:3000", "https://app.example.com:8443", "https://other.example.com"]) {
        const res = await rpc(url, "tools/list", {}, { headers: { Origin: origin } })
        assert.equal(res.status, 403, origin)
        await res.body?.cancel()
      }
    })
  })

  test('"loopback" 항목 = loopback (포트 무관) + 목록의 origin · 브라우저 확장은 같은 문자열만', async () => {
    const allowedOrigins = ["loopback", "chrome-extension://abcdefghijklmnop", "https://app.example.com"]
    await withServer({ server: { allowedOrigins } }, async ({ url }) => {
      const pass = [
        "http://localhost:5173",
        "http://127.0.0.1:3000",
        "https://localhost",
        "http://[::1]:8080",
        "chrome-extension://abcdefghijklmnop",
        "https://app.example.com",
      ]
      for (const origin of pass) {
        const res = await rpc(url, "tools/list", {}, { headers: { Origin: origin } })
        assert.equal(res.status, 200, origin)
        await res.body?.cancel()
      }
      const deny = ["chrome-extension://other", "moz-extension://abcdefghijklmnop", "ftp://localhost", "https://other.example.com", "loopback"]
      for (const origin of deny) {
        const res = await rpc(url, "tools/list", {}, { headers: { Origin: origin } })
        assert.equal(res.status, 403, origin)
        await res.body?.cancel()
      }
    })
  })

  test("originAllowed: 미지정 · 정확히 일치 · * 동작 불변, 확장 출처는 목록에 있어야", () => {
    assert.equal(originAllowed("http://localhost:5173", undefined), true)
    assert.equal(originAllowed("chrome-extension://abc", undefined), false)
    assert.equal(originAllowed("http://localhost:5173", ["https://app.example.com"]), false)
    assert.equal(originAllowed("http://localhost:5173", ["http://localhost:5173"]), true)
    assert.equal(originAllowed("chrome-extension://abc", ["chrome-extension://abc"]), true)
    assert.equal(originAllowed("chrome-extension://abc", ["*"]), true)
    assert.equal(originAllowed("http://localhost:5173", ["loopback"]), true)
    assert.equal(originAllowed("https://app.example.com", ["loopback"]), false)
  })
})

test("mcp install 안내: claude mcp add (HTTP · stdio), 설정 파일은 쓰지 않음", () => {
  const text = mcpInstallText({ name: "myapp", url: "https://api.example.com/mcp", auth: true })
  assert.match(text, /claude mcp add --transport http myapp https:\/\/api\.example\.com\/mcp/)
  assert.match(text, /--header "Authorization: Bearer <token>"/)
  // 현재 런타임 기준 (Node = npx · Bun = bunx)
  const px = process.versions.bun === undefined ? "npx" : "bunx"
  assert.ok(text.includes(`claude mcp add myapp -- ${px} mext dev --stdio`), text)
  assert.ok(text.includes(`claude mcp add myapp -- ${px} mext start --stdio`), text)
  const remoteOnly = mcpInstallText({ name: "myapp", url: "https://api.example.com/mcp", stdioCommand: false })
  assert.doesNotMatch(remoteOnly, /--stdio/)
  assert.match(mcpInstallText(), /claude mcp add --transport http mext http:\/\/127\.0\.0\.1:3100\/mcp/)
})

describe("server.maxBodyBytes (§6 본문 상한)", () => {
  /** Content-Length 없는 스트림 본문 */
  const streamed = (text: string): RequestInit =>
    ({
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(text))
          controller.close()
        },
      }),
      duplex: "half",
    }) as RequestInit

  test("지정 = 그 값을 넘는 본문 413 (Content-Length · 스트림), 이하 = 처리", async () => {
    await withServer({ auth: bearerAuth, server: { maxBodyBytes: 1024 } }, async ({ url }) => {
      const ok = await call(url, "execute", { command: "ping" }, { headers: { Authorization: "Bearer admin" } })
      assert.deepEqual(ok.structuredContent, { pong: true, principal: "user_admin" })
      const declared = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "x".repeat(1025) })
      assert.equal(declared.status, 413)
      assert.deepEqual(((await declared.json()) as { error: unknown }).error, { code: -32_000, message: "Request body too large." })
      const stream = await fetch(url, streamed(" ".repeat(1025)))
      assert.equal(stream.status, 413)
      await stream.body?.cancel()
      // 1024 바이트 = 상한 안 (JSON 아님 → 413 이 아닌 다른 거부)
      const edge = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "x".repeat(1024) })
      assert.notEqual(edge.status, 413)
      await edge.body?.cancel()
    })
  })

  test("4 MiB 보다 크게 = SDK 가 읽는 본문 (JSON 아님) 도 같은 상한. 미지정 = 4 MiB (기존)", async () => {
    const big = "x".repeat(5 * 1024 * 1024)
    await withServer({ server: { maxBodyBytes: 8 * 1024 * 1024 } }, async ({ url }) => {
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: big })
      assert.notEqual(res.status, 413)
      await res.body?.cancel()
    })
    await withServer({}, async ({ url }) => {
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: big })
      assert.equal(res.status, 413)
      await res.body?.cancel()
    })
  })

  test("mext.config.ts server.maxBodyBytes 형식 = 양의 정수", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mext-body-"))
    try {
      for (const [i, value] of ["0", "-1", "1.5", "'4mb'", "Infinity"].entries()) {
        const sub = join(dir, String(i))
        mkdirSync(sub)
        writeFileSync(join(sub, "mext.config.ts"), `export default { server: { maxBodyBytes: ${value} } }\n`)
        await assert.rejects(loadConfig(sub), /server\.maxBodyBytes must be a positive integer/, value)
      }
      writeFileSync(join(dir, "mext.config.ts"), "export default { server: { maxBodyBytes: 1048576 } }\n")
      assert.equal((await loadConfig(dir)).server?.maxBodyBytes, 1_048_576)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** JSON 또는 SSE 응답에서 JSON-RPC 응답 메시지 */
async function readRpc(res: Response): Promise<{ result?: unknown; error?: unknown }> {
  const text = await res.text()
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) return JSON.parse(text)
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue
    const message = JSON.parse(line.slice(5)) as { id?: unknown; result?: unknown; error?: unknown }
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) return message
  }
  throw new Error(`no JSON-RPC response in SSE: ${text}`)
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) assert.fail("timed out")
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe("auth 두 번째 인자 { app } (config.auth)", () => {
  interface TokenApp {
    tokens: Map<string, Principal>
    revoked: Set<string>
  }
  const makeApp = (): TokenApp => ({
    tokens: new Map([["opaque-1", { id: "user_opaque", kind: "token", scopes: ["*"] } as Principal]]),
    revoked: new Set(["opaque-revoked"]),
  })
  // ctx.app 과 비교하려고 명령어가 app 을 돌려준다
  let seenByCommand: unknown
  const appRegistry = createRegistry({
    commands: [
      {
        id: "whoami",
        command: defineCommand({
          description: "Who am I",
          input: z.object({}),
          readOnly: true,
          execute: (_input, ctx) => {
            seenByCommand = ctx.app
            return { id: ctx.principal.id }
          },
        }),
      },
    ],
  })
  const authOf = (seen: unknown[]) => async ({ authorization }: { authorization: string | undefined }, context: McpAuthContext) => {
    const app = await context.app()
    seen.push(app)
    const token = authorization?.replace(/^Bearer\s+/i, "")
    const store = app as unknown as TokenApp | undefined
    if (token === undefined || store === undefined || store.revoked.has(token)) throw unauthenticated("invalid_token")
    const principal = store.tokens.get(token)
    if (!principal) throw unauthenticated("invalid_token")
    return principal
  }

  test("POST /mcp: app() 의 저장소로 토큰 조회 · 명령어 ctx.app 과 같은 인스턴스 · 프로세스당 1회 생성", async () => {
    const seen: unknown[] = []
    const app = makeApp()
    let created = 0
    await withServer(
      {
        registry: appRegistry,
        app: () => {
          created++
          return app as unknown as MextApp
        },
        auth: authOf(seen),
      },
      async ({ url }) => {
        const ok = await call(url, "execute", { command: "whoami" }, { headers: { Authorization: "Bearer opaque-1" } })
        assert.deepEqual(ok.structuredContent, { id: "user_opaque" })
        assert.equal(seenByCommand, app)
        assert.equal(seen[0], app)
        for (const token of ["opaque-revoked", "unknown"]) {
          const res = await rpc(url, "tools/list", {}, { headers: { Authorization: `Bearer ${token}` } })
          assert.equal(res.status, 401, token)
          await res.body?.cancel()
        }
        assert.equal(created, 1)
        assert.ok(seen.every((a) => a === app))
      },
    )
  })

  test("HTTP API · routes · meta 경로도 같은 app", async () => {
    const seen: unknown[] = []
    const app = makeApp()
    const handler = createMcpFetchHandler({
      registry: appRegistry,
      app: () => app as unknown as MextApp,
      auth: authOf(seen),
      api: { versions: { v1: { status: "current" } } },
      meta: { access: "auth", info: { name: "t", builtAt: "2026-01-01T00:00:00Z", environment: "test" } },
      routes: [{ path: "/me", methods: ["GET"], load: async () => ({ auth: true, GET: (_r, ctx) => Response.json({ app: ctx.app === app }) }) }],
    })
    const headers = { Authorization: "Bearer opaque-1" }
    const base = "http://127.0.0.1:3100"
    const apiRes = await handler.fetch(new Request(`${base}/v1/openapi.json`, { headers }))
    await apiRes.body?.cancel()
    const route = await handler.fetch(new Request(`${base}/me`, { headers }))
    assert.equal(route.status, 200)
    assert.deepEqual(await route.json(), { app: true })
    const metaRes = await handler.fetch(new Request(`${base}/.well-known/mext`, { headers }))
    assert.equal(metaRes.status, 200)
    await metaRes.body?.cancel()
    const revoked = await handler.fetch(new Request(`${base}/.well-known/mext`, { headers: { Authorization: "Bearer opaque-revoked" } }))
    assert.equal(revoked.status, 401)
    await revoked.body?.cancel()
    assert.ok(seen.length >= 3, String(seen.length))
    assert.ok(seen.every((a) => a === app))
  })

  test("app 미설정 프로젝트: 1인자 auth 그대로 · 2인자 auth 는 app = undefined", async () => {
    const seen: unknown[] = []
    await withServer({ auth: bearerAuth }, async ({ url }) => {
      const read = await call(url, "execute", { command: "ping" }, { headers: { Authorization: "Bearer admin" } })
      assert.equal((read.structuredContent as { principal: string }).principal, "user_admin")
    })
    await withServer(
      {
        auth: async (_req, ctx) => {
          seen.push(await ctx.app())
          return TOKENS.admin!
        },
      },
      async ({ url }) => {
        await call(url, "execute", { command: "ping" })
        assert.deepEqual(seen, [undefined])
      },
    )
  })

  test("lazy: 1인자 auth 는 app 을 만들지 않는다 · 실패하는 onStart 에서도 공개 요청 (/health · 메타) 정상", async () => {
    let created = 0
    const handler = createMcpFetchHandler({
      registry: appRegistry,
      app: () => {
        created++
        throw new Error("onStart failed")
      },
      auth: bearerAuth,
      meta: { access: "public", info: { name: "t", builtAt: "2026-01-01T00:00:00Z", environment: "test" } },
    })
    const base = "http://127.0.0.1:3100"
    for (const path of ["/health", "/.well-known/mext"]) {
      for (const headers of [{} as Record<string, string>, { Authorization: "Bearer admin" }]) {
        const res = await handler.fetch(new Request(`${base}${path}`, { headers }))
        assert.equal(res.status, 200, path)
        await res.body?.cancel()
      }
    }
    const list = await handler.fetch(
      new Request(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": VERSION, "Mcp-Method": "tools/list", Authorization: "Bearer admin" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": VERSION, "io.modelcontextprotocol/clientCapabilities": {} } } }),
      }),
    )
    assert.equal(list.status, 200)
    await list.body?.cancel()
    assert.equal(created, 0)
  })

  test("app() 실패 = 해당 요청 500 (+ onerror), 다음 요청에서 재시도", async () => {
    const app = makeApp()
    let created = 0
    const errors: unknown[] = []
    await withServer(
      {
        registry: appRegistry,
        app: () => {
          if (++created === 1) throw new Error("onStart failed")
          return app as unknown as MextApp
        },
        auth: authOf([]),
        onerror: (e) => errors.push(e),
      },
      async ({ url }) => {
        const headers = { headers: { Authorization: "Bearer opaque-1" } }
        const first = await rpc(url, "tools/list", {}, headers)
        assert.equal(first.status, 500)
        await first.body?.cancel()
        assert.equal(errors.length, 1)
        const second = await rpc(url, "tools/list", {}, headers)
        assert.equal(second.status, 200)
        await second.body?.cancel()
        assert.equal(created, 2)
      },
    )
  })
})

describe("auth req 의 협상 정보 (protocolVersion · clientCapabilities, 자가 신고 값)", () => {
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(body),
    })
  const pick = (req: McpAuthRequest) => ({ protocolVersion: req.protocolVersion, clientCapabilities: req.clientCapabilities, keys: Object.keys(req).sort() })

  test("2026-07-28: 요청 _meta 의 protocolVersion · clientCapabilities", async () => {
    const seen: ReturnType<typeof pick>[] = []
    await withServer({ auth: (req) => (seen.push(pick(req)), TOKENS.admin!) }, async ({ url }) => {
      const res = await rpc(url, "tools/list", {}, { meta: { "io.modelcontextprotocol/clientCapabilities": { elicitation: {}, extensions: { x: {} } } } })
      assert.equal(res.status, 200)
      await res.body?.cancel()
    })
    assert.equal(seen[0]!.protocolVersion, VERSION)
    assert.deepEqual(seen[0]!.clientCapabilities, { elicitation: {}, extensions: { x: {} } })
  })

  test("2025: initialize = params.protocolVersion · params.capabilities, 그 밖의 요청 = MCP-Protocol-Version 헤더 · capabilities 없음", async () => {
    const seen: ReturnType<typeof pick>[] = []
    await withServer({ auth: (req) => (seen.push(pick(req)), TOKENS.admin!) }, async ({ url }) => {
      const init = await post(
        url,
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: { roots: {} }, clientInfo: { name: "old", version: "1" } } },
        { "MCP-Protocol-Version": "2025-11-25" },
      )
      await init.body?.cancel()
      const list = await post(url, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, { "MCP-Protocol-Version": "2025-11-25" })
      await list.body?.cancel()
      const bare = await post(url, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} })
      await bare.body?.cancel()
    })
    assert.deepEqual(seen[0]!.protocolVersion, "2025-06-18")
    assert.deepEqual(seen[0]!.clientCapabilities, { roots: {} })
    assert.equal(seen[1]!.protocolVersion, "2025-11-25")
    assert.equal(seen[1]!.clientCapabilities, undefined)
    assert.ok(!seen[1]!.keys.includes("clientCapabilities"))
    assert.ok(!seen[2]!.keys.includes("protocolVersion"))
  })

  test("routes · HTTP API · 메타 경로 = 필드 없음. 판정에 쓰이지 않는다 (1인자 auth 동작 불변)", async () => {
    const seen: string[][] = []
    const handler = createMcpFetchHandler({
      registry,
      auth: (req) => (seen.push(Object.keys(req)), TOKENS.admin!),
      api: { versions: { v1: { status: "current" } } },
      meta: { access: "public", info: { name: "t", builtAt: "2026-01-01T00:00:00Z", environment: "test" } },
      routes: [{ path: "/me", methods: ["GET"], load: async () => ({ auth: true, GET: () => new Response("ok") }) }],
    })
    const headers = { Authorization: "Bearer admin", "MCP-Protocol-Version": VERSION }
    for (const path of ["/me", "/v1/openapi.json", "/.well-known/mext"]) {
      const res = await handler.fetch(new Request(`http://127.0.0.1:3100${path}`, { headers }))
      assert.equal(res.status, 200, path)
      await res.body?.cancel()
    }
    assert.ok(seen.length >= 2, String(seen.length)) // openapi.json 은 기본 공개 = auth 안 부름
    for (const keys of seen) assert.ok(!keys.includes("protocolVersion") && !keys.includes("clientCapabilities"), keys.join())
  })
})
