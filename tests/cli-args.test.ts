import { test } from "node:test"
import assert from "node:assert/strict"
import { z } from "zod"
import {
  analyzeInput,
  assertCliConvertible,
  createRegistry,
  defineCommand,
  invoke,
  isMextError,
  localPrincipal,
  MextBuildError,
  parseArgs,
  renderCommandHelp,
  startMcpHttpServer,
  type InputSchema,
  type RegisteredCommand,
} from "@obov/mext"

function entryOf<I extends InputSchema>(input: I, extra: { positional?: string[] } = {}): RegisteredCommand {
  const command = defineCommand({ description: "test", input, positional: extra.positional as never, execute: () => null })
  return createRegistry({ commands: [{ id: "t.cmd", command }] }).commands.get("t.cmd")!
}

const parse = async (entry: RegisteredCommand, argv: string[], stdin = "") =>
  (await parseArgs(entry, argv, { readStdin: async () => stdin })).input

async function parseError(entry: RegisteredCommand, argv: string[]): Promise<{ code: string; message: string }> {
  try {
    await parseArgs(entry, argv)
  } catch (error) {
    assert.ok(isMextError(error, "INVALID_ARGUMENT"), String(error))
    return { code: error.details.issues[0]!.code, message: error.message }
  }
  return assert.fail("INVALID_ARGUMENT 가 나지 않음")
}

const scalars = entryOf(
  z.object({
    name: z.string(),
    count: z.number().optional(),
    ratio: z.number().default(1),
    force: z.boolean().optional(),
    mode: z.enum(["fast", "slow"]).optional(),
    level: z.union([z.literal(1), z.literal(2), z.literal("max")]).optional(),
    userId: z.string().optional(),
  }),
)

test("z.string · z.number: --name <v> · --name=<v>, 숫자는 스키마 모양으로 변환", async () => {
  assert.deepEqual(await parse(scalars, ["--name", "ada", "--count=3", "--ratio", "-0.5"]), {
    name: "ada",
    count: 3,
    ratio: -0.5,
  })
})

test("숫자가 아닌 문자열은 그대로 두고 Zod 가 판단", async () => {
  assert.deepEqual(await parse(scalars, ["--count", "abc"]), { count: "abc" })
  assert.deepEqual(await parse(scalars, ["--count="]), { count: "" })
})

test("z.boolean: --x · --x=true|false · --no-x", async () => {
  assert.deepEqual(await parse(scalars, ["--force"]), { force: true })
  assert.deepEqual(await parse(scalars, ["--force=false"]), { force: false })
  assert.deepEqual(await parse(scalars, ["--force=true"]), { force: true })
  assert.deepEqual(await parse(scalars, ["--no-force"]), { force: false })
  assert.deepEqual(await parse(scalars, ["--force=maybe"]), { force: "maybe" })
})

test("--no- 는 boolean 만", async () => {
  assert.equal((await parseError(scalars, ["--no-name"])).code, "unknown_flag")
  assert.equal((await parseError(scalars, ["--no-force=true"])).code, "unexpected_value")
})

test("boolean 은 다음 토큰을 값으로 삼키지 않는다", async () => {
  assert.equal((await parseError(scalars, ["--force", "true"])).code, "unexpected_argument")
})

test("z.enum · 리터럴 union: --x <a|b>, 숫자 리터럴은 숫자로", async () => {
  assert.deepEqual(await parse(scalars, ["--mode", "slow", "--level", "2"]), { mode: "slow", level: 2 })
  assert.deepEqual(await parse(scalars, ["--level", "max"]), { level: "max" })
  assert.deepEqual(await parse(scalars, ["--mode", "other"]), { mode: "other" })
})

test("camelCase 키 ↔ --kebab-case, camelCase 플래그는 모르는 플래그 + 제안", async () => {
  assert.deepEqual(await parse(scalars, ["--user-id", "u1"]), { userId: "u1" })
  const e = await parseError(scalars, ["--userId", "u1"])
  assert.equal(e.code, "unknown_flag")
  assert.match(e.message, /Did you mean --user-id\?/)
})

test("모르는 플래그 · short 플래그는 항상 오류", async () => {
  assert.equal((await parseError(scalars, ["--nope"])).code, "unknown_flag")
  assert.equal((await parseError(scalars, ["-n", "x"])).code, "unknown_flag")
})

test("값 누락 · 같은 플래그 반복 (배열 아님) = 오류", async () => {
  assert.equal((await parseError(scalars, ["--name"])).code, "missing_value")
  assert.equal((await parseError(scalars, ["--name", "--force"])).code, "missing_value")
  assert.equal((await parseError(scalars, ["--name", "a", "--name", "b"])).code, "duplicate_flag")
})

test("--name=--x 처럼 = 뒤 값은 그대로", async () => {
  assert.deepEqual(await parse(scalars, ["--name=--x"]), { name: "--x" })
})

const arrays = entryOf(
  z.object({ tag: z.array(z.string()).optional(), n: z.array(z.number()).optional(), flag: z.array(z.boolean()).optional() }),
)

test("z.array(원시 타입): 플래그 반복, 원소도 스키마 모양으로 변환", async () => {
  assert.deepEqual(await parse(arrays, ["--tag", "a", "--tag", "b", "--n", "1", "--n=2"]), { tag: ["a", "b"], n: [1, 2] })
  assert.deepEqual(await parse(arrays, ["--tag", "only"]), { tag: ["only"] })
  assert.deepEqual(await parse(arrays, ["--flag", "--no-flag", "--flag=true"]), { flag: [true, false, true] })
})

const objects = entryOf(
  z.object({
    filter: z.object({ status: z.enum(["active", "disabled"]), minAge: z.number().optional(), admin: z.boolean().optional() }).optional(),
    deep: z.object({ a: z.object({ b: z.string() }) }).optional(),
    either: z.union([z.string(), z.number()]).optional(),
    labels: z.record(z.string(), z.string()).optional(),
    pairs: z.array(z.object({ k: z.string() })).optional(),
  }),
)

test("z.object 1단: 점 플래그", async () => {
  assert.deepEqual(await parse(objects, ["--filter.status", "active", "--filter.min-age", "30", "--filter.admin"]), {
    filter: { status: "active", minAge: 30, admin: true },
  })
  assert.deepEqual(await parse(objects, ["--no-filter.admin"]), { filter: { admin: false } })
})

test("z.object 1단: JSON 문자열", async () => {
  assert.deepEqual(await parse(objects, ["--filter", '{"status":"active"}']), { filter: { status: "active" } })
})

test("점 플래그와 JSON 문자열을 섞으면 오류 · 모르는 하위 키 오류", async () => {
  assert.equal((await parseError(objects, ["--filter", "{}", "--filter.status", "active"])).code, "conflict")
  assert.equal((await parseError(objects, ["--filter.status", "active", "--filter", "{}"])).code, "conflict")
  assert.equal((await parseError(objects, ["--filter.nope", "x"])).code, "unknown_flag")
})

test("2단 이상 · union · record · 객체 배열 = JSON 문자열 (점 플래그 없음)", async () => {
  assert.deepEqual(await parse(objects, ["--deep", '{"a":{"b":"x"}}']), { deep: { a: { b: "x" } } })
  assert.equal((await parseError(objects, ["--deep.a", "{}"])).code, "unknown_flag")
  assert.deepEqual(await parse(objects, ["--either", "5"]), { either: 5 })
  assert.deepEqual(await parse(objects, ["--either", '"five"']), { either: "five" })
  assert.deepEqual(await parse(objects, ["--labels", '{"env":"prod"}']), { labels: { env: "prod" } })
  assert.deepEqual(await parse(objects, ["--pairs", '[{"k":"v"}]']), { pairs: [{ k: "v" }] })
})

test("JSON 문자열이 JSON 이 아니면 INVALID_ARGUMENT", async () => {
  assert.equal((await parseError(objects, ["--labels", "env=prod"])).code, "invalid_json")
})

test("입력 전체: --input-json · stdin (-), 개별 플래그가 덮어쓰고 점 플래그는 병합", async () => {
  assert.deepEqual(await parse(scalars, ["--input-json", '{"name":"ada","count":1}']), { name: "ada", count: 1 })
  assert.deepEqual(await parse(scalars, ["-"], '{"name":"stdin"}'), { name: "stdin" })
  assert.deepEqual(await parse(scalars, ["--input-json", "-"], '{"name":"stdin"}'), { name: "stdin" })
  assert.deepEqual(await parse(scalars, ["--input-json", '{"name":"ada","count":1}', "--count", "2"]), {
    name: "ada",
    count: 2,
  })
  assert.deepEqual(await parse(objects, ["--input-json", '{"filter":{"status":"active"}}', "--filter.min-age", "3"]), {
    filter: { status: "active", minAge: 3 },
  })
  assert.equal((await parseError(scalars, ["--input-json", "{"])).code, "invalid_json")
  assert.equal((await parseError(scalars, ["--input-json", "{}", "-"])).code, "duplicate_input")
})

test("입력 전체는 JSON 객체가 아니어도 그대로 (검증은 Zod)", async () => {
  assert.deepEqual(await parse(scalars, ["--input-json", "[1]"]), [1])
})

const positional = entryOf(z.object({ id: z.string(), count: z.number().optional(), files: z.array(z.string()).optional() }), {
  positional: ["id", "count", "files"],
})

test("positional: defineCommand 순서, 마지막 배열은 가변, 플래그와 혼용", async () => {
  assert.deepEqual(await parse(positional, ["usr_1"]), { id: "usr_1" })
  assert.deepEqual(await parse(positional, ["usr_1", "3", "a", "b"]), { id: "usr_1", count: 3, files: ["a", "b"] })
  assert.deepEqual(await parse(positional, ["--count", "2", "usr_1"]), { count: 2, id: "usr_1" })
  assert.equal((await parseError(positional, ["--id", "a", "b"])).code, "duplicate_flag")
})

test("positional 이 없으면 남는 인자는 오류 · -- 뒤는 positional", async () => {
  assert.equal((await parseError(scalars, ["extra"])).code, "unexpected_argument")
  assert.deepEqual(await parse(positional, ["--", "--literal"]), { id: "--literal" })
  assert.deepEqual(await parse(positional, ["-5"]), { id: "-5" })
})

test("CLI 예약 플래그 --json · --yes · --help · -h", async () => {
  const parsed = await parseArgs(scalars, ["--name", "a", "--json", "--yes", "-h"])
  assert.deepEqual(parsed, { input: { name: "a" }, json: true, yes: true, help: true })
  assert.equal((await parseError(scalars, ["--json=1"])).code, "unexpected_value")
})

test("필드 분석: 설명 · 기본값 · 필수는 JSON Schema 에서", () => {
  const input = z.object({ limit: z.number().default(10).describe("Max rows"), id: z.string() })
  const { spec, problems } = analyzeInput(input, z.toJSONSchema(input, { io: "input" }) as Record<string, unknown>)
  assert.deepEqual(problems, [])
  const limit = spec.fields.find((f) => f.key === "limit")!
  assert.deepEqual([limit.description, limit.hasDefault, limit.default, limit.required], ["Max rows", true, 10, false])
  assert.equal(spec.fields.find((f) => f.key === "id")!.required, true)
})

async function cliIssues(input: InputSchema): Promise<string[]> {
  const command = defineCommand({ description: "x", input, execute: () => null })
  const registry = createRegistry({ commands: [{ id: "x", command, file: "x.ts" }] })
  try {
    assertCliConvertible(registry)
  } catch (error) {
    assert.ok(error instanceof MextBuildError)
    assert.ok(error.issues.every((i) => i.code === "CLI_UNCONVERTIBLE" && i.id === "x" && i.file === "x.ts"))
    return error.issues.map((i) => i.message)
  }
  return []
}

test("z.unknown · z.any = JSON 문자열 플래그 (빌드 오류 아님). 값 전체가 JSON, help = <json>", async () => {
  const input = z.object({ value: z.unknown(), other: z.any().optional(), ok: z.string().optional() })
  assert.deepEqual(await cliIssues(input), [])
  const entry = entryOf(input)
  assert.deepEqual(await parse(entry, ["--value", '{"a":[1,null]}', "--other", "42"]), { value: { a: [1, null] }, other: 42 })
  assert.deepEqual(await parse(entry, ["--value", '"text"', "--other=true"]), { value: "text", other: true })
  assert.deepEqual(await parse(entry, ["--value", "null"]), { value: null })
  const bad = await parseError(entry, ["--value", "text"])
  assert.equal(bad.code, "invalid_json")
  assert.match(bad.message, /--value: value is not valid JSON/)
  const help = renderCommandHelp(entry, { prog: "mext run" })
  assert.match(help, /--value <json>\s+\(required\)/)
  assert.match(help, /--other <json>/)
})

test("z.unknown 필드: mext run (로컬 invoke) 결과 = MCP structuredContent", async () => {
  const command = defineCommand({
    description: "Echo",
    input: z.object({ value: z.unknown() }),
    readOnly: true,
    execute: ({ value }) => ({ value }),
  })
  const registry = createRegistry({ commands: [{ id: "echo", command }] })
  const entry = registry.commands.get("echo")!
  const value = { nested: { list: [1, "two", false] } }
  const local = (await invoke(registry, "echo", await parse(entry, ["--value", JSON.stringify(value)]), { principal: localPrincipal() })).value
  assert.deepEqual(local, { value })
  const server = await startMcpHttpServer({ registry, server: { port: 0 } })
  try {
    const res = await fetch(server.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "execute", "Mcp-Param-Command": "echo" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "execute",
          arguments: { command: "echo", args: { value } },
          _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
        },
      }),
    })
    const body = (await res.json()) as { result: { structuredContent: unknown } }
    assert.deepEqual(body.result.structuredContent, local)
  } finally {
    await server.close()
  }
})

test("변환 불가 타입 (never) = 빌드 오류 CLI_UNCONVERTIBLE", async () => {
  const issues = await cliIssues(z.object({ value: z.never(), ok: z.string() }))
  assert.equal(issues.length, 1)
  assert.match(issues[0]!, /"value": z\.never\(\) is not convertible/)
})

test("함수 타입 = 빌드 오류 (Registry 의 SCHEMA_UNREPRESENTABLE · CLI 분석 모두)", () => {
  const input = z.object({ fn: z.function() as unknown as z.ZodString })
  assert.match(analyzeInput(input, undefined).problems[0]!, /z\.function\(\) is not convertible/)
  const command = defineCommand({ description: "x", input, execute: () => null })
  assert.throws(
    () => createRegistry({ commands: [{ id: "x", command }] }),
    (e: unknown) => e instanceof MextBuildError && e.issues[0]!.code === "SCHEMA_UNREPRESENTABLE",
  )
})

test("JSON 안의 any 는 허용 (record 값 · 2단 객체)", async () => {
  assert.deepEqual(await cliIssues(z.object({ meta: z.record(z.string(), z.any()), deep: z.object({ a: z.any() }) })), [])
})

test("예약 플래그 · 플래그 충돌 · 플래그로 쓸 수 없는 키 = 빌드 오류", async () => {
  assert.match((await cliIssues(z.object({ json: z.boolean() })))[0]!, /--json is reserved/)
  assert.match((await cliIssues(z.object({ inputJson: z.string() })))[0]!, /--input-json is reserved/)
  assert.match((await cliIssues(z.object({ userId: z.string(), "user-id": z.string() })))[0]!, /collides/)
  assert.match((await cliIssues(z.object({ "a.b": z.string() })))[0]!, /cannot be a CLI flag/)
  assert.match((await cliIssues(z.object({ cache: z.boolean(), noCache: z.string() })))[0]!, /negation of --cache/)
})
