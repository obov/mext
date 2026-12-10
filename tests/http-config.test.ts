import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { z } from "zod"
import {
  apiConfigProblem,
  buildProject,
  CommandError,
  createRegistry,
  defineCommand,
  describeCommand,
  httpPaths,
  loadConfig,
  manifestHash,
  MextBuildError,
  metaProblem,
  resolveApi,
  runCli,
  type BuildManifest,
  type Command,
} from "@obov/mext"
import { httpServerOptions } from "../packages/mext/src/config.ts"
import { normalizePublicUrl } from "../packages/mext/src/public-url.ts"

// HTTP API 설정 · 명령어 메타데이터 (specs/http.md §2 · §3.1 · §6 · §9) 단계 1:
// 형식 검사 (defineCommand · mext.config.ts) · 빌드 검사 (경로 · 입력 · 충돌 · routes) · manifest api · http · deprecated

const root = join(import.meta.dirname, "..")
let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-http-config-"))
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

const execute = () => ({ ok: true })
const cmd = (extra: Record<string, unknown> = {}, input: z.ZodObject = z.object({ id: z.string() })): Command =>
  defineCommand({ description: "x", input, execute, ...extra } as never)

describe("defineCommand http · deprecated 형식", () => {
  const bad: [string, Record<string, unknown>, RegExp][] = [
    ["메서드", { http: { method: "HEAD" } }, /http\.method must be one of GET, POST, PUT, PATCH, DELETE/],
    ["경로 / 없음", { http: { path: "users" } }, /http\.path must start with "\/"/],
    ["경로 / 만", { http: { path: "/" } }, /http\.path must start with "\/"/],
    ["세그먼트", { http: { path: "/Users/{id}" } }, /segment "Users" must be kebab-case or \{name\}/],
    ["변수 반복", { http: { path: "/a/{id}/b/{id}" } }, /parameter \{id\} appears twice/],
    ["예약 code", { http: { errors: { PERMISSION_DENIED: 404 } } }, /"PERMISSION_DENIED" is a mext error code/],
    ["새 예약 code", { http: { errors: { REQUEST_REJECTED: 400 } } }, /"REQUEST_REJECTED" is a mext error code/],
    ["code 형식", { http: { errors: { notFound: 404 } } }, /must be an error code/],
    ["상태 범위", { http: { errors: { NOT_FOUND: 302 } } }, /http\.errors\.NOT_FOUND must be an HTTP status 400 ~ 599/],
    ["날짜형 버전", { http: { since: "2026-11-01" } }, /http\.since must be a version name/],
    ["since > until", { http: { since: "v3", until: "v2" } }, /http\.since \(v3\) is after http\.until \(v2\)/],
    ["모르는 키", { http: { route: "/x" } }, /unknown http key: route/],
    ["http 값", { http: true }, /http must be false or an object/],
    ["deprecated 값", { deprecated: "yes" }, /deprecated must be true or an object/],
    ["deprecated.at", { deprecated: { at: "2026-02-30" } }, /deprecated\.at must be a date/],
    ["deprecated 키", { deprecated: { since: "v1" } }, /unknown deprecated key: since/],
  ]
  for (const [name, extra, message] of bad) {
    test(`${name} = TypeError`, () => assert.throws(() => cmd(extra), { name: "TypeError", message }))
  }

  test("정규형: 얼린 사본 · deprecated true = {} · false = 없음 · 없는 필드 = 속성 없음", () => {
    const errors = { NOT_FOUND: 404 }
    const c = cmd({ http: { method: "GET", path: "/users/{id}", errors, since: "v2" }, readOnly: true, deprecated: true })
    errors.NOT_FOUND = 500
    assert.deepEqual(c.http, { method: "GET", path: "/users/{id}", errors: { NOT_FOUND: 404 }, since: "v2" })
    assert.ok(Object.isFrozen(c.http) && c.http !== false && Object.isFrozen(c.http.errors))
    assert.deepEqual(c.deprecated, {})
    assert.equal(cmd({ http: false }).http, false)
    assert.equal(cmd({ deprecated: false }).deprecated, undefined)
    const plain = cmd()
    assert.equal("http" in plain, false)
    assert.equal("deprecated" in plain, false)
  })

  test("새 예약 code (API_VERSION_RETIRED · REQUEST_REJECTED) = CommandError 생성 시 TypeError", () => {
    for (const code of ["API_VERSION_RETIRED", "REQUEST_REJECTED"]) {
      assert.throws(() => new CommandError(code, "x"), { name: "TypeError", message: new RegExp(`"${code}" is reserved`) })
    }
  })
})

describe("mext.config.ts api · meta", () => {
  const versions = (v: Record<string, unknown>) => ({ versions: v })
  const bad: [string, unknown, RegExp][] = [
    ["날짜형 버전 이름", versions({ "2026-11-01": { status: "current" } }), /"2026-11-01" is not a version name/],
    ["v0", versions({ v0: { status: "current" } }), /"v0" is not a version name/],
    ["빈 versions", versions({}), /api\.versions must be a non-empty object/],
    ["current 없음", versions({ v1: { status: "deprecated", deprecatedAt: "2026-01-01" } }), /exactly one current version \(found none\)/],
    ["current 2개", versions({ v1: { status: "current" }, v2: { status: "current" } }), /exactly one current version \(found v1, v2\)/],
    ["current 가 가장 큰 버전 아님", versions({ v1: { status: "current" }, v2: { status: "deprecated", deprecatedAt: "2026-01-01" } }), /current version \(v1\) must be the highest \(v2\)/],
    ["deprecatedAt 없음", versions({ v1: { status: "deprecated" }, v2: { status: "current" } }), /api\.versions\.v1\.deprecatedAt is required/],
    ["deprecatedAt 형식", versions({ v1: { status: "deprecated", deprecatedAt: "2026/01/01" }, v2: { status: "current" } }), /deprecatedAt must be a date/],
    ["current 의 sunset", versions({ v1: { status: "current", sunset: "2027-01-01" } }), /a current version has no deprecatedAt · sunset/],
    ["status", versions({ v1: { status: "live" } }), /status must be "current", "deprecated" or "retired"/],
    ["버전 모르는 키", versions({ v1: { status: "current", note: "x" } }), /api\.versions\.v1: unknown key: note/],
    ["모르는 키", { versions: { v1: { status: "current" } }, prefix: "/api" }, /api: unknown key: prefix/],
    ["basePath 끝 /", { versions: { v1: { status: "current" } }, basePath: "/api/" }, /api\.basePath must be ""/],
    ["basePath /mcp", { versions: { v1: { status: "current" } }, basePath: "/mcp" }, /conflicts with a mext path/],
    ["docs 가 버전 경로", { versions: { v1: { status: "current" } }, docs: "/v2" }, /api\.docs \/v2 conflicts with an API path/],
    ["openapi.access", { versions: { v1: { status: "current" } }, openapi: { access: "private" } }, /api\.openapi\.access must be "public" or "auth"/],
    ["openapi.surfaces", { versions: { v1: { status: "current" } }, openapi: { surfaces: ["Web"] } }, /"Web" is not a surface name/],
    ["auth", { versions: { v1: { status: "current" } }, auth: "cookie" }, /api\.auth must be a function/],
    ["값", "v1", /api must be true or an object/],
  ]
  for (const [name, value, message] of bad) {
    test(`${name} = 설정 오류`, () => assert.match(apiConfigProblem(value) ?? "", message))
  }

  test("meta = public · auth · false", () => {
    for (const ok of ["public", "auth", false]) assert.equal(metaProblem(ok), undefined)
    for (const no of [true, "private", undefined]) assert.match(metaProblem(no) ?? "", /meta must be "public", "auth" or false/)
  })

  test("resolveApi: 기본값 · 오름차순 · api true = v1 current · 없음 = undefined", () => {
    assert.equal(resolveApi(undefined), undefined)
    assert.deepEqual(resolveApi(true), {
      versions: [{ name: "v1", number: 1, status: "current" }],
      current: "v1",
      basePath: "",
      docs: "/docs",
      versionsDir: "versions",
      openapi: { surfaces: ["http"], access: "public" },
    })
    const api = resolveApi({
      versions: { v10: { status: "current" }, v2: { status: "deprecated", deprecatedAt: "2026-11-01", sunset: "2027-06-30" }, v1: { status: "retired" } },
      basePath: "/api",
      docs: false,
      openapi: { access: "auth", cookie: "session" },
    })!
    assert.deepEqual(api.versions.map((v) => v.name), ["v1", "v2", "v10"])
    assert.equal(api.current, "v10")
    assert.equal(api.docs, false)
    assert.deepEqual(api.openapi, { surfaces: ["http"], cookie: "session", access: "auth" })
  })

  test("loadConfig: 형식 오류 = TypeError (파일 이름 포함) · 정상 = 그대로", async () => {
    const bad = writeProject("config-bad", {
      "mext.config.ts": 'export default { api: { versions: { "2026-11-01": { status: "current" } } } }\n',
    })
    await assert.rejects(loadConfig(bad), { name: "TypeError", message: /mext\.config\.ts: api\.versions: "2026-11-01" is not a version name/ })
    const meta = writeProject("config-meta", { "mext.config.ts": 'export default { meta: "everyone" }\n' })
    await assert.rejects(loadConfig(meta), { message: /mext\.config\.ts: meta must be/ })
    const ok = writeProject("config-ok", { "mext.config.ts": 'export default { api: true, meta: "public" }\n' })
    const config = await loadConfig(ok)
    assert.equal(config.api, true)
    assert.equal(config.meta, "public")
  })
})

describe("빌드 검사 · 경로 표 (httpPaths)", () => {
  const api = resolveApi({
    versions: { v1: { status: "retired" }, v2: { status: "deprecated", deprecatedAt: "2026-11-01" }, v3: { status: "current" } },
    basePath: "/api",
  })

  const check = (commands: Record<string, Command>, routes: { path: string; file?: string }[] = [], withApi = true) =>
    httpPaths(createRegistry({ commands: Object.entries(commands).map(([id, command]) => ({ id, command, file: `${id}.ts` })) }), withApi ? api : undefined, routes)

  test("명령어 단위 문제 = issue (code · id · file)", () => {
    const { issues } = check({
      "posts.create": cmd({ http: { method: "GET" } }),
      "posts.get": cmd({ readOnly: true, http: { method: "GET", path: "/posts/{postId}" } }),
      "posts.find": cmd({ readOnly: true, http: { method: "GET", path: "/posts/{filter}" } }, z.object({ filter: z.object({ a: z.string() }) })),
      "posts.search": cmd({ readOnly: true, http: { method: "GET", path: "/search" } }, z.object({ q: z.string(), where: z.object({ a: z.string() }) })),
      "posts.remove": cmd({ http: { method: "DELETE", path: "/posts/{id}" } }, z.object({ id: z.string(), tags: z.array(z.string()), force: z.boolean().optional() })),
      "posts.act": cmd({ http: { path: "/actions/posts" } }),
      "posts.later": cmd({ http: { since: "v9" } }),
      "posts.old": cmd({ deprecated: { replacement: "posts.nothing" } }),
      "posts.self": cmd({ deprecated: { replacement: "posts.self" } }),
    })
    const got = issues.map((i) => [i.code, i.id, i.file, i.message])
    assert.deepEqual(got, [
      ["INVALID_HTTP", "posts.act", "posts.act.ts", "http.path /actions/posts is reserved (/actions/** · /tasks/**)"],
      ["INVALID_HTTP", "posts.create", "posts.create.ts", "http.method GET is for readOnly commands only"],
      ["INVALID_HTTP", "posts.find", "posts.find.ts", "http.path {filter} must be a string, number, integer or string enum input"],
      ["INVALID_HTTP", "posts.get", "posts.get.ts", "http.path {postId} is not an input key"],
      ["INVALID_HTTP", "posts.later", "posts.later.ts", "http.since v9 is not in api.versions"],
      ["INVALID_DEPRECATION", "posts.old", "posts.old.ts", "deprecated.replacement posts.nothing is not a command"],
      ["INVALID_HTTP", "posts.search", "posts.search.ts", "input where cannot be sent as a query parameter (GET); use POST or a primitive type"],
      ["INVALID_DEPRECATION", "posts.self", "posts.self.ts", "deprecated.replacement is the command itself"],
    ])
  })

  test("api 없음 = 명령어 단위 검사만 (since 의 버전 존재 · 충돌 · routes 검사 없음), 표 없음", () => {
    const { table, issues } = check(
      {
        "a.one": cmd({ http: { path: "/x", since: "v9" } }),
        "a.two": cmd({ http: { path: "/x" } }),
        "a.old": cmd({ deprecated: { replacement: "a.none" } }),
      },
      [{ path: "/api/v3/x" }],
      false,
    )
    assert.equal(table, undefined)
    assert.deepEqual(issues.map((i) => [i.code, i.id]), [["INVALID_DEPRECATION", "a.old"]])
  })

  test("같은 메서드 + 같은 경로 모양 ({name} 이름만 다름 포함) = HTTP_CONFLICT. 메서드가 다르면 충돌 아님", () => {
    const { issues } = check({
      "users.get": cmd({ readOnly: true, http: { method: "GET", path: "/users/{id}" } }),
      "users.lookup": cmd({ readOnly: true, http: { method: "GET", path: "/users/{slug}" } }, z.object({ slug: z.string() })),
      "users.update": cmd({ http: { method: "PATCH", path: "/users/{id}" } }),
    })
    assert.deepEqual(
      issues.map((i) => [i.code, i.id, i.message]),
      [
        ["HTTP_CONFLICT", "users.lookup", "v2: GET /users/{slug} (users.lookup) conflicts with GET /users/{id} (users.get)"],
        ["HTTP_CONFLICT", "users.lookup", "v3: GET /users/{slug} (users.lookup) conflicts with GET /users/{id} (users.get)"],
      ],
    )
  })

  test("since · until 범위로 나뉘면 충돌 아님", () => {
    const { issues } = check({
      "users.get": cmd({ readOnly: true, http: { method: "GET", path: "/users/{id}", until: "v2" } }),
      "users.fetch": cmd({ readOnly: true, http: { method: "GET", path: "/users/{id}", since: "v3" } }),
    })
    assert.deepEqual(issues, [])
  })

  test("routes/ 가 HTTP API 경로를 만들면 ROUTE_CONFLICT (버전 · openapi.json · docs). 다른 경로 · index · health = 그대로", () => {
    const { issues } = check({ ping: cmd() }, [
      { path: "/api/v2/hooks", file: "api/v2/hooks.ts" },
      { path: "/api/v1", file: "api/v1/index.ts" },
      { path: "/api/openapi.json", file: "api/openapi.json.ts" },
      { path: "/api/docs", file: "api/docs.ts" },
      { path: "/api/v4/x", file: "api/v4/x.ts" },
      { path: "/api/v2x", file: "api/v2x.ts" },
      { path: "/", file: "index.ts" },
      { path: "/health", file: "health.ts" },
    ])
    assert.deepEqual(
      issues.map((i) => [i.code, i.id, i.file]),
      [
        ["ROUTE_CONFLICT", "/api/v2/hooks", "api/v2/hooks.ts"],
        ["ROUTE_CONFLICT", "/api/v1", "api/v1/index.ts"],
        ["ROUTE_CONFLICT", "/api/openapi.json", "api/openapi.json.ts"],
        ["ROUTE_CONFLICT", "/api/docs", "api/docs.ts"],
      ],
    )
  })

  test("경로 표: 버전별 (since · until · retired · http: false), 기본 경로 = POST /actions/<id>, ID 순", () => {
    const { table, issues } = check({
      "users.get": cmd({ readOnly: true, http: { method: "GET", path: "/users/{id}" } }),
      "users.find": cmd({ readOnly: true, http: { since: "v3" } }, z.object({ email: z.string() })),
      "users.legacy": cmd({ http: { until: "v2" } }),
      "users.internal": cmd({ http: false }),
      "users.rename": cmd({ http: { method: "PUT", path: "/users/{id}/name" } }),
    })
    assert.deepEqual(issues, [])
    const rows = (v: string) => table!.get(v)!.map((r) => `${r.method} ${r.path} ${r.command}${r.params.length ? ` [${r.params.join(",")}]` : ""}${r.action ? " action" : ""}`)
    assert.deepEqual(rows("v1"), [])
    assert.deepEqual(rows("v2"), [
      "GET /users/{id} users.get [id]",
      "POST /actions/users.legacy users.legacy action",
      "PUT /users/{id}/name users.rename [id]",
    ])
    assert.deepEqual(rows("v3"), [
      "POST /actions/users.find users.find action",
      "GET /users/{id} users.get [id]",
      "PUT /users/{id}/name users.rename [id]",
    ])
  })
})

describe("manifest · manifestHash", () => {
  test("deprecated 없는 명령어 = 이전과 같은 manifest 키 · 같은 manifestHash. deprecated = describeCommand · manifestHash 에 반영", () => {
    const registry = (deprecated?: unknown) =>
      createRegistry({ commands: [{ id: "posts.get", command: cmd({ readOnly: true, ...(deprecated !== undefined ? { deprecated } : {}) }) }] })
    const plain = describeCommand(registry().commands.get("posts.get")!)
    assert.deepEqual(Object.keys(plain).sort(), ["aliases", "description", "destructive", "examples", "id", "inputSchema", "positional", "readOnly", "requiresConfirmation", "scopes"])
    // 0.7.1 의 manifestHash 계산 입력 (deprecated 속성 없음) 과 같은 값
    assert.equal(manifestHash([plain]), manifestHash([{ ...plain, deprecated: undefined }]))
    const old = describeCommand(registry({ replacement: "posts.get", at: "2026-11-01" }).commands.get("posts.get")!)
    assert.deepEqual(old.deprecated, { replacement: "posts.get", at: "2026-11-01" })
    assert.notEqual(manifestHash([old]), manifestHash([plain]))
    assert.deepEqual(describeCommand(registry(true).commands.get("posts.get")!).deprecated, {})
  })
})

describe("mext build · mext serve", () => {
  const COMMANDS: Record<string, string> = {
    "commands/users/get.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({
  description: "Get a user",
  input: z.object({ id: z.string() }),
  readOnly: true,
  http: { method: "GET", path: "/users/{id}", errors: { USER_NOT_FOUND: 404 } },
  execute: ({ id }) => ({ id }),
})
`,
    "commands/users/fetch.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({
  description: "Old name of users.get",
  input: z.object({ id: z.string() }),
  readOnly: true,
  http: { until: "v1" },
  deprecated: { replacement: "users.get", at: "2026-11-01" },
  execute: ({ id }) => ({ id }),
})
`,
    "commands/users/purge.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "Purge", input: z.object({}), http: false, execute: () => null })
`,
    "commands/ping.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "Ping", input: z.object({}), readOnly: true, execute: () => "pong" })
`,
  }
  const CONFIG = `export default {
  api: { versions: { v1: { status: "deprecated", deprecatedAt: "2026-11-01", sunset: "2027-06-30" }, v2: { status: "current" } }, basePath: "/api" },
  meta: "public",
}
`

  test("manifest: api (함수 없음) · 명령어 http (있는 것만) · deprecated. 고객 CLI 내장 manifest 에 http 없음", async () => {
    const dir = writeProject("build-ok", {
      "mext.config.ts": CONFIG.replace("meta:", 'cli: { bin: "demo", url: "https://example.com/mcp" },\n  meta:'),
      ...COMMANDS,
    })
    const { manifest } = await buildProject({ cwd: dir, outDir: join(dir, ".mext") })
    const onDisk = JSON.parse(readFileSync(join(dir, ".mext/manifest.json"), "utf8")) as BuildManifest
    assert.deepEqual(onDisk.api, {
      basePath: "/api",
      current: "v2",
      docs: "/docs",
      versions: [
        { version: "v1", status: "deprecated", deprecatedAt: "2026-11-01", sunset: "2027-06-30" },
        { version: "v2", status: "current" },
      ],
    })
    const byId = Object.fromEntries(manifest.commands.map((c) => [c.id, c]))
    assert.deepEqual(byId["users.get"]!.http, { method: "GET", path: "/users/{id}", errors: { USER_NOT_FOUND: 404 } })
    assert.deepEqual(byId["users.fetch"]!.http, { until: "v1" })
    assert.equal(byId["users.purge"]!.http, false)
    assert.equal("http" in byId["ping"]!, false)
    assert.deepEqual(byId["users.fetch"]!.deprecated, { replacement: "users.get", at: "2026-11-01" })
    assert.equal("deprecated" in byId["users.get"]!, false)
    const bin = readFileSync(join(dir, ".mext/cli/bin.js"), "utf8")
    assert.ok(!bin.includes('"/users/{id}"'), "고객 CLI 내장 manifest 에 http 경로가 없다")
    assert.ok(bin.includes('"replacement"'), "deprecated 는 내장 manifest 에 있다")
  })

  test("api 없는 프로젝트 = manifest 에 api · http 없음", async () => {
    const dir = writeProject("build-plain", { "commands/ping.ts": COMMANDS["commands/ping.ts"]! })
    const { manifest } = await buildProject({ cwd: dir, outDir: join(dir, ".mext") })
    assert.equal("api" in manifest, false)
    assert.ok(manifest.commands.every((c) => !("http" in c) && !("deprecated" in c)))
  })

  test("빌드 오류 = 다른 issue 와 함께 한 번에 (INVALID_HTTP · 버전마다 HTTP_CONFLICT · ROUTE_CONFLICT · INVALID_DEPRECATION)", async () => {
    const dir = writeProject("build-bad", {
      "mext.config.ts": CONFIG,
      ...COMMANDS,
      "commands/users/create.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "Create", input: z.object({ id: z.string() }), http: { method: "GET", path: "/users/new" }, execute: () => null })
`,
      "commands/users/show.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "Show", input: z.object({ id: z.string() }), readOnly: true, http: { method: "GET", path: "/users/{id}" }, execute: () => null })
`,
      "commands/users/drop.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "Drop", input: z.object({}), deprecated: { replacement: "users.gone" }, execute: () => null })
`,
      "routes/api/v2/hook.ts": "export const POST = () => new Response('ok')\n",
    })
    const error = await buildProject({ cwd: dir, outDir: join(dir, ".mext") }).then(
      () => assert.fail("build succeeded"),
      (e: unknown) => e,
    )
    assert.ok(error instanceof MextBuildError)
    assert.deepEqual(
      error.issues.map((i) => [i.code, i.id]).sort((a, b) => (a.join(" ") < b.join(" ") ? -1 : 1)),
      [
        ["HTTP_CONFLICT", "users.show"],
        ["HTTP_CONFLICT", "users.show"],
        ["INVALID_DEPRECATION", "users.drop"],
        ["INVALID_HTTP", "users.create"],
        ["ROUTE_CONFLICT", "/api/v2/hook"],
      ],
    )
  })

  test("mext serve: 같은 검사 = 로드 오류 (exit 1, 포트를 열기 전)", async () => {
    const dir = writeProject("serve-bad", {
      "mext.config.ts": CONFIG,
      "commands/users/create.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "Create", input: z.object({ id: z.string() }), http: { method: "GET" }, execute: () => null })
`,
    })
    let stderr = ""
    const code = await runCli(["serve", "--port", "0"], {
      cwd: dir,
      env: {},
      isTTY: false,
      stdin: Readable.from([]),
      stdout: { write: () => {} },
      stderr: { write: (s: string) => (stderr += s) },
    })
    assert.equal(code, 1)
    assert.match(stderr, /INVALID_HTTP/)
    assert.match(stderr, /http\.method GET is for readOnly commands only/)
    assert.ok(!stderr.includes("listening"))
  })
})

describe("mext.config.ts server.publicUrl (형식 검증 · 정규화)", () => {
  let n = 0
  const load = (publicUrl: unknown) => loadConfig(writeProject(`public-url-${n++}`, { "mext.config.ts": `export default { server: { publicUrl: ${JSON.stringify(publicUrl)} } }\n` }))

  const bad: [string, unknown, RegExp][] = [
    ["http 비 loopback", "http://api.example.com", /^mext\.config\.ts: server\.publicUrl "http:\/\/api\.example\.com" must use https .*Use https:\/\/api\.example\.com/],
    ["http 외 scheme", "ftp://api.example.com", /server\.publicUrl .* must use https/],
    ["path", "https://api.example.com/mcp", /server\.publicUrl .* must not contain a path .*Use https:\/\/api\.example\.com; set oauth\.resource/],
    ["path //", "https://api.example.com//", /must not contain a path/],
    ["query", "https://api.example.com?x=1", /server\.publicUrl .* must not contain a query/],
    ["빈 query", "https://api.example.com/?", /must not contain a query/],
    ["fragment", "https://api.example.com/#a", /must not contain a fragment/],
    ["userinfo", "https://u:p@api.example.com", /must not contain userinfo/],
    ["상대 URL", "/api", /must be an absolute URL \(relative URLs are not allowed\)/],
    ["문자열 아님", 3, /server\.publicUrl must be an absolute URL string/],
  ]
  for (const [name, value, message] of bad) {
    test(`${name} = 설정 오류 (키 경로 · 이유 · 고치는 법)`, async () => {
      await assert.rejects(load(value), { name: "TypeError", message })
      if (typeof value === "string") assert.throws(() => normalizePublicUrl(value), TypeError)
    })
  }

  test("https · loopback http 통과, 끝 / 정규화 → httpServerOptions", async () => {
    const cases: [string, string][] = [
      ["https://api.example.com", "https://api.example.com"],
      ["https://api.example.com/", "https://api.example.com"],
      ["https://API.example.com:8443/", "https://api.example.com:8443"],
      ["http://localhost:3100", "http://localhost:3100"],
      ["http://127.0.0.1:3100/", "http://127.0.0.1:3100"],
      ["http://[::1]:3100", "http://[::1]:3100"],
    ]
    for (const [input, out] of cases) assert.deepEqual(httpServerOptions(await load(input)), { publicUrl: out }, input)
  })

  test("미지정 = httpServerOptions 에 publicUrl 없음", async () => {
    assert.deepEqual(httpServerOptions({}), {})
  })
})
