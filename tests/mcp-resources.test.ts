import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildProject,
  createResourceSet,
  defineResource,
  describeCommand,
  loadConfig,
  loadRegistry,
  loadResourceSet,
  manifestHash,
  MextBuildError,
  parseUriTemplate,
  registryManifestHash,
  startMcpHttpServer,
  withResources,
  type BuildResult,
  type CommandErrorInfo,
  type McpHttpServer,
  type Registry,
} from "@obov/mext"
import { createFetchHandler } from "@obov/mext/start"

// resources (§12.3): defineResource · 스캔 · list · templates/list · read · 매칭 순서 · 오류 코드 · 캐시 힌트 ·
// capability · mext build 후 start 결과 = dev (HTTP) · stdio

const VERSION = "2026-07-28"
const root = join(import.meta.dirname, "..")
const bin = join(root, "packages/mext/src/cli/bin.ts")
const FIXTURE = join(import.meta.dirname, "fixtures/resources")
const META = { "io.modelcontextprotocol/protocolVersion": VERSION, "io.modelcontextprotocol/clientCapabilities": {} }

interface RpcBody {
  result?: Record<string, any>
  error?: { code: number; message: string; data?: any }
}

type Fetch = (request: Request) => Promise<Response>

/** 2026-07-28 요청: _meta envelope + MCP-Protocol-Version · Mcp-Method · Mcp-Name (resources/read = uri) */
function mcpRequest(url: string, method: string, params: Record<string, unknown>, token?: string, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": VERSION,
      "Mcp-Method": method,
      ...(typeof params.uri === "string" ? { "Mcp-Name": params.uri } : {}),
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

/** dev · start 비교용 요청 (주체 · 매칭 · 오류 경로 전부) */
const SCENARIOS: [method: string, params: Record<string, unknown>, token?: string][] = [
  ["resources/list", {}],
  ["resources/list", {}, "reader"],
  ["resources/templates/list", {}],
  ["resources/templates/list", {}, "reader"],
  ["resources/read", { uri: "docs://readme" }],
  ["resources/read", { uri: "app://logo" }],
  ["resources/read", { uri: "app://config" }],
  ["resources/read", { uri: "users://me/profile" }, "reader"],
  ["resources/read", { uri: "users://usr_1/profile" }, "reader"],
  ["resources/read", { uri: "users://usr_1/profile" }],
  ["resources/read", { uri: "users://a%20b/settings" }],
  ["resources/read", { uri: "notes://ab" }],
  ["resources/read", { uri: "notes://xb" }],
  ["resources/read", { uri: "nope://x" }],
  ["resources/read", { uri: "users:///profile" }],
  ["resources/read", { uri: "app://declared" }],
  ["resources/read", { uri: "app://fail" }],
  ["server/discover", {}],
]

async function runScenarios(send: Fetch, url: string) {
  const out = []
  for (const [method, params, token] of SCENARIOS) out.push(await rpc(send, url, method, params, token))
  return out
}

async function devRegistry(): Promise<Registry> {
  return withResources(await loadRegistry(join(FIXTURE, "commands")), await loadResourceSet(join(FIXTURE, "resources")))
}

describe("defineResource · URI 템플릿 · 자원 집합", () => {
  test("RFC 6570 level 1: 변수 · 리터럴 길이 · 매칭 (percent-decode, 빈 값 · '/' 불일치)", () => {
    assert.equal(parseUriTemplate("docs://readme"), undefined)
    const t = parseUriTemplate("users://{id}/profile")!
    assert.deepEqual(t.variables, ["id"])
    assert.equal(t.literalLength, "users:///profile".length)
    assert.equal(t.key, "users://{}/profile")
    assert.deepEqual(t.match("users://a%20b/profile"), { id: "a b" })
    assert.equal(t.match("users:///profile"), undefined)
    assert.equal(t.match("users://a/b/profile"), undefined)
    assert.equal(t.match("users://%E0%A4%A/profile"), undefined)
    for (const bad of ["readme", "x://{+path}", "x://{a}{b}", "x://{a}/{a}", "x://{a", "x://a}", "x://{a-b}", "x:// y"]) {
      assert.throws(() => parseUriTemplate(bad), TypeError, bad)
    }
  })

  test("defineResource 검사: description · read · list/complete 는 템플릿 전용 · complete 키 = 변수", () => {
    const read = () => ""
    assert.throws(() => defineResource({ uri: "x://a", description: "", read }), /description/)
    assert.throws(() => defineResource({ uri: "x://a", description: "d" } as never), /read/)
    assert.throws(() => defineResource({ uri: "x://a", description: "d", list: () => [], read }), /list applies to URI templates/)
    assert.throws(
      () => defineResource({ uri: "x://{a}", description: "d", complete: { b: () => [] } as never, read }),
      /complete\.b: x:\/\/\{a\} has no \{b\}/,
    )
    assert.throws(() => defineResource({ uri: "x://{op", description: "d", read }), /defineResource: unmatched/)
    const r = defineResource({ uri: "x://{a}", description: "d", subscribe: true, complete: { a: () => ["1"] }, read })
    assert.equal(r.subscribe, true)
    assert.deepEqual(Object.keys(r.complete), ["a"])
  })

  test("중복: 같은 uri · 같은 템플릿 (변수 이름만 다름) = 빌드 오류 DUPLICATE_ID", () => {
    const def = (uri: string) => defineResource({ uri, description: "d", read: () => "" })
    assert.throws(
      () =>
        createResourceSet([
          { resource: def("x://a"), file: "a.ts" },
          { resource: def("x://a"), file: "b.ts" },
          { resource: def("x://{id}/p"), file: "c.ts" },
          { resource: def("x://{other}/p"), file: "d.ts" },
        ]),
      (error: unknown) => {
        assert.ok(error instanceof MextBuildError)
        assert.deepEqual(
          error.issues.map((i) => [i.code, i.file]),
          [
            ["DUPLICATE_ID", "b.ts"],
            ["DUPLICATE_ID", "d.ts"],
          ],
        )
        return true
      },
    )
  })

  test("스캔: private · *.spec.ts 제외, 폴더 없음 = undefined", async () => {
    const set = (await loadResourceSet(join(FIXTURE, "resources")))!
    assert.deepEqual([...set.fixed.keys()], ["app://config", "app://declared", "app://fail", "app://logo", "docs://readme", "users://me/profile"])
    // 매칭 순: 리터럴 문자 수 많은 순 (16 > 9), 같으면 파일 경로 순 (notes/ < users/)
    assert.deepEqual(
      set.templates.map((t) => [t.uri, t.file]),
      [
        ["users://{id}/profile", "users/profile.ts"],
        ["notes://a{rest}", "notes/first.ts"],
        ["notes://{rest}b", "notes/second.ts"],
        ["users://{id}/{section}", "users/section.ts"],
      ],
    )
    assert.equal(await loadResourceSet(join(FIXTURE, "missing")), undefined)
  })
})

describe("MCP resources (Streamable HTTP, 런타임 스캔)", () => {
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

  test("capability resources { subscribe: false, listChanged: false } · manifestHash 에 자원 uri", async () => {
    const { body } = await rpc(send, server.url, "server/discover")
    assert.deepEqual(body.result!.capabilities.resources, { subscribe: false, listChanged: false })
    // users://{id}/profile 의 complete = completions 선언 (§12 표)
    assert.deepEqual(body.result!.capabilities.completions, {})
    const commandsOnly = manifestHash([...registry.commands.values()].map(describeCommand))
    assert.notEqual(registryManifestHash(registry), commandsOnly)
    assert.equal(body.result!._meta["dev.mext/manifestHash"], registryManifestHash(registry))
  })

  test("resources/list: 고정 + 템플릿 list, uri 순, scopes 없는 자원 제외, 캐시 = tools/list 의 ttlMs + private", async () => {
    const anon = (await rpc(send, server.url, "resources/list")).body.result!
    assert.deepEqual(
      anon.resources.map((r: { uri: string }) => r.uri),
      ["app://config", "app://declared", "app://fail", "app://logo", "docs://readme", "users://me/profile"],
    )
    assert.deepEqual(anon.resources[4], {
      uri: "docs://readme",
      name: "docs://readme",
      title: "Readme",
      description: "Project readme",
      mimeType: "text/markdown",
    })
    assert.equal(anon.ttlMs, 300_000)
    assert.equal(anon.cacheScope, "private")
    const tools = (await rpc(send, server.url, "tools/list")).body.result!
    assert.equal(tools.ttlMs, 300_000)
    assert.equal(tools.cacheScope, "public")

    const reader = (await rpc(send, server.url, "resources/list", {}, "reader")).body.result!
    const listed = reader.resources.filter((r: { uri: string }) => r.uri.startsWith("users://usr_"))
    assert.deepEqual(listed, [
      { uri: "users://usr_1/profile", name: "usr_1", title: "First user", description: "User profile as JSON" },
      { uri: "users://usr_2/profile", name: "usr_2", title: "User profile", description: "User profile as JSON" },
    ])
  })

  test("resources/templates/list: uriTemplate 순, scopes 없는 템플릿 제외, 캐시 = tools/list 의 ttlMs + private", async () => {
    const anon = (await rpc(send, server.url, "resources/templates/list")).body.result!
    assert.deepEqual(
      anon.resourceTemplates.map((t: { uriTemplate: string }) => t.uriTemplate),
      ["notes://a{rest}", "notes://{rest}b", "users://{id}/{section}"],
    )
    assert.equal(anon.ttlMs, 300_000)
    assert.equal(anon.cacheScope, "private")
    const reader = (await rpc(send, server.url, "resources/templates/list", {}, "reader")).body.result!
    assert.deepEqual(reader.resourceTemplates[2], {
      uriTemplate: "users://{id}/profile",
      name: "users://{id}/profile",
      title: "User profile",
      description: "User profile as JSON",
    })
  })

  test("resources/read: text · blob (base64) · JSON (ctx.app · principal), contents uri = 요청 URI, 캐시 0 · private", async () => {
    const readme = (await rpc(send, server.url, "resources/read", { uri: "docs://readme" })).body.result!
    assert.deepEqual(readme.contents, [{ uri: "docs://readme", mimeType: "text/markdown", text: "# Readme\n" }])
    assert.equal(readme.ttlMs, 0)
    assert.equal(readme.cacheScope, "private")
    const logo = (await rpc(send, server.url, "resources/read", { uri: "app://logo" })).body.result!
    assert.deepEqual(logo.contents, [{ uri: "app://logo", mimeType: "image/png", blob: Buffer.from([137, 80, 78, 71]).toString("base64") }])
    const config = (await rpc(send, server.url, "resources/read", { uri: "app://config" })).body.result!
    assert.equal(config.contents[0].mimeType, "application/json")
    assert.deepEqual(JSON.parse(config.contents[0].text), { greeting: "hello", principal: "anonymous" })
  })

  test("매칭 순서: 고정 URI > 리터럴 많은 템플릿 > 파일 경로 순, 변수 percent-decode", async () => {
    const read = async (uri: string, token?: string) => {
      const { body } = await rpc(send, server.url, "resources/read", { uri }, token)
      assert.equal(body.error, undefined, JSON.stringify(body))
      return body.result!.contents[0] as { uri: string; text: string }
    }
    assert.deepEqual(JSON.parse((await read("users://me/profile", "reader")).text), { me: "reader" })
    assert.deepEqual(JSON.parse((await read("users://usr_1/profile", "reader")).text), { id: "usr_1", kind: "profile" })
    assert.deepEqual(JSON.parse((await read("users://usr_1/settings")).text), { id: "usr_1", section: "settings", kind: "section" })
    const decoded = await read("users://a%20b/settings")
    assert.equal(decoded.uri, "users://a%20b/settings")
    assert.deepEqual(JSON.parse(decoded.text), { id: "a b", section: "settings", kind: "section" })
    assert.equal((await read("notes://ab")).text, "first:b")
    assert.equal((await read("notes://xb")).text, "second:x")
  })

  test("없는 URI = -32602 (data.uri), scopes 부족 = -32001 + PERMISSION_DENIED 본문", async () => {
    for (const uri of ["nope://x", "users:///profile", "docs://readme/"]) {
      const { body } = await rpc(send, server.url, "resources/read", { uri })
      assert.equal(body.error?.code, -32_602, uri)
      assert.deepEqual(body.error?.data, { uri })
    }
    const { body } = await rpc(send, server.url, "resources/read", { uri: "users://usr_1/profile" })
    assert.equal(body.error?.code, -32_001)
    assert.deepEqual(body.error?.data, {
      code: "PERMISSION_DENIED",
      message: "users://usr_1/profile requires scopes: users:read.",
      resource: "users://usr_1/profile",
      reason: "scope",
      required_scopes: ["users:read"],
      held_scopes: [],
    })
  })

  test("핸들러 오류: CommandError = -32000 + 본문 (보고 없음), 그 외 = -32603 + onCommandError", async () => {
    reported.length = 0
    const declared = (await rpc(send, server.url, "resources/read", { uri: "app://declared" })).body
    assert.equal(declared.error?.code, -32_000)
    assert.deepEqual(declared.error?.data, { retry: true, code: "NOT_READY", message: "not ready yet" })
    assert.equal(reported.length, 0)
    const failed = (await rpc(send, server.url, "resources/read", { uri: "app://fail" })).body
    assert.equal(failed.error?.code, -32_603)
    assert.equal(failed.error?.message, "boom")
    assert.equal(reported.length, 1)
    assert.deepEqual(reported[0]!.info, {
      command: "app://fail",
      resource: "app://fail",
      transport: "http",
      principal: { id: "anonymous", kind: "anonymous" },
    })
  })

  test("Mcp-Name 헤더 = uri (불일치 = 400 HeaderMismatch)", async () => {
    const res = await fetch(mcpRequest(server.url, "resources/read", { uri: "docs://readme" }, undefined, { "Mcp-Name": "docs://other" }))
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as RpcBody).error?.code, -32_020)
  })

  test("자원 없음 = capability 미선언 · resources/list -32601", async () => {
    const bare = await startMcpHttpServer({ registry: await loadRegistry(join(FIXTURE, "commands")), server: { port: 0 } })
    try {
      const discover = (await rpc(send, bare.url, "server/discover")).body.result!
      assert.equal(discover.capabilities.resources, undefined)
      assert.equal((await rpc(send, bare.url, "resources/list")).body.error?.code, -32_601)
    } finally {
      await bare.close()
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
    this.proc = spawn(process.execPath, [bin, ...args], { cwd })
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
  let tmp: string
  let build: BuildResult
  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "mext-resources-"))
    symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
    build = await buildProject({ cwd: FIXTURE, outDir: join(tmp, "app", ".mext") })
  })
  after(() => rmSync(tmp, { recursive: true, force: true }))

  test("manifest resources (uri 순 + module) · resources/**/*.js · manifestHash = dev", async () => {
    const resources = build.manifest.resources!
    assert.deepEqual(
      resources.map((r) => [r.uri, r.module]),
      [
        ["app://config", "resources/config.js"],
        ["app://declared", "resources/declared.js"],
        ["app://fail", "resources/fail.js"],
        ["app://logo", "resources/logo.js"],
        ["docs://readme", "resources/readme.js"],
        ["notes://a{rest}", "resources/notes/first.js"],
        ["notes://{rest}b", "resources/notes/second.js"],
        ["users://me/profile", "resources/users/me.js"],
        ["users://{id}/profile", "resources/users/profile.js"],
        ["users://{id}/{section}", "resources/users/section.js"],
      ],
    )
    assert.deepEqual(resources.find((r) => r.uri === "users://{id}/profile"), {
      uri: "users://{id}/profile",
      title: "User profile",
      description: "User profile as JSON",
      scopes: ["users:read"],
      subscribe: true,
      list: true,
      complete: ["id"],
      file: "users/profile.ts",
      module: "resources/users/profile.js",
    })
    assert.ok(build.files.includes("resources/users/profile.js"), build.files.join(", "))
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
      // 비교 대상이 실제 자원 응답인지 (모두 오류가 아님)
      assert.equal(viaDev[8]!.body.result!.contents[0].uri, "users://usr_1/profile")
    } finally {
      await dev.stop()
    }
  })

  test("mext dev --stdio: resources/read · templates/list (로컬 주체 = scopes *)", async () => {
    const child = new Child(FIXTURE, ["dev", "--stdio"])
    try {
      const send = (id: number, method: string, params: Record<string, unknown>) =>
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
      send(1, "resources/read", { uri: "users://usr_1/profile" })
      const read = await response(1)
      assert.deepEqual(read.result!.contents, [
        { uri: "users://usr_1/profile", mimeType: "application/json", text: JSON.stringify({ id: "usr_1", kind: "profile" }, null, 2) },
      ])
      send(2, "resources/templates/list", {})
      const templates = await response(2)
      assert.equal(templates.result!.resourceTemplates.length, 4)
      child.proc.stdin.end()
      assert.equal(await child.exited, 0)
    } finally {
      await child.stop()
    }
  })
})
