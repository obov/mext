import { test } from "node:test"
import assert from "node:assert/strict"
import { z } from "zod"
import {
  ANONYMOUS,
  createRegistry,
  defineCommand,
  invoke,
  isMextError,
  localPrincipal,
  MextError,
  unauthenticated,
  type MextErrorCode,
  type Principal,
  type ProgressUpdate,
} from "@obov/mext"

const getUser = defineCommand({
  description: "Get a user by ID",
  input: z.object({ id: z.string(), filter: z.object({ status: z.enum(["active", "disabled"]) }).optional() }),
  readOnly: true,
  examples: [{ id: "usr_123" }],
  aliases: ["fetch"],
  execute: ({ id }) => ({ id, name: "Ada" }),
})

const deleteUser = defineCommand({
  description: "Delete a user",
  input: z.object({ id: z.string() }),
  destructive: true,
  scopes: ["users:write"],
  execute: ({ id }) => ({ deleted: id }),
})

const renameUser = defineCommand({
  description: "Rename a user",
  input: z.object({ id: z.string(), name: z.string().min(1) }),
  execute: ({ id, name }) => ({ id, name }),
})

const slow = defineCommand({
  description: "Report progress and ask",
  input: z.object({}),
  readOnly: true,
  async execute(_input, ctx) {
    ctx.progress({ progress: 1, total: 2, message: "half" })
    const ok = await ctx.ask({ kind: "confirm", message: "Continue?" })
    const extra = await ctx.ask({ kind: "input", message: "Name?", schema: z.object({ name: z.string() }) })
    return { ok, name: extra.name, principal: ctx.principal.id, aborted: ctx.signal.aborted }
  },
})

const registry = createRegistry({
  commands: [
    { id: "users.get", command: getUser },
    { id: "users.delete", command: deleteUser },
    { id: "users.rename", command: renameUser },
    { id: "jobs.slow", command: slow },
  ],
})

const token = (scopes: string[]): Principal => ({ id: "user_1", kind: "token", scopes })

async function mextError<C extends MextErrorCode>(code: C, run: () => Promise<unknown>): Promise<MextError<C>> {
  try {
    await run()
  } catch (error) {
    assert.ok(isMextError(error, code), `${code} 기대, 실제 ${String(error)}`)
    return error
  }
  assert.fail(`${code} 가 나지 않음`)
}

test("유효한 호출은 핸들러 반환값과 정식 ID", async () => {
  const result = await invoke(registry, "users.get", { id: "usr_123" }, { principal: ANONYMOUS })
  assert.deepEqual(result, { command: "users.get", value: { id: "usr_123", name: "Ada" } })
})

test("별칭 호출도 응답은 정식 ID", async () => {
  const result = await invoke(registry, "users.fetch", { id: "usr_1" }, { principal: ANONYMOUS })
  assert.equal(result.command, "users.get")
})

test("필수 필드 누락 = INVALID_ARGUMENT + missing_fields · expected_schema · examples", async () => {
  const error = await mextError("INVALID_ARGUMENT", () => invoke(registry, "users.get", {}, { principal: ANONYMOUS }))
  assert.deepEqual(error.details.missing_fields, ["id"])
  assert.equal(error.details.command, "users.get")
  assert.deepEqual(error.details.examples, [{ id: "usr_123" }])
  assert.equal(error.details.expected_schema.$schema, "https://json-schema.org/draft/2020-12/schema")
  assert.deepEqual(error.details.expected_schema.required, ["id"])
  const json = error.toJSON()
  assert.equal(json.code, "INVALID_ARGUMENT")
  assert.deepEqual(json.missing_fields, ["id"])
})

test("입력 없음 (undefined) = 빈 객체로 검증", async () => {
  const error = await mextError("INVALID_ARGUMENT", () =>
    invoke(registry, "users.rename", undefined, { principal: localPrincipal("tester") }),
  )
  assert.deepEqual(error.details.missing_fields, ["id", "name"])
})

test("있지만 잘못된 필드는 missing_fields 가 아니라 issues", async () => {
  const error = await mextError("INVALID_ARGUMENT", () =>
    invoke(registry, "users.get", { id: 5, filter: { status: "gone" } }, { principal: ANONYMOUS }),
  )
  assert.deepEqual(error.details.missing_fields, [])
  assert.deepEqual(
    error.details.issues.map((i) => i.path),
    ["id", "filter.status"],
  )
})

test("중첩 필수 필드 누락은 점 경로", async () => {
  const nested = createRegistry({
    commands: [
      {
        id: "orders.find",
        command: defineCommand({
          description: "Find orders",
          input: z.object({ filter: z.object({ status: z.string() }) }),
          readOnly: true,
          execute: () => [],
        }),
      },
    ],
  })
  const error = await mextError("INVALID_ARGUMENT", () =>
    invoke(nested, "orders.find", { filter: {} }, { principal: ANONYMOUS }),
  )
  assert.deepEqual(error.details.missing_fields, ["filter.status"])
})

test("오타 ID = UNKNOWN_COMMAND + suggested · usage", async () => {
  const error = await mextError("UNKNOWN_COMMAND", () => invoke(registry, "users.gett", {}, { principal: ANONYMOUS }))
  assert.equal(error.details.command, "users.gett")
  assert.equal(error.details.suggested[0], "users.get")
  assert.equal(error.details.usage, "help users")
})

test("별칭 오타의 suggested 는 정식 ID", async () => {
  const error = await mextError("UNKNOWN_COMMAND", () => invoke(registry, "users.fetsh", {}, { principal: ANONYMOUS }))
  assert.deepEqual(error.details.suggested, ["users.get"])
})

test("유사 ID 가 없으면 suggested 비어 있고 usage = help", async () => {
  const error = await mextError("UNKNOWN_COMMAND", () => invoke(registry, "billing", {}, { principal: ANONYMOUS }))
  assert.deepEqual(error.details.suggested, [])
  assert.equal(error.details.usage, "help")
})

test("anonymous = readOnly 명령어만 (PERMISSION_DENIED reason anonymous)", async () => {
  const error = await mextError("PERMISSION_DENIED", () =>
    invoke(registry, "users.rename", { id: "u", name: "x" }, { principal: ANONYMOUS }),
  )
  assert.equal(error.details.reason, "anonymous")
  assert.deepEqual(error.details.held_scopes, [])
})

test("scopes 부족 = PERMISSION_DENIED + 필요 · 보유 scopes", async () => {
  const error = await mextError("PERMISSION_DENIED", () =>
    invoke(registry, "users.delete", { id: "u" }, { principal: token(["users:read"]) }),
  )
  assert.equal(error.details.reason, "scope")
  assert.deepEqual(error.details.required_scopes, ["users:write"])
  assert.deepEqual(error.details.held_scopes, ["users:read"])
})

test("scopes 보유 · \"*\" · 로컬 주체는 실행", async () => {
  const opts = (principal: Principal) => ({ principal })
  assert.deepEqual((await invoke(registry, "users.delete", { id: "u" }, opts(token(["users:write"])))).value, {
    deleted: "u",
  })
  assert.deepEqual((await invoke(registry, "users.delete", { id: "u" }, opts(token(["*"])))).value, { deleted: "u" })
  assert.deepEqual((await invoke(registry, "users.delete", { id: "u" }, opts(localPrincipal("obov")))).value, {
    deleted: "u",
  })
  assert.deepEqual(localPrincipal("obov"), { id: "local:obov", kind: "local", scopes: ["*"] })
})

test("readOnly 전용 호출 (split query) 에서 쓰기 명령어 = PERMISSION_DENIED reason read_only", async () => {
  const error = await mextError("PERMISSION_DENIED", () =>
    invoke(registry, "users.delete", { id: "u" }, { principal: localPrincipal("obov"), readOnly: true }),
  )
  assert.equal(error.details.reason, "read_only")
  await invoke(registry, "users.get", { id: "u" }, { principal: ANONYMOUS, readOnly: true })
})

test("권한 검사가 입력 검증보다 먼저", async () => {
  await mextError("PERMISSION_DENIED", () => invoke(registry, "users.delete", {}, { principal: ANONYMOUS }))
})

test("ctx: principal · signal · progress · ask 는 주입한 구현을 사용", async () => {
  const updates: ProgressUpdate[] = []
  const asked: string[] = []
  const result = await invoke(registry, "jobs.slow", {}, {
    principal: token([]),
    progress: (u) => updates.push(u),
    ask: async (request) => {
      asked.push(`${request.command}:${request.kind}`)
      if (request.kind === "confirm") return true
      assert.deepEqual(request.requestedSchema.required, ["name"])
      return { name: "Ada" }
    },
  })
  assert.deepEqual(result.value, { ok: true, name: "Ada", principal: "user_1", aborted: false })
  assert.deepEqual(updates, [{ progress: 1, total: 2, message: "half" }])
  assert.deepEqual(asked, ["jobs.slow:confirm", "jobs.slow:input"])
})

test("ask 미주입 = INPUT_UNAVAILABLE", async () => {
  await mextError("INPUT_UNAVAILABLE", () => invoke(registry, "jobs.slow", {}, { principal: ANONYMOUS }))
})

test("ask 응답이 schema 에 맞지 않으면 INVALID_ARGUMENT", async () => {
  const error = await mextError("INVALID_ARGUMENT", () =>
    invoke(registry, "jobs.slow", {}, { principal: ANONYMOUS, ask: async (r) => (r.kind === "confirm" ? true : {}) }),
  )
  assert.deepEqual(error.details.missing_fields, ["name"])
})

test("이미 abort 된 signal 이면 핸들러를 실행하지 않음", async () => {
  const controller = new AbortController()
  controller.abort(new Error("cancelled"))
  await assert.rejects(
    invoke(registry, "users.get", { id: "u" }, { principal: ANONYMOUS, signal: controller.signal }),
    /cancelled/,
  )
})

test("UNAUTHENTICATED 는 어댑터 auth 단계용 생성 함수", () => {
  const error = unauthenticated("invalid_token")
  assert.ok(isMextError(error, "UNAUTHENTICATED"))
  assert.deepEqual(error.toJSON(), { code: "UNAUTHENTICATED", message: "Invalid authentication token.", reason: "invalid_token" })
})

test("defineCommand: input 은 최상위 z.object · positional 은 input 키", () => {
  assert.throws(
    () => defineCommand({ description: "x", input: z.string() as never, execute: () => null }),
    /top-level z\.object/,
  )
  assert.throws(
    () =>
      defineCommand({
        description: "x",
        input: z.object({ id: z.string() }),
        positional: ["nope" as "id"],
        execute: () => null,
      }),
    /positional "nope"/,
  )
  assert.throws(() => defineCommand({ description: " ", input: z.object({}), execute: () => null }), /description/)
})
