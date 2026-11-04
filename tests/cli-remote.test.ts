import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import {
  buildManifest,
  clientManifest,
  dispatcherInputSchema,
  errorResult,
  help,
  loadRegistry,
  memoryState,
  mextVersion,
  registryManifestHash,
  runCli,
  runCustomerCli,
  startMcpHttpServer,
  unauthenticated,
  type CliIo,
  type CustomerCliConfig,
  type McpHttpOptions,
  type McpHttpServer,
  type MextState,
  type MextStore,
  type Principal,
  type Registry,
} from "@obov/mext"
import { state as waitState } from "./fixtures/mcp/commands/jobs/wait.ts"
import { state as tasksState } from "./fixtures/tasks/state.ts"

const VERSION = "2026-07-28"
const basicDir = join(import.meta.dirname, "fixtures/cli/basic")
const mcpCommandsDir = join(import.meta.dirname, "fixtures/mcp/commands")

interface Run {
  code: number
  stdout: string
  stderr: string
}

type MextIo = Partial<CliIo> & { input?: string; onStderr?: (chunk: string) => void }

async function mext(argv: string[], io: MextIo = {}): Promise<Run> {
  let stdout = ""
  let stderr = ""
  const { input, onStderr, ...rest } = io
  const code = await runCli(argv, {
    cwd: basicDir,
    isTTY: false,
    env: {},
    stdin: Readable.from(input === undefined ? [] : [input]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: {
      write: (s: string) => {
        stderr += s
        onStderr?.(s)
      },
    },
    ...rest,
  })
  return { code, stdout, stderr }
}

const json = (s: string): unknown => JSON.parse(s)

/** 2026-07-28 tools/call (MCP 클라이언트가 보내는 형태) → result */
async function rpcCall(url: string, token: string, command: string, args: Record<string, unknown>) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "execute",
      "Mcp-Param-Command": command,
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "execute",
        arguments: { command, args },
        _meta: { "io.modelcontextprotocol/protocolVersion": VERSION, "io.modelcontextprotocol/clientCapabilities": {} },
      },
    }),
  })
  assert.equal(res.status, 200)
  return ((await res.json()) as { result: { structuredContent: unknown; isError?: boolean } }).result
}

/** 토큰 표 기반 auth. 표는 테스트 인가 서버가 발급 토큰을 추가 */
function tokenAuth(tokens: Map<string, Principal>): McpHttpOptions["auth"] {
  return ({ authorization }) => {
    if (authorization === undefined) throw unauthenticated("missing_token")
    const principal = tokens.get(authorization.replace(/^Bearer\s+/i, ""))
    if (!principal) throw unauthenticated("invalid_token")
    return principal
  }
}

const baseTokens = (): Map<string, Principal> =>
  new Map<string, Principal>([
    ["admin", { id: "user_admin", kind: "token", scopes: ["*"] }],
    ["reader", { id: "user_reader", kind: "token", scopes: [] }],
  ])

let basicRegistry: Registry
before(async () => {
  basicRegistry = await loadRegistry(join(basicDir, "commands"))
})

// ---------------------------------------------------------------- 실행 · 출력 · help (execute)

describe("mext run --url (execute)", () => {
  let server: McpHttpServer
  const tokens = baseTokens()
  before(async () => {
    server = await startMcpHttpServer({ registry: basicRegistry, auth: tokenAuth(tokens), server: { port: 0 } })
  })
  after(() => server.close())
  const admin = () => ({ env: { MEXT_TOKEN: "admin" } })

  test("같은 토큰: mext run --url --json = MCP structuredContent", async () => {
    const cases: [string[], string, Record<string, unknown>][] = [
      [["users", "get", "usr_1", "--verbose"], "users.get", { id: "usr_1", verbose: true }],
      [
        ["users", "list", "--status", "disabled", "--tag", "a", "--tag", "b", "--filter.min-age", "30", "--limit", "5"],
        "users.list",
        { status: "disabled", tag: ["a", "b"], filter: { minAge: 30 }, limit: 5 },
      ],
      [["ping"], "ping", {}],
    ]
    for (const [argv, command, args] of cases) {
      const r = await mext(["run", "--url", server.url, ...argv, "--json"], admin())
      assert.equal(r.code, 0, r.stderr)
      const expected = (await rpcCall(server.url, "admin", command, args)).structuredContent
      assert.deepEqual(json(r.stdout), expected)
      assert.equal(r.stdout, `${JSON.stringify(expected, null, 2)}\n`)
    }
    const ping = json((await mext(["run", "--url", server.url, "ping", "--json"], admin())).stdout) as { principal: string }
    assert.equal(ping.principal, "user_admin")
  })

  test("MEXT_URL · 사람용 출력 · 별칭 · stdin = 로컬과 같은 결과", async () => {
    const remote = { env: { MEXT_URL: server.url, MEXT_TOKEN: "admin" } }
    const argvs = [
      ["run", "users", "get", "usr_1"],
      ["run", "users", "list", "--tag", "x", "--filter.min-age", "3"],
      ["run", "users", "fetch", "usr_2", "--json"],
      ["run", "--json", "users", "get", "-"],
      ["run", "jobs", "run", "ok"],
    ]
    for (const argv of argvs) {
      const input = argv.includes("-") ? '{"id":"s","verbose":true}' : undefined
      const local = await mext(argv, input === undefined ? {} : { input })
      const r = await mext(argv, { ...remote, ...(input === undefined ? {} : { input }) })
      assert.deepEqual(r, local, argv.join(" "))
    }
  })

  test("원격 help = 서버 help 로 만든 같은 텍스트 · --help --json = 서버 help", async () => {
    const env = { env: { MEXT_URL: server.url, MEXT_TOKEN: "admin" } }
    for (const argv of [
      ["run", "help"],
      ["run", "--help"],
      ["run", "users", "--help"],
      ["run", "help", "users"],
      ["run", "users", "list", "--help"],
      ["run", "users", "get", "-h"],
      ["run", "users", "delete", "--help"],
      ["run", "jobs", "run", "--help"],
    ]) {
      const local = await mext(argv)
      const r = await mext(argv, env)
      assert.equal(r.code, 0, r.stderr)
      assert.equal(r.stdout, local.stdout, argv.join(" "))
    }
    const viaFlag = await mext(["run", "--url", server.url, "users", "get", "--help"], admin())
    assert.match(viaFlag.stdout, new RegExp(`mext run --url ${server.url.replace(/[.]/g, "\\.")} users get <id> \\[flags\\]`))
    const data = json((await mext(["run", "--url", server.url, "users", "get", "--help", "--json"], admin())).stdout)
    assert.deepEqual(data, help(basicRegistry, "users.get"))
  })

  test("오류 exit code = 로컬과 같음 (2 · 1 · 77) · 서버 오류 본문", async () => {
    const env = { env: { MEXT_URL: server.url, MEXT_TOKEN: "admin" } }
    // UNKNOWN_COMMAND (suggested · usage) · 네임스페이스만 · INVALID_ARGUMENT (서버 검증) · 모르는 플래그 (CLI)
    for (const argv of [
      ["run", "users", "gett", "--json"],
      ["run", "usres", "get"],
      ["run", "users"],
      ["run"],
      ["run", "users", "get", "--json"],
      ["run", "users", "get"],
      ["run", "users", "get", "x", "--verbos"],
      ["run", "jobs", "run", "auth", "--json"],
    ]) {
      const local = await mext(argv)
      const r = await mext(argv, env)
      assert.equal(r.code, local.code, argv.join(" "))
      if (argv.includes("--json")) {
        // 진행률 줄 뒤의 JSON 오류 본문
        assert.equal(r.stderr.slice(0, r.stderr.indexOf("{")), local.stderr.slice(0, local.stderr.indexOf("{")))
        const a = json(r.stderr.slice(r.stderr.indexOf("{"))) as Record<string, unknown>
        const b = json(local.stderr.slice(local.stderr.indexOf("{"))) as Record<string, unknown>
        // 원격 UNAUTHENTICATED 에는 login 안내가 붙는다
        delete a.login
        assert.deepEqual(a, b, argv.join(" "))
      } else {
        assert.equal(r.stderr, local.stderr, argv.join(" "))
      }
    }
    // 핸들러 예외 = exit 1, --json = 서버 오류 본문 그대로 (EXECUTION_FAILED)
    const fail = await mext(["run", "jobs", "run", "fail", "--json"], env)
    assert.equal(fail.code, 1)
    const expected = await rpcCall(server.url, "admin", "jobs.run", { mode: "fail" })
    assert.deepEqual(json(fail.stderr.slice(fail.stderr.indexOf("{"))), (expected.structuredContent as { error: unknown }).error)
    assert.match(fail.stderr, /^\[1\/2\] started\n/)
  })

  test("토큰 없음 = login 안내 + exit 77 · 잘못된 토큰 · PERMISSION_DENIED", async () => {
    const none = await mext(["run", "--url", server.url, "users", "get", "usr_1"])
    assert.equal(none.code, 77)
    assert.equal(none.stdout, "")
    assert.match(none.stderr, /^error: Authentication required\.\n/)
    assert.ok(none.stderr.includes(`Run "mext login --url ${server.url}" to log in.`), none.stderr)
    const noneJson = json((await mext(["run", "--url", server.url, "ping", "--json"])).stderr)
    assert.deepEqual(noneJson, {
      code: "UNAUTHENTICATED",
      message: "Authentication required.",
      reason: "missing_token",
      login: `mext login --url ${server.url}`,
    })

    const bad = await mext(["run", "--url", server.url, "ping", "--json"], { env: { MEXT_TOKEN: "nope" } })
    assert.equal(bad.code, 77)
    assert.equal((json(bad.stderr) as { reason: string }).reason, "invalid_token")

    const denied = await mext(["run", "--url", server.url, "users", "delete", "usr_1", "--yes", "--json"], {
      env: { MEXT_TOKEN: "reader" },
    })
    assert.equal(denied.code, 77)
    const expected = await rpcCall(server.url, "reader", "users.delete", { id: "usr_1" })
    assert.deepEqual(json(denied.stderr), (expected.structuredContent as { error: unknown }).error)
  })

  test("ctx.progress → stderr (SSE)", async () => {
    const r = await mext(["run", "--url", server.url, "jobs", "run", "ok", "--json"], admin())
    assert.equal(r.code, 0)
    assert.equal(r.stdout, '"done"\n')
    assert.equal(r.stderr, "[1/2] started\n[2/2]\n")
  })

  test("--url 형식 · 연결 실패", async () => {
    const bad = await mext(["run", "--url", "ftp://x", "ping"])
    assert.equal(bad.code, 2)
    const down = await mext(["run", "--url", "http://127.0.0.1:9/mcp", "ping", "--json"])
    assert.equal(down.code, 1)
    assert.equal((json(down.stderr) as { code: string }).code, "REMOTE_ERROR")
  })
})

// ---------------------------------------------------------------- split

test("split 노출: help 의 tool 로 query · mutate 선택", async () => {
  const server = await startMcpHttpServer({
    registry: basicRegistry,
    auth: tokenAuth(baseTokens()),
    tools: "split",
    server: { port: 0 },
  })
  try {
    const env = { env: { MEXT_URL: server.url, MEXT_TOKEN: "admin" } }
    const get = await mext(["run", "users", "get", "usr_1", "--json"], env)
    assert.equal(get.code, 0, get.stderr)
    assert.deepEqual(json(get.stdout), { id: "usr_1", name: "Ada" })
    const write = await mext(["run", "jobs", "run", "ok", "--json"], env)
    assert.equal(write.code, 0, write.stderr)
    assert.equal(write.stdout, '"done"\n')
  } finally {
    await server.close()
  }
})

// ---------------------------------------------------------------- command 노출 (§12.2)

describe("command 노출: mext run --url · 고객 CLI 결과 = execute 방식", () => {
  let execute: McpHttpServer
  let command: McpHttpServer
  before(async () => {
    execute = await startMcpHttpServer({ registry: basicRegistry, auth: tokenAuth(baseTokens()), server: { port: 0 } })
    command = await startMcpHttpServer({
      registry: basicRegistry,
      auth: tokenAuth(baseTokens()),
      tools: "command",
      server: { port: 0 },
    })
  })
  after(async () => {
    await execute.close()
    await command.close()
  })

  // 실행 · 별칭 · positional · stdin · 진행률 · 핸들러 예외 · MRTR (확인 · 입력) · 로컬 파싱 오류 · 서버 검증 오류 · 명령어 help
  const cases: { argv: string[]; input?: string; isTTY?: boolean }[] = [
    { argv: ["users", "get", "usr_1"] },
    { argv: ["users", "get", "usr_1", "--verbose", "--json"] },
    { argv: ["users", "fetch", "usr_2", "--json"] },
    { argv: ["--json", "users", "get", "-"], input: '{"id":"s","verbose":true}' },
    { argv: ["users", "list", "--status", "disabled", "--tag", "a", "--tag", "b", "--filter.min-age", "30", "--json"] },
    { argv: ["ping", "--json"] },
    { argv: ["jobs", "run", "ok", "--json"] },
    { argv: ["jobs", "run", "fail", "--json"] },
    { argv: ["users", "delete", "u1", "--yes", "--json"] },
    { argv: ["users", "delete", "u1", "--json"] },
    { argv: ["users", "delete", "u1", "--json"], isTTY: true, input: "y\n" },
    { argv: ["jobs", "run", "ask", "--json"], isTTY: true, input: "Ada\n36\n" },
    { argv: ["users", "gett", "--json"] },
    { argv: ["usres", "get"] },
    { argv: ["users", "get", "--json"] },
    { argv: ["users", "get", "x", "--verbos"] },
    { argv: ["users", "get", "--help"] },
    { argv: ["users", "delete", "--help", "--json"] },
  ]
  /** --help --json 은 JSON 값으로 비교 (tools/list 의 inputSchema = SDK 가 type 키를 앞에 둔다) */
  const same = (actual: Run, expected: Run, label: string): void => {
    if (!label.includes("--help --json")) return assert.deepEqual(actual, expected, label)
    assert.deepEqual({ ...actual, stdout: json(actual.stdout) }, { ...expected, stdout: json(expected.stdout) }, label)
  }

  test("mext run --url (범용: server/discover 의 tools) = execute 방식", async () => {
    const cache = await mkdtemp(join(tmpdir(), "mext-command-cache-"))
    try {
      for (const { argv, input, isTTY } of cases) {
        const io = (url: string, env: Record<string, string> = {}) => ({
          env: { MEXT_URL: url, MEXT_TOKEN: "admin", ...env },
          ...(input === undefined ? {} : { input }),
          ...(isTTY ? { isTTY } : {}),
        })
        const expected = await mext(["run", ...argv], io(execute.url))
        const r = await mext(["run", ...argv], io(command.url))
        same(r, expected, argv.join(" "))
        // 스키마 캐시 (노출 방식 포함) 로 다시 실행해도 같음
        await mext(["run", ...argv], io(command.url, { MEXT_CACHE_DIR: cache }))
        const cached = await mext(["run", ...argv], io(command.url, { MEXT_CACHE_DIR: cache }))
        same(cached, expected, `cached ${argv.join(" ")}`)
      }
      const [file] = await readdir(cache)
      const entry = JSON.parse(await readFile(join(cache, file!), "utf8")) as { exposure: string; tools: { name: string }[] }
      assert.equal(entry.exposure, "command")
      assert.ok(entry.tools.some((t) => t.name === "users.get"))
    } finally {
      await rm(cache, { recursive: true, force: true })
    }
  })

  test("고객 CLI (번들 = manifest tools · 범용 = server/discover) = execute 방식", async () => {
    const manifest = clientManifest(buildManifest(basicRegistry))
    const config = (url: string, tools: "execute" | "command" | undefined): CustomerCliConfig => ({
      bin: "myapp",
      url,
      version: "1.0.0",
      packageName: "myapp",
      mextVersion: mextVersion(),
      manifestHash: registryManifestHash(basicRegistry),
      ...(tools === undefined ? {} : { manifest: { ...manifest, tools } }),
    })
    for (const { argv, input, isTTY } of cases) {
      const run = async (c: CustomerCliConfig): Promise<Run> => {
        let stdout = ""
        let stderr = ""
        const code = await runCustomerCli(c, argv, {
          cwd: basicDir,
          isTTY: isTTY === true,
          env: { MYAPP_TOKEN: "admin" },
          stdin: Readable.from(input === undefined ? [] : [input]),
          stdout: { write: (s: string) => (stdout += s) },
          stderr: { write: (s: string) => (stderr += s) },
        })
        return { code, stdout, stderr }
      }
      const expected = await run(config(execute.url, "execute"))
      same(await run(config(command.url, "command")), expected, `bundled ${argv.join(" ")}`)
      same(await run(config(command.url, undefined)), await run(config(execute.url, undefined)), `universal ${argv.join(" ")}`)
    }
  })
})

// ---------------------------------------------------------------- SIGINT

test("SIGINT = 응답 스트림 종료 → 서버 ctx.signal abort · exit 130", async () => {
  const registry = await loadRegistry(mcpCommandsDir)
  const server = await startMcpHttpServer({ registry, server: { port: 0 } })
  try {
    const controller = new AbortController()
    const aborted = waitState.aborted
    const pending = mext(["run", "--url", server.url, "jobs", "wait", "--json"], {
      signal: controller.signal,
      onStderr: (s) => {
        if (s.includes("started")) controller.abort()
      },
    })
    const r = await pending
    assert.equal(r.code, 130)
    assert.match(r.stderr, /"code": "INTERRUPTED"/)
    for (let i = 0; i < 100 && waitState.aborted === aborted; i++) await new Promise((res) => setTimeout(res, 10))
    assert.equal(waitState.aborted, aborted + 1)
  } finally {
    await server.close()
  }
})

// ---------------------------------------------------------------- MRTR (stub 서버)

interface StubCall {
  headers: IncomingMessage["headers"]
  params: Record<string, unknown>
}

/** InputRequiredResult 를 돌려주는 최소 MCP 서버. help 는 Registry 의 help(), users.delete · jobs.run(ask) 만 MRTR */
async function startMrtrStub(registry: Registry) {
  const calls: StubCall[] = []
  const confirmSchema = { type: "object", properties: { confirm: { type: "boolean" } }, required: ["confirm"] }
  const askSchema = {
    type: "object",
    properties: { name: { type: "string" }, age: { type: "number" } },
    required: ["name", "age"],
  }
  const result = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value })
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    const msg = JSON.parse(body) as { id: number; method: string; params: Record<string, unknown> }
    const reply = (r: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: r }))
    }
    if (msg.method === "tools/list") {
      return reply({ tools: [{ name: "execute", inputSchema: dispatcherInputSchema() }] })
    }
    if (msg.method === "server/discover") {
      // discover 없는 서버 = dispatcher 로 간주 (노출 방식 미상)
      res.writeHead(200, { "Content-Type": "application/json" })
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }))
    }
    calls.push({ headers: req.headers, params: msg.params })
    const { command, args } = msg.params.arguments as { command: string; args?: Record<string, unknown> }
    const responses = msg.params.inputResponses as Record<string, { action: string; content?: Record<string, unknown> }> | undefined
    if (command === "help") {
      try {
        return reply(result(help(registry, args?.target as string | undefined)))
      } catch (error) {
        return reply(errorResult(error))
      }
    }
    if (command === "users.delete") {
      const answer = responses?.confirm
      if (answer === undefined || msg.params.requestState !== "state-1") {
        return reply({
          resultType: "input_required",
          inputRequests: {
            confirm: {
              method: "elicitation/create",
              params: { mode: "form", message: `Delete ${String(args?.id)}?`, requestedSchema: confirmSchema },
            },
          },
          requestState: "state-1",
        })
      }
      return reply(result({ deleted: answer.action === "accept" && answer.content?.confirm === true ? args?.id : null }))
    }
    if (command === "jobs.run") {
      // requestState 없이 inputRequests 만
      if (responses?.who === undefined) {
        return reply({
          resultType: "input_required",
          inputRequests: {
            who: { method: "elicitation/create", params: { mode: "form", message: "Who?", requestedSchema: askSchema } },
          },
        })
      }
      return reply(result(responses.who.content))
    }
    reply(result(null))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
  return { url, calls, close: () => closeServer(server) }
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections()
  return new Promise((resolve) => server.close(() => resolve()))
}

describe("InputRequiredResult (MRTR) → 프롬프트 → inputResponses 재시도", () => {
  let stub: Awaited<ReturnType<typeof startMrtrStub>>
  before(async () => {
    stub = await startMrtrStub(basicRegistry)
  })
  after(() => stub.close())

  test("--yes: 확인 승인 · requestState 그대로 · 새 JSON-RPC id · 헤더", async () => {
    stub.calls.length = 0
    const r = await mext(["run", "--url", stub.url, "users", "delete", "usr_9", "--yes", "--json"])
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(json(r.stdout), { deleted: "usr_9" })
    const [first, retry] = stub.calls.filter((c) => (c.params.arguments as { command: string }).command === "users.delete")
    assert.ok(first && retry)
    assert.equal(first.params.inputResponses, undefined)
    assert.equal(first.params.requestState, undefined)
    assert.deepEqual(retry.params.inputResponses, { confirm: { action: "accept", content: { confirm: true } } })
    assert.equal(retry.params.requestState, "state-1")
    assert.deepEqual(retry.params.arguments, first.params.arguments)
    assert.equal(retry.headers["mcp-param-command"], "users.delete")
    assert.equal(retry.headers["mcp-name"], "execute")
    const meta = retry.params._meta as Record<string, unknown>
    assert.equal(meta["io.modelcontextprotocol/protocolVersion"], VERSION)
    assert.deepEqual(meta["io.modelcontextprotocol/clientCapabilities"], {
      elicitation: { form: {}, url: {} },
      extensions: { "io.modelcontextprotocol/tasks": {} },
    })
  })

  test("TTY 없음 + --yes 없음 = INPUT_UNAVAILABLE (exit 2)", async () => {
    const r = await mext(["run", "--url", stub.url, "users", "delete", "usr_9", "--json"])
    assert.equal(r.code, 2)
    const e = json(r.stderr) as { code: string; message: string }
    assert.equal(e.code, "INPUT_UNAVAILABLE")
    assert.match(e.message, /Pass --yes/)
  })

  test("TTY: 확인 프롬프트 [y/N] · 입력 프롬프트 (스키마 모양으로 변환) · requestState 없으면 보내지 않음", async () => {
    const yes = await mext(["run", "--url", stub.url, "users", "delete", "usr_9", "--json"], { isTTY: true, input: "y\n" })
    assert.equal(yes.code, 0, yes.stderr)
    assert.equal(yes.stderr, "Delete usr_9? [y/N] ")
    assert.deepEqual(json(yes.stdout), { deleted: "usr_9" })
    const no = await mext(["run", "--url", stub.url, "users", "delete", "usr_9", "--json"], { isTTY: true, input: "n\n" })
    assert.deepEqual(json(no.stdout), { deleted: null })

    stub.calls.length = 0
    const ask = await mext(["run", "--url", stub.url, "jobs", "run", "ask", "--json"], { isTTY: true, input: "Ada\n36\n" })
    assert.equal(ask.code, 0, ask.stderr)
    assert.deepEqual(json(ask.stdout), { name: "Ada", age: 36 })
    assert.equal(ask.stderr, "Who?\n  name:   age: ")
    const retry = stub.calls.at(-1)!
    assert.equal("requestState" in retry.params, false)
    const noTty = await mext(["run", "--url", stub.url, "jobs", "run", "ask"])
    assert.equal(noTty.code, 2)
    assert.match(noTty.stderr, /Who\?.*stdin is not a terminal/)
  })
})

// ---------------------------------------------------------------- login (OAuth · PKCE · loopback)

interface AuthServer {
  issuer: string
  requests: { path: string; params: Record<string, string> }[]
  revoke(accessToken: string): void
  close(): Promise<void>
}

/** 최소 인가 서버: RFC 8414 메타데이터 · 동적 등록 · authorize 자동 승인 (iss 포함) · token (PKCE S256 · resource 검사) · refresh */
async function startAuthServer(tokens: Map<string, Principal>): Promise<AuthServer> {
  const requests: AuthServer["requests"] = []
  const clients = new Map<string, string[]>()
  const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string; resource: string; scope: string }>()
  const refreshTokens = new Map<string, { clientId: string; resource: string }>()
  let n = 0
  let issuer = ""
  const principal: Principal = { id: "user_oauth", kind: "token", scopes: ["*"] }
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body))
  }
  const issue = (clientId: string, resource: string, scope?: string) => {
    const access = `at_${++n}`
    const refresh = `rt_${n}`
    tokens.set(access, principal)
    refreshTokens.set(refresh, { clientId, resource })
    return { access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: refresh, ...(scope ? { scope } : {}) }
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", issuer)
    let body = ""
    for await (const chunk of req) body += chunk
    const params = Object.fromEntries(
      req.method === "POST" && req.headers["content-type"]?.includes("x-www-form-urlencoded")
        ? new URLSearchParams(body)
        : url.searchParams,
    )
    requests.push({ path: url.pathname, params })
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return send(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        authorization_response_iss_parameter_supported: true,
      })
    }
    if (url.pathname === "/register" && req.method === "POST") {
      const meta = JSON.parse(body) as { redirect_uris: string[] }
      const clientId = `client_${++n}`
      clients.set(clientId, meta.redirect_uris)
      return send(res, 201, { ...meta, client_id: clientId })
    }
    if (url.pathname === "/authorize") {
      const p = url.searchParams
      const redirect = p.get("redirect_uri") ?? ""
      if (!clients.get(p.get("client_id") ?? "")?.includes(redirect) || p.get("code_challenge_method") !== "S256") {
        return send(res, 400, { error: "invalid_request" })
      }
      const code = `code_${++n}`
      codes.set(code, {
        clientId: p.get("client_id")!,
        redirectUri: redirect,
        challenge: p.get("code_challenge") ?? "",
        resource: p.get("resource") ?? "",
        scope: p.get("scope") ?? "",
      })
      const target = new URL(redirect)
      target.searchParams.set("code", code)
      target.searchParams.set("state", p.get("state") ?? "")
      target.searchParams.set("iss", issuer)
      res.writeHead(302, { Location: target.href }).end()
      return
    }
    if (url.pathname === "/token" && req.method === "POST") {
      if (params.grant_type === "authorization_code") {
        const c = codes.get(params.code ?? "")
        codes.delete(params.code ?? "")
        const challenge = createHash("sha256").update(params.code_verifier ?? "").digest("base64url")
        if (
          !c ||
          c.clientId !== params.client_id ||
          c.redirectUri !== params.redirect_uri ||
          c.challenge !== challenge ||
          c.resource !== params.resource
        ) {
          return send(res, 400, { error: "invalid_grant" })
        }
        return send(res, 200, issue(c.clientId, c.resource, c.scope))
      }
      if (params.grant_type === "refresh_token") {
        const r = refreshTokens.get(params.refresh_token ?? "")
        if (!r || r.clientId !== params.client_id || r.resource !== params.resource) return send(res, 400, { error: "invalid_grant" })
        refreshTokens.delete(params.refresh_token!)
        return send(res, 200, issue(r.clientId, r.resource))
      }
      return send(res, 400, { error: "unsupported_grant_type" })
    }
    send(res, 404, { error: "not_found" })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { issuer, requests, revoke: (t) => void tokens.delete(t), close: () => closeServer(server) }
}

describe("mext login --url → 저장된 토큰으로 mext run --url", () => {
  let as: AuthServer
  let mcp: McpHttpServer
  let dir: string
  const tokens = baseTokens()
  before(async () => {
    as = await startAuthServer(tokens)
    mcp = await startMcpHttpServer({
      registry: basicRegistry,
      auth: tokenAuth(tokens),
      oauth: { authorizationServers: [as.issuer], scopesSupported: ["users:write"] },
      server: { port: 0 },
    })
    dir = await mkdtemp(join(tmpdir(), "mext-login-"))
  })
  after(async () => {
    await mcp.close()
    await as.close()
    await rm(dir, { recursive: true, force: true })
  })

  /** stderr 에 나온 authorize URL 을 브라우저 대신 따라간다 (자동 승인 → loopback callback) */
  const browser = (seen: { status?: number }) => (chunk: string) => {
    const m = /https?:\/\/127\.0\.0\.1:\d+\/authorize\?\S+/.exec(chunk)
    if (m) void fetch(m[0]).then((res) => (seen.status = res.status))
  }

  test("서버: 보호 자원 메타데이터 · 401 resource_metadata", async () => {
    const meta = await fetch(new URL("/.well-known/oauth-protected-resource/mcp", mcp.url))
    assert.deepEqual(await meta.json(), {
      resource: mcp.url,
      authorization_servers: [as.issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: ["users:write"],
    })
    const root = await fetch(new URL("/.well-known/oauth-protected-resource", mcp.url))
    assert.equal(root.status, 200)
    const res = await fetch(mcp.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
    assert.equal(res.status, 401)
    assert.equal(
      res.headers.get("www-authenticate"),
      `Bearer resource_metadata="${new URL("/.well-known/oauth-protected-resource/mcp", mcp.url).href}"`,
    )
  })

  test("login: 탐색 → 동적 등록 → PKCE · resource → 토큰 저장 (0600) → 호출 성공", async () => {
    const file = join(dir, "credentials.json")
    const env = { MEXT_CREDENTIALS_FILE: file }
    const before = await mext(["run", "--url", mcp.url, "users", "delete", "usr_1", "--yes", "--json"], { env })
    assert.equal(before.code, 77)

    const seen: { status?: number } = {}
    const login = await mext(["login", "--url", mcp.url, "--no-browser"], { env, onStderr: browser(seen) })
    assert.equal(login.code, 0, login.stderr)
    assert.equal(seen.status, 200)
    assert.match(login.stderr, /Open this URL in a browser/)
    assert.match(login.stderr, new RegExp(`Logged in to ${mcp.url.replace(/[.]/g, "\\.")}\\. Token saved to `))

    const authorize = as.requests.find((r) => r.path === "/authorize")!
    assert.equal(authorize.params.resource, mcp.url)
    assert.equal(authorize.params.code_challenge_method, "S256")
    assert.equal(authorize.params.scope, "users:write")
    assert.match(authorize.params.redirect_uri!, /^http:\/\/127\.0\.0\.1:\d+\/callback$/)
    const tokenReq = as.requests.find((r) => r.path === "/token")!
    assert.equal(tokenReq.params.resource, mcp.url)
    assert.ok(tokenReq.params.code_verifier)

    assert.equal((await stat(file)).mode & 0o777, 0o600)
    const saved = json(await readFile(file, "utf8")) as { servers: Record<string, { access_token: string; issuer: string }> }
    assert.equal(saved.servers[mcp.url]?.issuer, as.issuer)

    const ping = await mext(["run", "--url", mcp.url, "ping", "--json"], { env })
    assert.equal(ping.code, 0, ping.stderr)
    assert.equal((json(ping.stdout) as { principal: string }).principal, "user_oauth")
    const write = await mext(["run", "--url", mcp.url, "jobs", "run", "ok", "--json"], { env })
    assert.equal(write.code, 0, write.stderr)

    // access token 무효화 → 401 → refresh_token 으로 갱신 후 재시도 · 새 토큰 저장
    as.revoke(saved.servers[mcp.url]!.access_token)
    const again = await mext(["run", "--url", mcp.url, "ping", "--json"], { env })
    assert.equal(again.code, 0, again.stderr)
    const after = json(await readFile(file, "utf8")) as typeof saved
    assert.notEqual(after.servers[mcp.url]!.access_token, saved.servers[mcp.url]!.access_token)

    // MEXT_TOKEN 이 저장된 토큰보다 우선
    const envToken = await mext(["run", "--url", mcp.url, "ping", "--json"], { env: { ...env, MEXT_TOKEN: "reader" } })
    assert.equal((json(envToken.stdout) as { principal: string }).principal, "user_reader")
  })

  test("login: 인가 서버 정보 없음 · 사용법 오류", async () => {
    const plain = await startMcpHttpServer({ registry: basicRegistry, auth: tokenAuth(baseTokens()), server: { port: 0 } })
    try {
      const r = await mext(["login", "--url", plain.url, "--no-browser", "--json"], {
        env: { MEXT_CREDENTIALS_FILE: join(dir, "none.json") },
      })
      assert.equal(r.code, 1)
      assert.match((json(r.stderr) as { message: string }).message, /protected resource metadata/)
    } finally {
      await plain.close()
    }
    assert.equal((await mext(["login"])).code, 2)
    assert.equal((await mext(["login", "--url", mcp.url, "--bogus"])).code, 2)
  })
})

// ---------------------------------------------------------------- MRTR (실제 서버)

describe("MRTR: 원격 CLI ↔ startMcpHttpServer", () => {
  let server: McpHttpServer
  before(async () => {
    server = await startMcpHttpServer({ registry: basicRegistry, auth: tokenAuth(baseTokens()), server: { port: 0 } })
  })
  after(() => server.close())
  const admin = { MEXT_TOKEN: "admin" }

  test("requiresConfirmation: --yes · TTY 승인 = 실행, TTY 거절 = INPUT_DECLINED", async () => {
    const yes = await mext(["run", "--url", server.url, "users", "delete", "u1", "--yes", "--json"], { env: admin })
    assert.equal(yes.code, 0, yes.stderr)
    assert.deepEqual(json(yes.stdout), { deleted: "u1" })
    const tty = await mext(["run", "--url", server.url, "users", "delete", "u1", "--json"], { env: admin, isTTY: true, input: "y\n" })
    assert.equal(tty.code, 0, tty.stderr)
    assert.deepEqual(json(tty.stdout), { deleted: "u1" })
    const no = await mext(["run", "--url", server.url, "users", "delete", "u1", "--json"], { env: admin, isTTY: true, input: "n\n" })
    assert.equal(no.code, 1)
    assert.match(no.stderr, /"code": ?"INPUT_DECLINED"/)
  })

  test("ctx.ask input: 프롬프트 → inputResponses 재시도", async () => {
    const r = await mext(["run", "--url", server.url, "jobs", "run", "ask", "--json"], { env: admin, isTTY: true, input: "Ada\n36\n" })
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(json(r.stdout), { name: "Ada", age: 36 })
  })

  test("ctx.ask url: 로컬과 같은 프롬프트 → accept · decline 재시도, TTY 없음 · --json = INPUT_UNAVAILABLE (details.url)", async () => {
    const env = { ...admin, SSH_CONNECTION: "10.0.0.1 5000 10.0.0.2 22" } // 브라우저 열지 않음
    const yes = await mext(["run", "--url", server.url, "jobs", "run", "url"], { env, isTTY: true, input: "\n\n" })
    assert.equal(yes.code, 0, yes.stderr)
    assert.match(yes.stdout, /accepted\s+true/)
    assert.match(
      yes.stderr,
      /Connect GitHub\n {2}https:\/\/example\.test\/connect\/github\nOpen this URL\? \[Y\/n\] Open the URL above in a browser\.\nPress Enter when done\. /,
    )
    const no = await mext(["run", "--url", server.url, "jobs", "run", "url"], { env, isTTY: true, input: "n\n" })
    assert.match(no.stdout, /accepted\s+false/)
    for (const io of [{ env: admin }, { env: admin, isTTY: true, input: "\n\n" }]) {
      const r = await mext(["run", "--url", server.url, "jobs", "run", "url", "--yes", "--json"], io)
      assert.equal(r.code, 2)
      const e = json(r.stderr.slice(r.stderr.indexOf("{"))) as { code: string; url: string } // 앞 = 진행률 줄
      assert.deepEqual([e.code, e.url], ["INPUT_UNAVAILABLE", "https://example.test/connect/github"])
    }
  })
})

// ---------------------------------------------------------------- tasks 확장 (§12.6)

/** memoryState + 생성된 taskId 기록 (store 키 mext:task:<taskId>) */
function recordingState() {
  const inner = memoryState()
  const ids: string[] = []
  const store: MextStore = {
    get: (key) => inner.store.get(key),
    delete: (key) => inner.store.delete(key),
    async set(key, value, options) {
      const m = /^mext:task:([^:]+)$/.exec(key)
      if (m && !ids.includes(m[1]!)) ids.push(m[1]!)
      return inner.store.set(key, value, options)
    },
  }
  const state: MextState = { store, bus: inner.bus }
  /** 서버의 task 레코드 status. 기대 값이 될 때까지 기다린다 */
  const status = async (taskId: string, expected: string): Promise<string | undefined> => {
    let last: string | undefined
    for (let i = 0; i < 200; i++) {
      const raw = await inner.store.get(`mext:task:${taskId}`)
      last = raw === undefined ? undefined : (JSON.parse(raw) as { status: string }).status
      if (last === expected) break
      await new Promise((res) => setTimeout(res, 10))
    }
    return last
  }
  return { state, ids, status }
}

describe("tasks 확장: mext run --url · 고객 CLI = 폴링 · 프롬프트 · SIGINT tasks/cancel", () => {
  const tasksDir = join(import.meta.dirname, "fixtures/tasks")
  /** 테스트 간격 (pollIntervalMs = 서버가 CreateTaskResult · tasks/get 으로 알려 주는 값) */
  const timing = { pollIntervalMs: 20, heartbeatMs: 30, lostAfterMs: 2_000, storePollMs: 20, shutdownMs: 500 }
  let registry: Registry
  let rec: ReturnType<typeof recordingState>
  let sync: McpHttpServer
  let tasks: McpHttpServer
  let command: McpHttpServer
  before(async () => {
    registry = await loadRegistry(join(tasksDir, "commands"))
    rec = recordingState()
    const base = { registry, auth: tokenAuth(baseTokens()), server: { port: 0 }, taskTiming: timing }
    sync = await startMcpHttpServer(base) // state 없음 = 동기
    tasks = await startMcpHttpServer({ ...base, state: rec.state })
    command = await startMcpHttpServer({ ...base, state: rec.state, tools: "command" })
  })
  after(async () => {
    await sync.close()
    await tasks.close()
    await command.close()
  })
  const admin = { MEXT_TOKEN: "admin" }
  /** 동기 진행 표시 "[1/2] msg" → task 진행 표시 (D4: statusMessage 그대로) */
  const statusLines = (stderr: string): string => stderr.replace(/^\[\d+(?:\/\d+)?\] /gm, "")

  async function customer(url: string, argv: string[], bundled: boolean, io: MextIo = {}): Promise<Run> {
    let stdout = ""
    let stderr = ""
    const config: CustomerCliConfig = {
      bin: "myapp",
      url,
      version: "1.0.0",
      packageName: "myapp",
      mextVersion: mextVersion(),
      manifestHash: registryManifestHash(registry),
      ...(bundled ? { manifest: clientManifest(buildManifest(registry)) } : {}),
    }
    const code = await runCustomerCli(config, argv, {
      cwd: tasksDir,
      isTTY: io.isTTY === true,
      env: { MYAPP_TOKEN: "admin" },
      stdin: Readable.from(io.input === undefined ? [] : [io.input]),
      stdout: { write: (s: string) => (stdout += s) },
      stderr: { write: (s: string) => (stderr += s) },
    })
    return { code, stdout, stderr }
  }

  test("task 명령어 --json · 사람용 · 오류 결과 = 동기 결과 (execute · command 노출, mext run --url · 고객 CLI)", async () => {
    const cases: { argv: string[]; task: boolean }[] = [
      { argv: ["jobs", "deploy", "--env", "prod", "--json"], task: true },
      { argv: ["jobs", "deploy", "--env", "prod"], task: true },
      { argv: ["jobs", "deploy", "--env", "prod", "--fail", "--json"], task: true },
      { argv: ["jobs", "remove", "--id", "j1", "--yes", "--json"], task: true },
      { argv: ["jobs", "remove", "--id", "j1", "--json"], task: false }, // 확인 (MRTR) 실패 = task 생성 전
      { argv: ["jobs", "status", "--id", "x", "--json"], task: false },
    ]
    for (const { argv, task } of cases) {
      const label = argv.join(" ")
      const expected = await mext(["run", "--url", sync.url, ...argv], { env: admin })
      const runs: [string, () => Promise<Run>][] = [
        ["mext run --url (execute)", () => mext(["run", "--url", tasks.url, ...argv], { env: admin })],
        ["mext run --url (command)", () => mext(["run", "--url", command.url, ...argv], { env: admin })],
        ["고객 CLI 번들", () => customer(tasks.url, argv, true)],
        ["고객 CLI 범용 (command)", () => customer(command.url, argv, false)],
      ]
      for (const [kind, run] of runs) {
        const before = rec.ids.length
        const r = await run()
        assert.equal(rec.ids.length - before, task ? 1 : 0, `${kind}: ${label} task 생성`)
        assert.equal(r.code, expected.code, `${kind}: ${label}\n${r.stderr}`)
        assert.equal(r.stdout, expected.stdout, `${kind}: ${label}`)
        const want = kind.startsWith("고객") ? expected.stderr.replaceAll("mext run --url " + sync.url, "myapp") : expected.stderr
        assert.equal(r.stderr, task ? statusLines(want) : want, `${kind}: ${label}`)
        if (task) assert.equal(await rec.status(rec.ids.at(-1)!, "completed"), "completed")
      }
    }
    // help --json 의 task (command 노출 = tools/list _meta) = execute 방식 서버 help
    const helpArgv = ["jobs", "deploy", "--help", "--json"]
    const help = json((await mext(["run", "--url", sync.url, ...helpArgv], { env: admin })).stdout) as { task?: unknown }
    assert.deepEqual(help.task, { ttlMs: 3_600_000 })
    assert.deepEqual(json((await mext(["run", "--url", command.url, ...helpArgv], { env: admin })).stdout), help)
    const done = await mext(["run", "--url", tasks.url, "jobs", "deploy", "--env", "prod", "--json"], { env: admin })
    assert.deepEqual(json(done.stdout), { env: "prod", deployed: true })
    assert.equal(done.stderr, "deploying prod\n")
  })

  test("input_required = 동기 MRTR 과 같은 프롬프트 → tasks/update (재실행 없음), TTY 없음 = INPUT_UNAVAILABLE + task 취소", async () => {
    const tty = { env: admin, isTTY: true, input: "Ada\ny\n" }
    const expected = await mext(["run", "--url", sync.url, "jobs", "wait", "--json"], tty)
    assert.equal(expected.code, 0, expected.stderr)
    const started = tasksState.waitStarted
    const before = rec.ids.length
    const r = await mext(["run", "--url", tasks.url, "jobs", "wait", "--json"], tty)
    assert.deepEqual(r, expected)
    assert.deepEqual(json(r.stdout), { greeting: "hello Ada" })
    assert.equal(rec.ids.length, before + 1)
    assert.equal(tasksState.waitStarted, started + 1) // task = ask 이전 코드 1회

    const noTty = await mext(["run", "--url", tasks.url, "jobs", "wait", "--json"], { env: admin })
    assert.deepEqual(noTty, await mext(["run", "--url", sync.url, "jobs", "wait", "--json"], { env: admin }))
    assert.equal(noTty.code, 2)
    assert.equal((json(noTty.stderr) as { code: string }).code, "INPUT_UNAVAILABLE")
    // 종료 상태 전에 빠져나감 = tasks/cancel
    assert.equal(await rec.status(rec.ids.at(-1)!, "cancelled"), "cancelled")
  })

  test("failed (TASK_LOST) = REMOTE_ERROR exit 1 · tasks/* 의 Mcp-Name = taskId", async () => {
    const calls: { method: string; name: string | undefined; params: Record<string, unknown> }[] = []
    const stub = createServer(async (req, res) => {
      let body = ""
      for await (const chunk of req) body += chunk
      const msg = JSON.parse(body) as { id: number; method: string; params: Record<string, unknown> }
      calls.push({ method: msg.method, name: req.headers["mcp-name"] as string | undefined, params: msg.params })
      const reply = (r: unknown) => {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...(isError(r) ? { error: r.error } : { result: r }) }))
      }
      const isError = (r: unknown): r is { error: unknown } => typeof r === "object" && r !== null && "error" in r && !("taskId" in r)
      if (msg.method === "tools/list") return reply({ tools: [{ name: "execute", inputSchema: dispatcherInputSchema() }] })
      if (msg.method === "server/discover") return reply({ error: { code: -32601, message: "Method not found" } })
      const view = { taskId: "t1", ttlMs: 1_000, pollIntervalMs: 1 }
      if (msg.method === "tools/call") {
        const { command, args } = msg.params.arguments as { command: string; args?: Record<string, unknown> }
        if (command === "help") return reply({ structuredContent: help(registry, args?.target as string | undefined) })
        return reply({ resultType: "task", status: "working", ...view })
      }
      const error = { code: -32603, message: "Task lost: the executing process stopped.", data: { code: "TASK_LOST" } }
      reply({ ...view, status: calls.filter((c) => c.method === "tasks/get").length < 2 ? "working" : "failed", error })
    })
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve))
    try {
      const url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}/mcp`
      const r = await mext(["run", "--url", url, "jobs", "deploy", "--env", "prod", "--json"])
      assert.equal(r.code, 1)
      const e = json(r.stderr) as { code: string; task: { taskId: string; status: string; error: { data: { code: string } } } }
      assert.equal(e.code, "REMOTE_ERROR")
      assert.deepEqual([e.task.taskId, e.task.status, e.task.error.data.code], ["t1", "failed", "TASK_LOST"])
      const gets = calls.filter((c) => c.method === "tasks/get")
      assert.equal(gets.length, 2)
      for (const c of gets) assert.deepEqual([c.name, c.params.taskId], ["t1", "t1"])
      // 종료 상태 = 취소 요청 없음
      assert.equal(calls.some((c) => c.method === "tasks/cancel"), false)
    } finally {
      await closeServer(stub)
    }
  })

  test("SIGINT = tasks/cancel → 서버 task cancelled · exit 130", async () => {
    for (const url of [tasks.url, command.url]) {
      const controller = new AbortController()
      const aborted = tasksState.aborted
      const before = rec.ids.length
      const r = await mext(["run", "--url", url, "jobs", "hang", "--json"], {
        env: admin,
        signal: controller.signal,
        onStderr: (s) => {
          if (s === "3\n") controller.abort() // statusMessage (progress 3) 표시 후
        },
      })
      assert.equal(r.code, 130, r.stderr)
      assert.equal(r.stderr, `3\n${JSON.stringify({ code: "INTERRUPTED", message: "Interrupted." }, null, 2)}\n`)
      assert.equal(rec.ids.length, before + 1)
      assert.equal(await rec.status(rec.ids.at(-1)!, "cancelled"), "cancelled")
      assert.equal(tasksState.aborted, aborted + 1)
    }
  })
})
