import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import {
  buildProject,
  collectVersionFiles,
  createMcpFetchHandler,
  createRegistry,
  defineCommand,
  defineVersion,
  loadConfig,
  loadRegistry,
  loadVersionFiles,
  resolveApi,
  type AuditEvent,
  type McpFetchHandler,
} from "@obov/mext"
import type { FetchHandler } from "@obov/mext/start"

// 버전 (specs/http.md §6 · §7): 상태 헤더 · 410 · since · until · 변환 파일 체인 · 변환 버그 500 · 검증 순서 · 빌드 검사 · mext build = 소스

const root = join(import.meta.dirname, "..")
let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-versions-"))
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

const HEAD = `import { z } from "zod"\nimport { CommandError, defineCommand, defineVersion } from "@obov/mext"\n`

const FILES: Record<string, string> = {
  "package.json": `${JSON.stringify({ name: "versions-fixture", private: true, type: "module", dependencies: { "@obov/mext": "*", zod: "*" } })}\n`,
  "mext.config.ts": `export default {
  auth: ({ authorization }) => authorization === "Bearer writer"
    ? { id: "w", kind: "token", scopes: ["posts:write"] }
    : authorization === "Bearer reader" ? { id: "r", kind: "token", scopes: [] } : { id: "anonymous", kind: "anonymous", scopes: [] },
  api: {
    versions: {
      v1: { status: "deprecated", deprecatedAt: "2026-01-01", sunset: "2027-06-30" },
      v2: { status: "deprecated", deprecatedAt: "2026-06-01" },
      v3: { status: "current" },
    },
  },
}
`,
  "commands/users/get.ts": `${HEAD}export default defineCommand({
  description: "Get a user",
  input: z.object({ userId: z.string() }),
  output: z.object({ userId: z.string(), displayName: z.string(), email: z.string() }),
  readOnly: true,
  http: { method: "GET", path: "/users/{userId}", errors: { USER_NOT_FOUND: 404 } },
  execute: ({ userId }) => {
    if (userId === "missing") throw new CommandError("USER_NOT_FOUND", "No such user", { userId })
    return { userId, displayName: "User " + userId, email: userId + "@example.com" }
  },
})
`,
  "versions/v2/users/get.ts": `${HEAD}export default defineVersion({
  input: z.object({ id: z.string() }),
  up: ({ id }) => ({ userId: id }),
  output: z.object({ id: z.string(), name: z.string(), email: z.string() }),
  down: (o) => ({ id: o.userId, name: o.displayName, email: o.email }),
  http: { path: "/users/{id}", errors: { USER_NOT_FOUND: 410 } },
  downError: (e) => { const { userId, ...rest } = e; return { ...rest, id: userId } },
})
`,
  "versions/v1/users/get.ts": `${HEAD};(globalThis.__versionLoads ??= []).push(import.meta.url)
export default defineVersion({
  input: z.object({ uid: z.string() }),
  up: ({ uid }) => ({ id: uid }),
  output: z.object({ id: z.string(), name: z.string() }),
  down: (o) => ({ id: o.id, name: o.name }),
  http: { path: "/people/{uid}" },
})
`,
  "commands/ping.ts": `${HEAD}export default defineCommand({ description: "Ping", input: z.object({}), readOnly: true, execute: () => ({ pong: true }) })\n`,
  "commands/posts/create.ts": `${HEAD}export default defineCommand({
  description: "Create a post",
  input: z.object({ title: z.string() }),
  scopes: ["posts:write"],
  execute: ({ title }) => ({ title }),
})
`,
  "versions/v2/posts/create.ts": `${HEAD}export default defineVersion({ input: z.object({ name: z.string() }), up: ({ name }) => ({ title: name }) })\n`,
  "commands/broken.ts": `${HEAD}export default defineCommand({ description: "Broken up", input: z.object({ n: z.number() }), readOnly: true, execute: ({ n }) => ({ n }) })\n`,
  "versions/v2/broken.ts": `${HEAD}export default defineVersion({
  input: z.object({ n: z.string(), boom: z.boolean().optional() }),
  up: ({ n, boom }) => { if (boom) throw new Error("up exploded"); return { n } },
})
`,
  "commands/badout.ts": `${HEAD}export default defineCommand({ description: "Broken down", input: z.object({}), readOnly: true, execute: () => ({ a: 1 }) })\n`,
  "versions/v2/badout.ts": `${HEAD}export default defineVersion({ output: z.object({ b: z.string() }), down: (o) => o })\n`,
  "commands/legacy.ts": `${HEAD}export default defineCommand({ description: "Legacy", input: z.object({}), readOnly: true, http: { until: "v2" }, execute: () => 1 })\n`,
  "commands/fresh.ts": `${HEAD}export default defineCommand({ description: "Fresh", input: z.object({}), readOnly: true, http: { since: "v3" }, execute: () => 2 })\n`,
  "commands/old.ts": `${HEAD}export default defineCommand({
  description: "Old",
  input: z.object({}),
  readOnly: true,
  deprecated: { replacement: "ping", at: "2026-10-01" },
  execute: () => 3,
})
`,
}

const BASE = "http://127.0.0.1:3100"

interface Harness {
  handler: McpFetchHandler | FetchHandler
  errors: unknown[]
  events: AuditEvent[]
}

async function sourceHandler(dir: string): Promise<Harness> {
  const config = await loadConfig(dir)
  const registry = await loadRegistry(join(dir, "commands"))
  const api = resolveApi(config.api)
  const errors: unknown[] = []
  const events: AuditEvent[] = []
  const handler = createMcpFetchHandler({
    registry,
    api: config.api!,
    apiTitle: "versions-fixture",
    auth: config.auth!,
    apiVersionFiles: await loadVersionFiles(join(dir, "versions"), registry, api),
    instrumentation: { onCommandError: (error) => void errors.push(error) },
    audit: { sink: (e) => void events.push(e), includeReadOnly: true },
  })
  return { handler, errors, events }
}

async function call(h: Harness["handler"], path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  if (init.body !== undefined) headers.set("content-type", "application/json")
  if ((init.method ?? "GET") !== "GET") headers.set("mext-request", "1")
  const response = await h.fetch(new Request(`${BASE}${path}`, { ...init, headers }))
  const text = await response.text()
  return { status: response.status, headers: response.headers, body: text === "" ? undefined : JSON.parse(text) }
}

const post = (body: unknown, token = "writer"): RequestInit => ({ method: "POST", body: JSON.stringify(body), headers: { authorization: `Bearer ${token}` } })

describe("변환 파일 체인 (§7)", () => {
  let h: Harness
  before(async () => {
    h = await sourceHandler(writeProject("chain", FILES))
  })

  test("current = 그대로, v2 · v1 = 변환 파일의 경로 · up · down 체인", async () => {
    assert.deepEqual((await call(h.handler, "/v3/users/u1")).body, { userId: "u1", displayName: "User u1", email: "u1@example.com" })
    assert.deepEqual((await call(h.handler, "/v2/users/u1")).body, { id: "u1", name: "User u1", email: "u1@example.com" })
    // v1 = 두 변환 (v1 up → v2 up → execute → v2 down → v1 down)
    assert.deepEqual((await call(h.handler, "/v1/people/u1")).body, { id: "u1", name: "User u1" })
    assert.equal((await call(h.handler, "/v1/users/u1")).status, 404)
    // 기본 경로도 같은 체인
    assert.deepEqual((await call(h.handler, "/v1/actions/users.get", post({ uid: "u2" }))).body, { id: "u2", name: "User u2" })
  })

  test("변환 파일 없는 명령어 = 통과, 감사 input = current 입력 · apiVersion = 요청 버전", async () => {
    assert.deepEqual((await call(h.handler, "/v1/actions/ping", post({}))).body, { pong: true })
    h.events.length = 0
    await call(h.handler, "/v1/people/u3")
    assert.deepEqual(h.events.map((e) => [e.command, e.apiVersion, e.input]), [["users.get", "v1", { userId: "u3" }]])
  })

  test("오류: 그 버전 경로의 http.errors · downError 체인", async () => {
    const v3 = await call(h.handler, "/v3/users/missing")
    assert.equal(v3.status, 404)
    assert.deepEqual(v3.body.error, { userId: "missing", code: "USER_NOT_FOUND", message: "No such user" })
    const v2 = await call(h.handler, "/v2/users/missing")
    assert.equal(v2.status, 410)
    assert.deepEqual(v2.body.error, { code: "USER_NOT_FOUND", message: "No such user", id: "missing" })
    // v1 = v2 경로의 errors 를 물려받는다 (v1 파일에 errors 없음), downError 는 v2 것만
    const v1 = await call(h.handler, "/v1/people/missing")
    assert.equal(v1.status, 410)
    assert.equal(v1.body.error.id, "missing")
  })

  test("버전 입력 검증 실패 = 400 (그 버전 스키마), scopes 거부가 먼저", async () => {
    const bad = await call(h.handler, "/v2/actions/posts.create", post({ title: "t" }))
    assert.equal(bad.status, 400)
    assert.equal(bad.body.error.code, "INVALID_ARGUMENT")
    assert.deepEqual(bad.body.error.expected_schema.required, ["name"])
    assert.deepEqual((await call(h.handler, "/v2/actions/posts.create", post({ name: "t" }))).body, { title: "t" })
    const reader = await call(h.handler, "/v2/actions/posts.create", post({ title: "t" }, "reader"))
    assert.equal(reader.status, 403)
    assert.equal(reader.body.error.code, "PERMISSION_DENIED")
  })

  test("변환 버그 = 500 EXECUTION_ERROR + onCommandError: up 결과 검증 실패 · up 예외 · down 결과 검증 실패", async () => {
    h.errors.length = 0
    const up = await call(h.handler, "/v2/actions/broken", post({ n: "1" }))
    assert.equal(up.status, 500)
    assert.equal(up.body.error.code, "EXECUTION_ERROR")
    assert.match(up.body.error.message, /does not match the current input/)
    const threw = await call(h.handler, "/v2/actions/broken", post({ n: "1", boom: true }))
    assert.equal(threw.status, 500)
    assert.match(threw.body.error.message, /v2 up threw: up exploded/)
    const down = await call(h.handler, "/v2/actions/badout", post({}))
    assert.equal(down.status, 500)
    assert.match(down.body.error.message, /v2 down returned output that does not match the v2 output/)
    assert.equal(h.errors.length, 3)
    assert.deepEqual(h.errors.map((e) => (e as Error).name), ["VersionConversionError", "VersionConversionError", "VersionConversionError"])
    assert.deepEqual((await call(h.handler, "/v3/actions/broken", post({ n: 1 }))).body, { n: 1 })
  })

  test("since · until 밖 = 404 (없는 경로와 같은 본문)", async () => {
    assert.equal((await call(h.handler, "/v2/actions/legacy", post({}))).status, 200)
    const gone = await call(h.handler, "/v3/actions/legacy", post({}))
    assert.equal(gone.status, 404)
    assert.equal(gone.body.error.code, "UNKNOWN_COMMAND")
    assert.equal((await call(h.handler, "/v2/actions/fresh", post({}))).status, 404)
    assert.equal((await call(h.handler, "/v3/actions/fresh", post({}))).status, 200)
  })

  test("deprecated 버전 = Deprecation · Sunset · Link, 명령어 deprecated = Deprecation (at) · successor-version", async () => {
    const v1 = await call(h.handler, "/v1/actions/ping", post({}))
    assert.equal(v1.headers.get("deprecation"), `@${Date.parse("2026-01-01T00:00:00Z") / 1000}`)
    assert.equal(v1.headers.get("sunset"), "Wed, 30 Jun 2027 00:00:00 GMT")
    assert.equal(v1.headers.get("link"), '</docs>; rel="deprecation"')
    const v2 = await call(h.handler, "/v2/actions/ping", post({}))
    assert.equal(v2.headers.get("sunset"), null)
    const v3 = await call(h.handler, "/v3/actions/ping", post({}))
    assert.equal(v3.headers.get("deprecation"), null)
    const old = await call(h.handler, "/v3/actions/old", post({}))
    assert.equal(old.headers.get("deprecation"), `@${Date.parse("2026-10-01T00:00:00Z") / 1000}`)
    assert.equal(old.headers.get("link"), '</v3/actions/ping>; rel="successor-version"')
    const oldV1 = await call(h.handler, "/v1/actions/old", post({}))
    assert.equal(oldV1.headers.get("deprecation"), `@${Date.parse("2026-01-01T00:00:00Z") / 1000}`)
    assert.equal(oldV1.headers.get("link"), '</docs>; rel="deprecation", </v1/actions/ping>; rel="successor-version"')
  })

  test("OpenAPI = 그 버전의 경로 · 스키마", async () => {
    const v1 = (await call(h.handler, "/v1/openapi.json")).body
    const get = v1.paths["/v1/people/{uid}"].get
    assert.deepEqual(get.parameters[0], { name: "uid", in: "path", required: true, schema: { type: "string" } })
    assert.deepEqual(Object.keys(get.responses["200"].content["application/json"].schema.properties), ["id", "name"])
    assert.ok(v1.paths["/v1/actions/legacy"])
    assert.equal(v1.paths["/v1/actions/fresh"], undefined)
    const v2 = (await call(h.handler, "/v2/openapi.json")).body
    assert.deepEqual(v2.paths["/v2/users/{id}"].get.responses["410"].content["application/json"].schema.properties.error.properties.code.enum, ["USER_NOT_FOUND"])
  })
})

describe("retired (§6.1)", () => {
  test("모든 경로 (openapi.json 포함) = 410 API_VERSION_RETIRED + Sunset", async () => {
    const registry = createRegistry({
      commands: [{ id: "ping", command: defineCommand({ description: "p", input: z.object({}), readOnly: true, execute: () => 1 }) }],
    })
    const h = createMcpFetchHandler({
      registry,
      api: { versions: { v1: { status: "retired", sunset: "2026-06-30" }, v2: { status: "current" } } },
    })
    for (const path of ["/v1/actions/ping", "/v1/openapi.json", "/v1/nothing"]) {
      const r = await call(h, path, { method: "POST", body: "{}" })
      assert.equal(r.status, 410, path)
      assert.deepEqual(r.body.error, {
        code: "API_VERSION_RETIRED",
        message: "API version v1 is retired. Use v2.",
        version: "v1",
        current: "v2",
        sunset: "2026-06-30",
      })
      assert.equal(r.headers.get("sunset"), "Tue, 30 Jun 2026 00:00:00 GMT")
    }
    assert.equal((await call(h, "/v2/actions/ping", { method: "POST", body: "{}" })).status, 200)
  })
})

describe("defineVersion · 변환 파일 검사 (§7)", () => {
  test("defineVersion 형식 오류 = TypeError", () => {
    assert.throws(() => defineVersion({ input: z.object({}) } as never), /input and up go together/)
    assert.throws(() => defineVersion({ down: (o: unknown) => o } as never), /output and down go together/)
    assert.throws(() => defineVersion({}), /nothing differs/)
    assert.throws(() => defineVersion({ http: { since: "v1" } } as never), /belongs to the command/)
    assert.throws(() => defineVersion({ http: { method: "GET", path: "nope" } }), /http.path must start/)
    assert.throws(() => defineVersion({ extra: 1 } as never), /unknown key: extra/)
  })

  test("빌드 오류: 설정에 없는 버전 · current 폴더 · 없는 명령어 · since 밖 · 경로 변수 불일치, retired = 경고", async () => {
    const dir = writeProject("bad", {
      ...FILES,
      "mext.config.ts": `export default { api: { versions: { v1: { status: "retired" }, v2: { status: "deprecated", deprecatedAt: "2026-06-01" }, v3: { status: "current" } } } }\n`,
    })
    const files: Record<string, string> = {
      "versions/v9/ping.ts": `${HEAD}export default defineVersion({ http: { method: "PUT" } })\n`,
      "versions/v3/ping.ts": `${HEAD}export default defineVersion({ http: { method: "PUT" } })\n`,
      "versions/v2/nope.ts": `${HEAD}export default defineVersion({ http: { method: "PUT" } })\n`,
      "versions/v2/fresh.ts": `${HEAD}export default defineVersion({ http: { method: "PUT" } })\n`,
      "versions/v2/not-version.ts": "export default 1\n",
      "versions/_snapshot/v2.json": "{}\n",
    }
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true })
      writeFileSync(join(dir, file), content)
    }
    const config = await loadConfig(dir)
    const registry = await loadRegistry(join(dir, "commands"))
    const scan = await collectVersionFiles(join(dir, "versions"), registry, resolveApi(config.api)!)
    assert.deepEqual(
      scan.issues.map((i) => `${i.code} ${i.file}`).sort(),
      [
        "INVALID_VERSION_FILE versions/v2/fresh.ts",
        "INVALID_VERSION_FILE versions/v2/nope.ts",
        "INVALID_VERSION_FILE versions/v2/not-version.ts",
        "INVALID_VERSION_FILE versions/v3",
        "INVALID_VERSION_FILE versions/v9",
      ],
    )
    assert.deepEqual(scan.warnings, ["versions/v1/: v1 is retired; its version files are not used and can be deleted"])

    // 변환 파일이 바꾼 경로의 변수가 그 버전 입력에 없음 = INVALID_HTTP (mext build)
    const paths = writeProject("bad-path", {
      ...FILES,
      "versions/v1/users/get.ts": `${HEAD}export default defineVersion({ http: { path: "/people/{personId}" } })\n`,
    })
    const error = await buildProject({ cwd: paths, outDir: join(paths, ".mext") }).then(
      () => undefined,
      (e: unknown) => e as { issues: { code: string; message: string; file?: string }[] },
    )
    assert.deepEqual(error?.issues.map((i) => [i.code, i.file, i.message]), [
      ["INVALID_HTTP", "v1/users/get.ts", "v1: http.path {personId} is not an input key"],
    ])
  })
})

describe("mext build · handler.js = 소스 실행 (§7 번들)", () => {
  test("같은 요청 = 같은 상태 · 본문 · 헤더, 변환 파일 모듈 = 처음 부를 때 import", async () => {
    const dir = writeProject("build", FILES)
    const result = await buildProject({ cwd: dir, outDir: join(dir, ".mext") })
    assert.ok(result.files.includes("versions/v1/users/get.js"))
    assert.deepEqual(
      result.manifest.versions?.map((v) => [v.version, v.command, v.module]),
      [
        ["v1", "users.get", "versions/v1/users/get.js"],
        ["v2", "badout", "versions/v2/badout.js"],
        ["v2", "broken", "versions/v2/broken.js"],
        ["v2", "posts.create", "versions/v2/posts/create.js"],
        ["v2", "users.get", "versions/v2/users/get.js"],
      ],
    )
    const built = ((await import(pathToFileURL(join(dir, ".mext/handler.js")).href)) as { default: FetchHandler }).default
    const loads = (): string[] => ((globalThis as { __versionLoads?: string[] }).__versionLoads ?? []).filter((u) => u.includes("/.mext/"))
    await call(built, "/v3/actions/ping", post({}))
    assert.deepEqual(loads(), [])
    const source = (await sourceHandler(dir)).handler
    const cases: [string, RequestInit?][] = [
      ["/v1/people/u1"],
      ["/v2/users/missing"],
      ["/v2/actions/posts.create", post({ title: "t" })],
      ["/v2/actions/broken", post({ n: "1" })],
      ["/v1/openapi.json"],
      ["/v3/actions/old", post({})],
    ]
    for (const [path, init] of cases) {
      const a = await call(built, path, init)
      if (path === "/v1/people/u1") assert.equal(loads().length, 1)
      const b = await call(source, path, init)
      assert.deepEqual([a.status, a.body], [b.status, b.body], path)
      for (const name of ["deprecation", "sunset", "link", "mext-contract"]) assert.equal(a.headers.get(name), b.headers.get(name), `${path} ${name}`)
    }
  })
})

