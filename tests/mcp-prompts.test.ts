import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { z } from "zod"
import {
  buildProject,
  definePrompt,
  describeCommand,
  loadConfig,
  loadPromptSet,
  loadRegistry,
  loadResourceSet,
  manifestHash,
  MextBuildError,
  registryManifestHash,
  startMcpHttpServer,
  withPrompts,
  withResources,
  type BuildResult,
  type CommandErrorInfo,
  type McpHttpServer,
  type Registry,
} from "@obov/mext"
import { createFetchHandler } from "@obov/mext/start"

// prompts · completion (§12.3): definePrompt · 스캔 · 문자열 아닌 args = 빌드 오류 · prompts/list · get (render string · 배열) ·
// completion/complete (ref/prompt · ref/resource, 100개 절단 · hasMore) · 오류 코드 · capability · mext build 후 start = dev · stdio ·
// mext dev 감시 (prompts/ · resources/)

const VERSION = "2026-07-28"
const root = join(import.meta.dirname, "..")
const bin = join(root, "packages/mext/src/cli/bin.ts")
const FIXTURE = join(import.meta.dirname, "fixtures/prompts")
const META = { "io.modelcontextprotocol/protocolVersion": VERSION, "io.modelcontextprotocol/clientCapabilities": {} }

interface RpcBody {
  result?: Record<string, any>
  error?: { code: number; message: string; data?: any }
}

type Fetch = (request: Request) => Promise<Response>

/** 2026-07-28 요청: _meta envelope + MCP-Protocol-Version · Mcp-Method · Mcp-Name (prompts/get = name, resources/read = uri) */
function mcpRequest(url: string, method: string, params: Record<string, unknown>, token?: string, headers: Record<string, string> = {}): Request {
  const name = method === "prompts/get" ? params.name : method === "resources/read" ? params.uri : undefined
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": VERSION,
      "Mcp-Method": method,
      ...(typeof name === "string" ? { "Mcp-Name": name } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
  })
}

async function rpc(send: Fetch, url: string, method: string, params: Record<string, unknown> = {}, token?: string) {
  const res = await send(mcpRequest(url, method, params, token))
  return { status: res.status, body: (await res.json()) as RpcBody }
}

const complete = (ref: Record<string, unknown>, name: string, value: string, context?: Record<string, string>) => ({
  ref,
  argument: { name, value },
  ...(context ? { context: { arguments: context } } : {}),
})

/** dev · start 비교용 요청 (주체 · 오류 경로 전부) */
const SCENARIOS: [method: string, params: Record<string, unknown>, token?: string][] = [
  ["prompts/list", {}],
  ["prompts/get", { name: "github.review", arguments: { pr: "101", focus: "tests" } }, "reader"],
  ["prompts/get", { name: "github.review", arguments: { pr: "101" } }],
  ["prompts/get", { name: "github.review", arguments: {} }, "reader"],
  ["prompts/get", { name: "greet" }],
  ["prompts/get", { name: "team", arguments: { org: "acme", member: "ann" } }],
  ["prompts/get", { name: "nope" }],
  ["prompts/get", { name: "declared" }],
  ["prompts/get", { name: "fail" }],
  ["completion/complete", complete({ type: "ref/prompt", name: "github.review" }, "pr", "2"), "reader"],
  ["completion/complete", complete({ type: "ref/prompt", name: "team" }, "member", "a", { org: "acme" })],
  ["completion/complete", complete({ type: "ref/prompt", name: "team" }, "org", "a")],
  ["completion/complete", complete({ type: "ref/resource", uri: "users://{id}/profile" }, "id", "u", { x: "1" }), "reader"],
  ["completion/complete", complete({ type: "ref/resource", uri: "docs://readme" }, "id", "u")],
  ["server/discover", {}],
]

async function runScenarios(send: Fetch, url: string) {
  const out = []
  for (const [method, params, token] of SCENARIOS) out.push(await rpc(send, url, method, params, token))
  return out
}

async function devRegistry(): Promise<Registry> {
  return withPrompts(
    withResources(await loadRegistry(join(FIXTURE, "commands")), await loadResourceSet(join(FIXTURE, "resources"))),
    await loadPromptSet(join(FIXTURE, "prompts")),
  )
}

let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-prompts-"))
  // 산출물 · 소스의 패키지 import (@obov/mext · zod) 가 저장소 node_modules 로 해석되게
  symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
})
after(() => rmSync(tmp, { recursive: true, force: true }))

function writeProject(name: string, files: Record<string, string>): string {
  const dir = join(tmp, name)
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  return dir
}

const PACKAGE_JSON = `${JSON.stringify({ name: "prompts-project", private: true, type: "module", dependencies: { "@obov/mext": "*", zod: "*" } })}\n`
const PING = `import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({ description: "Ping", input: z.object({}), readOnly: true, execute: () => "pong" })
`
const prompt = (args: string) => `import { z } from "zod"
import { definePrompt } from "@obov/mext"

export default definePrompt({ description: "d", args: z.object(${args}), render: () => "x" })
`

describe("definePrompt · 스캔 · 빌드 오류", () => {
  test("definePrompt 검사: description · render · args = z.object · complete 키 = args 필드", () => {
    const render = () => ""
    assert.throws(() => definePrompt({ description: "", render }), /description/)
    assert.throws(() => definePrompt({ description: "d" } as never), /render/)
    assert.throws(() => definePrompt({ description: "d", args: z.string() as never, render }), /args must be a top-level z\.object/)
    assert.throws(
      () => definePrompt({ description: "d", args: z.object({ a: z.string() }), complete: { b: () => [] } as never, render }),
      /complete\.b: args has no "b" field/,
    )
    const p = definePrompt({ description: "d", args: z.object({ a: z.string() }), complete: { a: () => ["1"] }, scopes: ["x"], render })
    assert.deepEqual(Object.keys(p.complete), ["a"])
    assert.deepEqual(p.scopes, ["x"])
  })

  test("스캔: 이름 = 점 구분 경로 (index.ts = 폴더), private · *.spec.ts 제외, arguments = args 필드, 폴더 없음 = undefined", async () => {
    const set = (await loadPromptSet(join(FIXTURE, "prompts")))!
    assert.deepEqual([...set.keys()], ["declared", "fail", "github.review", "greet", "team"])
    const review = set.get("github.review")!
    assert.deepEqual(review.arguments, [
      { name: "pr", description: "PR number", required: true },
      { name: "focus", required: false },
    ])
    assert.deepEqual(review.complete, ["pr"])
    assert.equal(review.file, "github/review.ts")
    assert.equal(set.get("team")!.file, "team/index.ts")
    assert.equal(set.get("greet")!.argsSchema, undefined)
    assert.equal(await loadPromptSet(join(FIXTURE, "missing")), undefined)
  })

  test("빌드 오류 (한 번에): 문자열 아닌 args = INVALID_PROMPT · 루트 index.ts · 같은 이름 DUPLICATE_ID · defineprompt 아님", async () => {
    const dir = writeProject("invalid", {
      "package.json": PACKAGE_JSON,
      "commands/ping.ts": PING,
      "prompts/count.ts": prompt("{ n: z.number(), ok: z.string(), flag: z.boolean().optional() }"),
      "prompts/nullable.ts": prompt("{ s: z.string().nullable() }"),
      "prompts/fine.ts": prompt("{ s: z.string().optional(), e: z.enum(['a', 'b']) }"),
      "prompts/index.ts": prompt("{}"),
      "prompts/dup.ts": prompt("{}"),
      "prompts/dup/index.ts": prompt("{}"),
      "prompts/other.ts": "export default { render() {} }\n",
    })
    const expected = [
      ["INVALID_PROMPT", "prompts/index.ts"],
      ["INVALID_PROMPT", "prompts/other.ts"],
      ["INVALID_PROMPT", "prompts/count.ts"],
      ["DUPLICATE_ID", "prompts/dup.ts"],
      ["INVALID_PROMPT", "prompts/nullable.ts"],
    ]
    const check = (error: unknown) => {
      assert.ok(error instanceof MextBuildError, String(error))
      assert.deepEqual(
        error.issues.map((i) => [i.code, i.file]),
        expected,
      )
      assert.match(error.issues[2]!.message, /not strings: n, flag/)
      return true
    }
    await assert.rejects(buildProject({ cwd: dir, outDir: join(dir, ".mext") }), check)
    await assert.rejects(loadPromptSet(join(dir, "prompts")), check)
  })
})

describe("MCP prompts · completion (Streamable HTTP, 런타임 스캔)", () => {
  let server: McpHttpServer
  let registry: Registry
  const reported: { error: unknown; info: CommandErrorInfo }[] = []
  const send: Fetch = (request) => fetch(request)
  before(async () => {
    const config = await loadConfig(FIXTURE)
    registry = await devRegistry()
    server = await startMcpHttpServer({
      registry,
      auth: config.auth!,
      app: config.app!,
      instrumentation: { onCommandError: (error, info) => void reported.push({ error, info }) },
      server: { port: 0 },
    })
  })
  after(() => server.close())

  test("capability prompts { listChanged: false } · completions · manifestHash 에 프롬프트 이름 · 스키마", async () => {
    const { body } = await rpc(send, server.url, "server/discover")
    assert.deepEqual(body.result!.capabilities.prompts, { listChanged: false })
    assert.deepEqual(body.result!.capabilities.completions, {})
    const withoutPrompts = registryManifestHash({ ...registry, prompts: undefined } as Registry)
    assert.notEqual(registryManifestHash(registry), withoutPrompts)
    assert.equal(body.result!._meta["dev.mext/manifestHash"], registryManifestHash(registry))
    // 스키마가 바뀌면 값이 바뀐다
    const commands = [...registry.commands.values()].map(describeCommand)
    const a = manifestHash(commands, { prompts: [{ name: "p", argsSchema: { type: "object", properties: { a: { type: "string" } } } }] })
    const b = manifestHash(commands, { prompts: [{ name: "p", argsSchema: { type: "object", properties: { b: { type: "string" } } } }] })
    assert.notEqual(a, b)
  })

  test("prompts/list: 이름 순 · 주체 무관 (scopes 는 get 에서), arguments, 캐시 = tools/list (public)", async () => {
    const list = (await rpc(send, server.url, "prompts/list")).body.result!
    assert.deepEqual(
      list.prompts.map((p: { name: string }) => p.name),
      ["declared", "fail", "github.review", "greet", "team"],
    )
    assert.deepEqual(list.prompts[2], {
      name: "github.review",
      title: "Review PR",
      description: "Review a pull request",
      arguments: [
        { name: "pr", description: "PR number", required: true },
        { name: "focus", required: false },
      ],
    })
    assert.deepEqual(list.prompts[3], { name: "greet", description: "Greeting conversation" })
    assert.equal(list.ttlMs, 300_000)
    assert.equal(list.cacheScope, "public")
  })

  test("prompts/get: render string = user 메시지 1개 (ctx.app), 배열 = 그대로 (ctx.principal), enum 인자", async () => {
    const review = (await rpc(send, server.url, "prompts/get", { name: "github.review", arguments: { pr: "101", focus: "tests" } }, "reader"))
      .body.result!
    assert.equal(review.description, "Review a pull request")
    assert.deepEqual(review.messages, [{ role: "user", content: { type: "text", text: "Review acme PR #101 focusing on tests" } }])
    const greet = (await rpc(send, server.url, "prompts/get", { name: "greet" })).body.result!
    assert.deepEqual(greet.messages, [
      { role: "user", content: { type: "text", text: "hello from anonymous" } },
      { role: "assistant", content: { type: "text", text: "hi" } },
    ])
    const team = (await rpc(send, server.url, "prompts/get", { name: "team", arguments: { org: "acme", member: "bob" } })).body.result!
    assert.equal(team.messages[0].content.text, "acme/bob")
  })

  test("prompts/get 오류: 인자 = -32602 INVALID_ARGUMENT, 없는 이름 = -32602, scopes 부족 = -32001 PERMISSION_DENIED", async () => {
    const invalid = (await rpc(send, server.url, "prompts/get", { name: "github.review", arguments: {} }, "reader")).body
    assert.equal(invalid.error?.code, -32_602)
    assert.equal(invalid.error?.data.code, "INVALID_ARGUMENT")
    assert.equal(invalid.error?.data.prompt, "github.review")
    assert.deepEqual(invalid.error?.data.missing_fields, ["pr"])
    assert.equal(invalid.error?.data.expected_schema.properties.pr.type, "string")
    const badEnum = (await rpc(send, server.url, "prompts/get", { name: "team", arguments: { org: "a", member: "zed" } })).body
    assert.equal(badEnum.error?.code, -32_602)
    assert.equal(badEnum.error?.data.issues[0].path, "member")

    const missing = (await rpc(send, server.url, "prompts/get", { name: "nope" })).body
    assert.equal(missing.error?.code, -32_602)
    assert.deepEqual(missing.error?.data, { name: "nope" })

    const denied = (await rpc(send, server.url, "prompts/get", { name: "github.review", arguments: { pr: "1" } })).body
    assert.equal(denied.error?.code, -32_001)
    assert.deepEqual(denied.error?.data, {
      code: "PERMISSION_DENIED",
      message: "github.review requires scopes: repo:read.",
      prompt: "github.review",
      reason: "scope",
      required_scopes: ["repo:read"],
      held_scopes: [],
    })
  })

  test("핸들러 오류: CommandError = -32000 + 본문 (보고 없음), 그 외 = -32603 + onCommandError (prompt)", async () => {
    reported.length = 0
    const declared = (await rpc(send, server.url, "prompts/get", { name: "declared" })).body
    assert.equal(declared.error?.code, -32_000)
    assert.deepEqual(declared.error?.data, { retry: true, code: "NOT_READY", message: "not ready yet" })
    assert.equal(reported.length, 0)
    const failed = (await rpc(send, server.url, "prompts/get", { name: "fail" })).body
    assert.equal(failed.error?.code, -32_603)
    assert.equal(failed.error?.message, "boom")
    // complete 가 문자열 배열이 아님 = 핸들러 오류
    const badComplete = (await rpc(send, server.url, "completion/complete", complete({ type: "ref/prompt", name: "fail" }, "q", ""))).body
    assert.equal(badComplete.error?.code, -32_603)
    assert.match(badComplete.error!.message, /complete must return an array of strings/)
    assert.equal(reported.length, 2)
    assert.deepEqual(reported[0]!.info, {
      command: "fail",
      prompt: "fail",
      transport: "http",
      principal: { id: "anonymous", kind: "anonymous" },
    })
  })

  test("completion ref/prompt: 앞 100개 + total · hasMore, 접두 필터, 없는 인자 · complete 없는 인자 = 빈 결과, context.arguments", async () => {
    const all = (await rpc(send, server.url, "completion/complete", complete({ type: "ref/prompt", name: "github.review" }, "pr", ""), "reader"))
      .body.result!
    assert.equal(all.completion.values.length, 100)
    assert.equal(all.completion.values[0], "100")
    assert.equal(all.completion.values[99], "199")
    assert.equal(all.completion.total, 150)
    assert.equal(all.completion.hasMore, true)
    const narrow = (await rpc(send, server.url, "completion/complete", complete({ type: "ref/prompt", name: "github.review" }, "pr", "12"), "reader"))
      .body.result!
    assert.deepEqual(narrow.completion, { values: ["120", "121", "122", "123", "124", "125", "126", "127", "128", "129"], total: 10, hasMore: false })
    for (const name of ["focus", "nope"]) {
      const empty = (await rpc(send, server.url, "completion/complete", complete({ type: "ref/prompt", name: "github.review" }, name, ""), "reader"))
        .body.result!
      assert.deepEqual(empty.completion, { values: [], total: 0, hasMore: false }, name)
    }
    const team = (await rpc(send, server.url, "completion/complete", complete({ type: "ref/prompt", name: "team" }, "member", "a", { org: "acme" })))
      .body.result!
    assert.deepEqual(team.completion.values, ["acme/a", "anonymous"])

    const unknown = (await rpc(send, server.url, "completion/complete", complete({ type: "ref/prompt", name: "nope" }, "x", ""))).body
    assert.equal(unknown.error?.code, -32_602)
    const denied = (await rpc(send, server.url, "completion/complete", complete({ type: "ref/prompt", name: "github.review" }, "pr", ""))).body
    assert.equal(denied.error?.code, -32_001)
    assert.equal(denied.error?.data.code, "PERMISSION_DENIED")
  })

  test("completion ref/resource: 템플릿 변수 (context.arguments), 고정 URI = 빈 결과, 없는 템플릿 = -32602, scopes 부족 = -32001", async () => {
    const ref = { type: "ref/resource", uri: "users://{id}/profile" }
    const values = (await rpc(send, server.url, "completion/complete", complete(ref, "id", "u", { x: "1" }), "reader")).body.result!
    assert.deepEqual(values.completion, { values: ["u1", "u2", "ctx:x"], total: 3, hasMore: false })
    const fixed = (await rpc(send, server.url, "completion/complete", complete({ type: "ref/resource", uri: "docs://readme" }, "id", ""))).body
    assert.deepEqual(fixed.result!.completion, { values: [], total: 0, hasMore: false })
    const unknown = (await rpc(send, server.url, "completion/complete", complete({ type: "ref/resource", uri: "x://{a}" }, "a", ""))).body
    assert.equal(unknown.error?.code, -32_602)
    const denied = (await rpc(send, server.url, "completion/complete", complete(ref, "id", ""))).body
    assert.equal(denied.error?.code, -32_001)
    assert.equal(denied.error?.data.resource, "users://{id}/profile")
  })

  test("Mcp-Name 헤더 = 프롬프트 이름 (불일치 = 400 HeaderMismatch)", async () => {
    const res = await fetch(mcpRequest(server.url, "prompts/get", { name: "greet" }, undefined, { "Mcp-Name": "other" }))
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as RpcBody).error?.code, -32_020)
  })

  test("프롬프트 · complete 없음 = prompts · completions capability 미선언, prompts/list -32601", async () => {
    const bare = await startMcpHttpServer({
      registry: withResources(await loadRegistry(join(FIXTURE, "commands")), await loadResourceSet(join(root, "tests/fixtures/resources/resources"))),
      server: { port: 0 },
    })
    const noComplete = await startMcpHttpServer({
      registry: withPrompts(await loadRegistry(join(FIXTURE, "commands")), new Map([["greet", (await loadPromptSet(join(FIXTURE, "prompts")))!.get("greet")!]])),
      server: { port: 0 },
    })
    try {
      const discover = (await rpc(send, bare.url, "server/discover")).body.result!
      assert.equal(discover.capabilities.prompts, undefined)
      // resources fixture 의 템플릿 complete = completions 선언
      assert.deepEqual(discover.capabilities.completions, {})
      assert.equal((await rpc(send, bare.url, "prompts/list")).body.error?.code, -32_601)
      const only = (await rpc(send, noComplete.url, "server/discover")).body.result!
      assert.deepEqual(only.capabilities.prompts, { listChanged: false })
      assert.equal(only.capabilities.completions, undefined)
      assert.equal((await rpc(send, noComplete.url, "completion/complete", complete({ type: "ref/prompt", name: "greet" }, "a", ""))).body.error?.code, -32_601)
    } finally {
      await bare.close()
      await noComplete.close()
    }
  })
})

/* ---------------------------------------------------------------- mext dev · build · start */

class Child {
  readonly proc: ChildProcessWithoutNullStreams
  stdout = ""
  stderr = ""
  readonly exited: Promise<number | null>

  constructor(cwd: string, args: string[]) {
    this.proc = spawn(process.execPath, [...process.execArgv.filter((a) => !a.startsWith("--test")), bin, ...args], { cwd })
    this.proc.stdout.setEncoding("utf8")
    this.proc.stderr.setEncoding("utf8")
    this.proc.stdout.on("data", (chunk: string) => void (this.stdout += chunk))
    this.proc.stderr.on("data", (chunk: string) => void (this.stderr += chunk))
    this.exited = new Promise((resolve) => this.proc.on("exit", (code) => resolve(code)))
  }

  async until<T>(check: () => T | undefined, what: string, ms = 15_000): Promise<T> {
    const deadline = Date.now() + ms
    for (;;) {
      const value = check()
      if (value !== undefined) return value
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}\nstdout:\n${this.stdout}\nstderr:\n${this.stderr}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  async stop(): Promise<void> {
    if (this.proc.exitCode === null && this.proc.signalCode === null) this.proc.kill("SIGINT")
    await this.exited
  }
}

describe("mext build → start = mext dev", () => {
  let build: BuildResult
  before(async () => {
    build = await buildProject({ cwd: FIXTURE, outDir: join(tmp, "app", ".mext") })
  })

  test("manifest prompts (이름 순 + module) · prompts/**/*.js · manifestHash = dev", async () => {
    const prompts = build.manifest.prompts!
    assert.deepEqual(
      prompts.map((p) => [p.name, p.module]),
      [
        ["declared", "prompts/declared.js"],
        ["fail", "prompts/fail.js"],
        ["github.review", "prompts/github/review.js"],
        ["greet", "prompts/greet.js"],
        ["team", "prompts/team/index.js"],
      ],
    )
    const review = prompts.find((p) => p.name === "github.review")!
    assert.deepEqual({ ...review, argsSchema: undefined }, {
      name: "github.review",
      title: "Review PR",
      description: "Review a pull request",
      scopes: ["repo:read"],
      argsSchema: undefined,
      complete: ["pr"],
      file: "github/review.ts",
      module: "prompts/github/review.js",
    })
    assert.deepEqual(Object.keys(review.argsSchema!.properties as object), ["pr", "focus"])
    assert.ok(build.files.includes("prompts/team/index.js"), build.files.join(", "))
    assert.equal(build.manifest.manifestHash, registryManifestHash(await devRegistry()))
  })

  test("mext dev (HTTP) 결과 = handler.js (start) 결과", async () => {
    const dev = new Child(FIXTURE, ["dev", "--port", "0"])
    try {
      const url = await dev.until(() => /listening on (http:\/\/\S+)/.exec(dev.stderr)?.[1], "dev URL")
      const viaDev = await runScenarios((request) => fetch(request), url)
      const handler = createFetchHandler(build.outDir)
      const viaStart = await runScenarios((request) => handler.fetch(request), "http://127.0.0.1/mcp")
      assert.deepEqual(viaStart, viaDev)
      // 비교 대상이 실제 응답인지 (모두 오류가 아님)
      assert.equal(viaDev[1]!.body.result!.messages[0].content.text, "Review acme PR #101 focusing on tests")
      assert.equal(viaDev[9]!.body.result!.completion.total, 50)
    } finally {
      await dev.stop()
    }
  })

  test("mext dev --stdio: prompts/get · completion (로컬 주체 = scopes *)", async () => {
    const child = new Child(FIXTURE, ["dev", "--stdio"])
    try {
      const sendLine = (id: number, method: string, params: Record<string, unknown>) =>
        child.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: META } })}\n`)
      const response = (id: number) =>
        child.until(
          () =>
            child.stdout
              .split("\n")
              .filter((l) => l.trim() !== "")
              .map((l) => JSON.parse(l) as { id?: number } & RpcBody)
              .find((m) => m.id === id),
          `response ${id}`,
        )
      sendLine(1, "prompts/get", { name: "github.review", arguments: { pr: "7" } })
      assert.deepEqual((await response(1)).result!.messages, [{ role: "user", content: { type: "text", text: "Review acme PR #7" } }])
      sendLine(2, "completion/complete", complete({ type: "ref/prompt", name: "github.review" }, "pr", "24"))
      assert.deepEqual((await response(2)).result!.completion.values, ["240", "241", "242", "243", "244", "245", "246", "247", "248", "249"])
      child.proc.stdin.end()
      assert.equal(await child.exited, 0)
    } finally {
      await child.stop()
    }
  })
})

/** check 를 만족할 때까지 fn 반복 (15초) */
async function poll<T>(fn: () => Promise<T>, check: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 15_000
  for (;;) {
    const value = await fn()
    if (check(value) || Date.now() > deadline) return value
    await new Promise((r) => setTimeout(r, 50))
  }
}

describe("mext dev: prompts/ · resources/ 감시", () => {
  test("prompts/ 파일 추가 · resources/ 폴더 생성 → 재시작 후 반영", async () => {
    const dir = writeProject("dev", {
      "package.json": PACKAGE_JSON,
      "commands/ping.ts": PING,
      "prompts/first.ts": prompt("{}"),
    })
    const dev = new Child(dir, ["dev", "--port", "0"])
    try {
      const url = await dev.until(() => /listening on (http:\/\/\S+)/.exec(dev.stderr)?.[1], "dev URL")
      const names = async () => (await rpc(fetch, url, "prompts/list")).body.result!.prompts.map((p: { name: string }) => p.name)
      assert.deepEqual(await names(), ["first"])

      writeFileSync(join(dir, "prompts/later.ts"), prompt("{ a: z.string() }"))
      assert.deepEqual(await poll(names, (n) => n.length === 2), ["first", "later"])

      mkdirSync(join(dir, "resources"))
      writeFileSync(join(dir, "resources/readme.ts"), `import { defineResource } from "@obov/mext"\nexport default defineResource({ uri: "docs://readme", description: "d", read: () => "hi" })\n`)
      const read = async () => (await rpc(fetch, url, "resources/read", { uri: "docs://readme" })).body
      // resources/ 폴더 생성 = 루트 감시가 감지 → 재시작, 이후 resources/ 하위 변경 = 하위 감시
      assert.deepEqual((await poll(read, (b) => b.result !== undefined)).result!.contents, [{ uri: "docs://readme", text: "hi" }])
      writeFileSync(join(dir, "resources/readme.ts"), `import { defineResource } from "@obov/mext"\nexport default defineResource({ uri: "docs://readme", description: "d", read: () => "changed" })\n`)
      assert.equal((await poll(read, (b) => b.result?.contents[0].text === "changed")).result!.contents[0].text, "changed")
    } finally {
      await dev.stop()
    }
  })
})
