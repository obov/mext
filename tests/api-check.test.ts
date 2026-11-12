import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import { createRegistry, defineCommand, loadRegistry, runCli, type Command } from "@obov/mext"
import { scenarioFindings } from "../packages/mext/src/cli/api.ts"
import { compareMcp, mcpContract, type Finding } from "../packages/mext/src/http/contract.ts"
import { dispatcherTools } from "../packages/mext/src/mcp/dispatch.ts"
import { diffSchemas } from "../packages/mext/src/http/schema-diff.ts"

// 호환 검사 (specs/http.md §8): §8.2 판정 · MCP 규칙 (§8.4) · mext api check · snapshot · diff · bump · 시나리오 대조 · deprecated 표시 (§6.2)

const root = join(import.meta.dirname, "..")
let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-api-check-"))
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

async function mext(argv: string[], cwd: string) {
  let stdout = ""
  let stderr = ""
  const code = await runCli(argv, {
    cwd,
    env: {},
    isTTY: false,
    stdin: Readable.from([]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  })
  return { code, stdout, stderr }
}

const schema = (s: z.ZodType, io: "input" | "output") => z.toJSONSchema(s, { target: "draft-2020-12", io }) as Record<string, unknown>

/** 입력 · 출력 스키마 변경 → [수준, 경로] 목록 */
function judge(before: z.ZodType, after: z.ZodType, io: "input" | "output"): [string, string][] {
  return diffSchemas(schema(before, io), schema(after, io), io).map((c) => [c.level, c.path])
}

describe("§8.2 스키마 판정", () => {
  const base = z.object({ id: z.string(), limit: z.number().optional(), role: z.enum(["admin", "member"]) })

  test("입력: 필수 추가 · 선택 → 필수 · 타입 변경 · enum 제거 · 제약 강화 = error", () => {
    assert.deepEqual(judge(base, base.extend({ name: z.string() }), "input"), [["error", "name"]])
    assert.deepEqual(judge(base, base.extend({ limit: z.number() }), "input"), [["error", "limit"]])
    assert.deepEqual(judge(base, base.extend({ id: z.number() }), "input"), [["error", "id"]])
    assert.deepEqual(judge(base, base.extend({ role: z.enum(["admin"]) }), "input"), [["error", "role"]])
    assert.deepEqual(judge(base, base.extend({ id: z.string().min(3) }), "input"), [["error", "id"]])
    assert.deepEqual(judge(base, base.extend({ id: z.string().regex(/^u_/) }), "input"), [["error", "id"]])
    assert.ok(judge(base, base.extend({ id: z.email() }), "input").every(([level, path]) => level === "error" && path === "id"))
  })

  test("입력: 필드 제거 = warn, 선택 필드 · enum 값 추가 · 제약 완화 = info", () => {
    assert.deepEqual(judge(base, base.omit({ limit: true }), "input"), [["warn", "limit"]])
    assert.deepEqual(judge(base, base.extend({ q: z.string().optional() }), "input"), [["info", "q"]])
    assert.deepEqual(judge(base, base.extend({ role: z.enum(["admin", "member", "guest"]) }), "input"), [["info", "role"]])
    assert.deepEqual(judge(base.extend({ id: z.string().max(10) }), base, "input"), [["info", "id"]])
    assert.deepEqual(judge(base, base.extend({ id: z.string().describe("User ID") }), "input"), [])
  })

  test("출력: 필드 제거 · 필수 → 선택 · 타입 변경 · null 허용 추가 = error, enum 값 추가 = warn, 필드 추가 = info", () => {
    assert.deepEqual(judge(base, base.omit({ role: true }), "output"), [["error", "role"]])
    assert.deepEqual(judge(base, base.extend({ id: z.string().optional() }), "output"), [["error", "id"]])
    assert.deepEqual(judge(base, base.extend({ id: z.number() }), "output"), [["error", "id"]])
    assert.deepEqual(judge(base, base.extend({ id: z.string().nullable() }), "output"), [["error", "id"]])
    assert.deepEqual(judge(base, base.extend({ role: z.enum(["admin", "member", "guest"]) }), "output"), [["warn", "role"]])
    assert.deepEqual(judge(base, base.extend({ name: z.string() }), "output"), [["info", "name"]])
  })

  test("$ref 를 펼쳐 비교 · 판정할 수 없는 키워드 차이 = warn", () => {
    const ref = (inner: Record<string, unknown>) => ({ type: "object", properties: { user: { $ref: "#/$defs/User" } }, $defs: { User: inner } })
    const before = ref({ type: "object", properties: { id: { type: "string" } }, required: ["id"] })
    const after = ref({ type: "object", properties: { id: { type: "integer" } }, required: ["id"] })
    assert.deepEqual(diffSchemas(before, after, "output").map((c) => [c.level, c.path]), [["error", "user.id"]])
    assert.deepEqual(
      diffSchemas({ type: "string", contentEncoding: "base64" }, { type: "string", contentEncoding: "base32" }, "input").map((c) => c.level),
      ["warn"],
    )
  })
})

describe("§8.4 MCP · CLI 규칙", () => {
  const cmd = (extra: Record<string, unknown> = {}): Command =>
    defineCommand({
      description: "Get",
      input: z.object({ id: z.string() }),
      output: z.object({ id: z.string() }),
      readOnly: true,
      execute: ({ id }: { id: string }) => ({ id }),
      ...extra,
    } as never)
  const contract = (commands: Record<string, Command>) =>
    mcpContract(createRegistry({ commands: Object.entries(commands).map(([id, command]) => ({ id, command })) }))
  const judgeMcp = (before: Record<string, Command>, after: Record<string, Command>) =>
    compareMcp(contract(before), contract(after)).map((f: Finding) => `${f.level} ${f.command} ${f.message}`)

  test("명령어 · 별칭 제거 · scopes 추가 · readOnly 해제 · 승인 새로 필요 = error", () => {
    assert.match(judgeMcp({ "users.get": cmd(), "users.old": cmd() }, { "users.get": cmd() })[0]!, /^error users\.old command removed/)
    assert.deepEqual(judgeMcp({ "users.get": cmd({ aliases: ["user"] }) }, { "users.get": cmd() }), ["error users.get aliases removed: users.user"])
    assert.deepEqual(judgeMcp({ "users.get": cmd() }, { "users.get": cmd({ scopes: ["users:read"] }) }), ["error users.get scopes added: users:read"])
    assert.ok(judgeMcp({ "users.get": cmd() }, { "users.get": cmd({ readOnly: false }) }).includes("error users.get readOnly removed (anonymous · read-only callers are refused)"))
    assert.deepEqual(judgeMcp({ "users.get": cmd({ readOnly: false }) }, { "users.get": cmd({ readOnly: false, needsApproval: true }) }), [
      "error users.get approval none → required",
    ])
    assert.deepEqual(judgeMcp({ "users.get": cmd({ readOnly: false }) }, { "users.get": cmd({ readOnly: false, needsApproval: () => true }) }), [
      "error users.get approval none → conditional",
    ])
  })

  test("deprecated 추가 = warn, 명령어 · 별칭 추가 = info", () => {
    assert.deepEqual(judgeMcp({ "users.get": cmd() }, { "users.get": cmd({ deprecated: { replacement: "users.find" } }), "users.find": cmd() }), [
      "warn users.get deprecated",
      "info users.find command added",
    ])
    assert.deepEqual(judgeMcp({ "users.get": cmd() }, { "users.get": cmd({ aliases: ["user"] }) }), ["info users.get aliases added: users.user"])
  })
})

/* mext api (tmp 프로젝트) */

const PACKAGE = `${JSON.stringify({ name: "api-check-fixture", private: true, type: "module", dependencies: { "@obov/mext": "*", zod: "*" } })}\n`
const V1 = `export default { api: { versions: { v1: { status: "current" } } } }\n`
const V2 = `export default { api: { versions: { v1: { status: "deprecated", deprecatedAt: "2026-11-01" }, v2: { status: "current" } } } }\n`

const USERS_GET_V1 = `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({
  description: "Get a user",
  input: z.object({ id: z.string(), verbose: z.boolean().optional() }),
  output: z.object({ id: z.string(), name: z.string(), email: z.email() }),
  readOnly: true,
  http: { method: "GET", path: "/users/{id}", errors: { USER_NOT_FOUND: 404 } },
  execute: ({ id }) => ({ id, name: "User " + id, email: id + "@example.com" }),
})
`

// 경로 · 오류 상태 · 입력 (선택 → 필수) · 출력 (name → displayName) 이 깨진다
const USERS_GET_V2 = `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({
  description: "Get a user",
  input: z.object({ id: z.string(), verbose: z.boolean() }),
  output: z.object({ id: z.string(), displayName: z.string(), email: z.email() }),
  readOnly: true,
  http: { method: "GET", path: "/people/{id}", errors: { USER_NOT_FOUND: 410 } },
  execute: ({ id }) => ({ id, displayName: "User " + id, email: id + "@example.com" }),
})
`

const PING = `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({
  description: "Ping",
  input: z.object({ count: z.number().optional() }),
  output: z.object({ pong: z.boolean() }),
  readOnly: true,
  execute: () => ({ pong: true }),
})
`

describe("mext api check · snapshot · diff", () => {
  test("스냅샷 없음 = exit 1 → snapshot → exit 0 (--strict 포함)", async () => {
    const dir = writeProject("fresh", { "package.json": PACKAGE, "mext.config.ts": V1, "commands/users/get.ts": USERS_GET_V1, "commands/ping.ts": PING })
    const missing = await mext(["api", "check"], dir)
    assert.equal(missing.code, 1)
    assert.match(missing.stdout, /error\s+v1: no snapshot \(versions\/_snapshot\/v1\.json\)/)
    assert.match(missing.stdout, /error\s+mcp: no snapshot/)

    const snap = await mext(["api", "snapshot"], dir)
    assert.equal(snap.code, 0, snap.stderr)
    assert.equal(snap.stdout, "Wrote versions/_snapshot/v1.json\nWrote versions/_snapshot/mcp.json\n")
    const doc = JSON.parse(readFileSync(join(dir, "versions/_snapshot/v1.json"), "utf8"))
    assert.ok(doc.paths["/v1/users/{id}"].get)
    const mcp = JSON.parse(readFileSync(join(dir, "versions/_snapshot/mcp.json"), "utf8"))
    assert.deepEqual(mcp.commands.map((c: { id: string }) => c.id), ["ping", "users.get"])

    const ok = await mext(["api", "check", "--strict"], dir)
    assert.equal(ok.code, 0, ok.stdout)
    assert.equal(ok.stdout, "No changes against the snapshots\n")
    assert.equal((await mext(["api", "snapshot"], dir)).stdout, "Unchanged versions/_snapshot/v1.json\nUnchanged versions/_snapshot/mcp.json\n")
  })

  test("깨지는 변경 = check exit 1 + bump 안내, diff = exit 0, snapshot = 거부 (--force 만)", async () => {
    const base = writeProject("base", { "package.json": PACKAGE, "mext.config.ts": V1, "commands/users/get.ts": USERS_GET_V1, "commands/ping.ts": PING })
    assert.equal((await mext(["api", "snapshot"], base)).code, 0)
    const dir = writeProject("broken", { "package.json": PACKAGE, "mext.config.ts": V1, "commands/users/get.ts": USERS_GET_V2, "commands/ping.ts": PING })
    cpSync(join(base, "versions"), join(dir, "versions"), { recursive: true })

    const check = await mext(["api", "check"], dir)
    assert.equal(check.code, 1)
    for (const line of [
      /error\s+users\.get\s+GET \/users\/\{id\} → GET \/people\/\{id\}/,
      /error\s+users\.get\s+input\.verbose\s+optional → required/,
      /error\s+users\.get\s+output\.name\s+field removed/,
      /info\s+users\.get\s+output\.displayName\s+required field added/,
      /error\s+users\.get\s+error USER_NOT_FOUND status 404 → 410/,
    ]) {
      assert.match(check.stdout, line)
    }
    assert.match(check.stdout, /v1 has breaking changes: keep the old shape with "mext api bump v2"/)
    assert.match(check.stdout, /^mcp:$/m)
    assert.match(check.stdout, /MCP · CLI break/)

    const json = await mext(["api", "check", "--json"], dir)
    const body = JSON.parse(json.stdout)
    assert.equal(body.ok, false)
    assert.equal(body.counts.error, body.findings.filter((f: Finding) => f.level === "error").length)
    assert.ok(body.findings.some((f: Finding) => f.scope === "mcp" && f.path === "input.verbose" && f.level === "error"))

    const diff = await mext(["api", "diff"], dir)
    assert.equal(diff.code, 0)
    assert.match(diff.stdout, /^v1:$/m)

    const refused = await mext(["api", "snapshot"], dir)
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /breaking changes against the snapshots\. Not written; "mext api snapshot --force" accepts them/)
    const before = readFileSync(join(dir, "versions/_snapshot/v1.json"), "utf8")
    assert.equal(before, readFileSync(join(base, "versions/_snapshot/v1.json"), "utf8"))
  })

  test("warn 만 = exit 0, --strict = exit 1", async () => {
    const base = writeProject("warn-base", { "package.json": PACKAGE, "mext.config.ts": V1, "commands/ping.ts": PING })
    assert.equal((await mext(["api", "snapshot"], base)).code, 0)
    const dir = writeProject("warn", { "package.json": PACKAGE, "mext.config.ts": V1, "commands/ping.ts": PING.replace("z.object({ count: z.number().optional() })", "z.object({})") })
    cpSync(join(base, "versions"), join(dir, "versions"), { recursive: true })
    const check = await mext(["api", "check"], dir)
    assert.equal(check.code, 0, check.stdout)
    assert.match(check.stdout, /warn\s+ping\s+input\.count\s+field removed/)
    const strict = await mext(["api", "check", "--strict"], dir)
    assert.equal(strict.code, 1)
    assert.match(strict.stdout, /--strict: warnings fail the check/)
  })

  test("api 없음 = MCP 규칙만 (별칭 제거 = exit 1)", async () => {
    const files = { "package.json": PACKAGE, "mext.config.ts": "export default {}\n", "commands/tools/ping.ts": PING.replace(`readOnly: true,`, `readOnly: true,\n  aliases: ["p"],`) }
    const base = writeProject("mcp-only-base", files)
    const snap = await mext(["api", "snapshot"], base)
    assert.equal(snap.stdout, "Wrote versions/_snapshot/mcp.json\n", snap.stderr)
    assert.equal((await mext(["api", "check"], base)).code, 0)
    const dir = writeProject("mcp-only", { ...files, "commands/tools/ping.ts": PING })
    cpSync(join(base, "versions"), join(dir, "versions"), { recursive: true })
    const check = await mext(["api", "check"], dir)
    assert.equal(check.code, 1)
    assert.match(check.stdout, /error\s+tools\.ping\s+aliases removed: tools\.p/)
  })
})

describe("mext api bump", () => {
  test("깨진 명령어 목록 · 변환 파일 뼈대 (tsc 통과 · up = throw) · 굳힌 스냅샷 · 설정 변경 출력", async () => {
    const base = writeProject("bump-base", { "package.json": PACKAGE, "mext.config.ts": V1, "commands/users/get.ts": USERS_GET_V1, "commands/ping.ts": PING })
    assert.equal((await mext(["api", "snapshot"], base)).code, 0)
    const dir = writeProject("bump", { "package.json": PACKAGE, "mext.config.ts": V1, "commands/users/get.ts": USERS_GET_V2, "commands/ping.ts": PING })
    cpSync(join(base, "versions"), join(dir, "versions"), { recursive: true })

    assert.equal((await mext(["api", "bump", "v3"], dir)).code, 2)
    const dry = await mext(["api", "bump", "v2", "--dry-run"], dir)
    assert.equal(dry.code, 0, dry.stderr)
    assert.match(dry.stdout, /^Breaking changes in v1 against versions\/_snapshot\/v1\.json:$/m)
    assert.match(dry.stdout, /v1: \{ status: "deprecated", deprecatedAt: "\d{4}-\d{2}-\d{2}" \},\n {4}v2: \{ status: "current" \},/)
    assert.equal(existsSync(join(dir, "versions/v1")), false)
    assert.equal(existsSync(join(dir, "versions/_snapshot/v2.json")), false)

    const bump = await mext(["api", "bump", "v2"], dir)
    assert.equal(bump.code, 0, bump.stderr)
    assert.match(bump.stdout, /^Wrote versions\/v1\/users\/get\.ts$/m)
    assert.match(bump.stdout, /^Kept versions\/_snapshot\/v1\.json \(frozen v1 contract\)$/m)
    assert.match(bump.stdout, /^Wrote versions\/_snapshot\/v2\.json$/m)
    const skeleton = readFileSync(join(dir, "versions/v1/users/get.ts"), "utf8")
    // 같은 내용의 커밋된 파일 = npm run typecheck 대상 (tsc 통과)
    assert.equal(skeleton, readFileSync(join(root, "tests/fixtures/api-check/skeleton/users-get.ts"), "utf8"))
    const v2 = JSON.parse(readFileSync(join(dir, "versions/_snapshot/v2.json"), "utf8"))
    assert.ok(v2.paths["/v2/people/{id}"].get)
    assert.equal(v2.info.version, "v2")
    assert.equal(readFileSync(join(dir, "versions/_snapshot/v1.json"), "utf8"), readFileSync(join(base, "versions/_snapshot/v1.json"), "utf8"))

    const def = (await import(pathToFileURL(join(dir, "versions/v1/users/get.ts")).href)).default
    assert.throws(() => def.up({ id: "u1" }), /TODO: users\.get v1 input -> v2 input/)
    assert.throws(() => def.down({ id: "u1" }), /TODO: users\.get v2 output -> v1 output/)

    // 다시 bump = 이미 있는 파일은 건드리지 않는다
    assert.match((await mext(["api", "bump", "v2"], dir)).stdout, /^Kept versions\/v1\/users\/get\.ts \(exists\)$/m)

    // 설정을 바꾸면 뼈대로 만든 v1 문서 = 굳힌 v1 스냅샷 (MCP 의 깨짐은 사람이 --force 로 받아들인다).
    // 같은 프로세스의 mext.config.ts import 캐시를 피해 새 폴더로
    const bumped = join(tmp, "bumped")
    cpSync(dir, bumped, { recursive: true, filter: (from) => !from.endsWith("node_modules") })
    writeFileSync(join(bumped, "mext.config.ts"), V2)
    const forced = await mext(["api", "snapshot", "--force"], bumped)
    assert.equal(forced.code, 0, forced.stderr)
    assert.match(forced.stdout, /^Unchanged versions\/_snapshot\/v2\.json$/m)
    const check = await mext(["api", "check", "--json"], bumped)
    const body = JSON.parse(check.stdout)
    assert.deepEqual(body.findings.filter((f: Finding) => f.level !== "info"), [])
    assert.equal(check.code, 0)
  })
})

describe("시나리오 대조 (§8.3 check 4)", () => {
  test("없는 명령어 · 입력 불일치 = error, {{변수}} 자리 = 건너뜀", async () => {
    const dir = writeProject("scenarios", {
      "package.json": PACKAGE,
      "mext.config.ts": "export default {}\n",
      "commands/ping.ts": PING,
      "inspect/scenarios/a.json": `${JSON.stringify({
        name: "a",
        steps: [
          { call: "ping", input: { count: 1 } },
          { call: "ping", input: { count: "{{n}}" } },
          { call: "ping", input: { count: "many" } },
          { call: "pong" },
          { commands: { visible: ["ping"] } },
        ],
      })}\n`,
    })
    const registry = await loadRegistry(join(dir, "commands"))
    const findings = await scenarioFindings(dir, registry)
    assert.deepEqual(
      findings.map((f) => [f.level, f.command, f.path, f.message.split(":")[0]]),
      [
        ["error", "ping", "inspect/scenarios/a.json step 3", "input.count"],
        ["error", "pong", "inspect/scenarios/a.json step 4", "not a command"],
      ],
    )
  })

  test("examples/08-actions 의 inspect/scenarios = 문제 없음", async () => {
    const dir = join(root, "examples/08-actions")
    const registry = await loadRegistry(join(dir, "commands"))
    assert.deepEqual(await scenarioFindings(dir, registry), [])
  })
})

describe("deprecated 표시 (§6.2)", () => {
  const registry = createRegistry({
    commands: [
      {
        id: "users.get",
        command: defineCommand({
          description: "Get a user",
          input: z.object({ id: z.string() }),
          readOnly: true,
          deprecated: { replacement: "users.find", message: "Removed in 2027." },
          execute: ({ id }) => ({ id }),
        }),
      },
      { id: "users.find", command: defineCommand({ description: "Find a user", input: z.object({ id: z.string() }), readOnly: true, execute: ({ id }) => ({ id }) }) },
    ],
  })

  test("MCP 도구 설명 앞 · _meta deprecated", () => {
    const tools = dispatcherTools(registry, "command")
    const tool = tools.find((t) => t.name === "users.get")!
    assert.equal(tool.description, "Deprecated: use users.find. Removed in 2027. Get a user")
    assert.deepEqual((tool._meta!["dev.mext/command"] as { deprecated?: unknown }).deprecated, { replacement: "users.find", message: "Removed in 2027." })
    assert.equal(tools.find((t) => t.name === "users.find")!.description, "Find a user")
    assert.match(dispatcherTools(registry)[0]!.description, /- users\.get: Deprecated: use users\.find\. Removed in 2027\. Get a user/)
  })

  test("CLI help 표시 · 실행 시 stderr 경고 1줄 (stdout · exit code 불변)", async () => {
    const dir = writeProject("deprecated", {
      "package.json": PACKAGE,
      "mext.config.ts": "export default {}\n",
      "commands/users/get.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({
  description: "Get a user",
  input: z.object({ id: z.string() }),
  readOnly: true,
  deprecated: { replacement: "users.find" },
  execute: ({ id }) => ({ id }),
})
`,
      "commands/users/find.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "Find a user", input: z.object({ id: z.string() }), readOnly: true, execute: ({ id }) => ({ id }) })
`,
    })
    const list = await mext(["run", "users", "--help"], dir)
    assert.match(list.stdout, /get\s+Deprecated: use users\.find\. Get a user/)
    const help = await mext(["run", "users", "get", "--help"], dir)
    assert.match(help.stdout, /^Deprecated: use users\.find\. Get a user$/m)
    const run = await mext(["run", "users", "get", "--id", "u1", "--json"], dir)
    assert.equal(run.code, 0, run.stderr)
    assert.equal(run.stderr, "warning: users.get is deprecated; use users.find.\n")
    assert.deepEqual(JSON.parse(run.stdout), { id: "u1" })
  })
})
