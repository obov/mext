import { afterEach, beforeEach, describe, test } from "node:test"
import assert from "node:assert/strict"
import { z } from "zod"
import { createMcpFetchHandler, createRegistry, defineCommand, image, withContent, type McpHttpOptions, type Principal } from "@obov/mext"
import { CallError, createClient, isCallError, type ClientSchemas } from "@obov/mext/client"
import { missingFields, validateValue } from "../packages/mext/src/client/validate.ts"

// 타입 client HTTP 모드 · 런타임 검사 (specs/http.md §11): 서버 = createMcpFetchHandler (api 설정), fetch 주입.
// 검증 = 반환값 · CallError · 서버가 받은 요청 · 개발 모드 경고 횟수

const human: Principal = { id: "u1", kind: "token", scopes: ["*"], actor: { kind: "human", id: "u1" } }

const commands = {
  "users.get": defineCommand({
    description: "Get a user",
    input: z.object({ id: z.string() }),
    output: z.object({ id: z.string(), name: z.string() }),
    readOnly: true,
    execute: ({ id }) => ({ id, name: "Ada" }),
  }),
  "users.raw": defineCommand({
    description: "Returns whatever was asked (no server output schema)",
    input: z.object({ name: z.unknown() }),
    readOnly: true,
    execute: ({ name }) => ({ id: "u1", name }),
  }),
  "posts.publish": defineCommand({
    description: "Publish a post",
    input: z.object({ id: z.string() }),
    needsApproval: true,
    execute: ({ id }) => ({ published: id }),
  }),
  "ask.form": defineCommand({
    description: "Two form asks",
    input: z.object({ n: z.number() }),
    async execute({ n }, ctx) {
      const a = await ctx.ask({ kind: "input", message: "First?", schema: z.object({ a: z.string() }) })
      const b = await ctx.ask({ kind: "input", message: "Second?", schema: z.object({ b: z.string() }) })
      return { n, a: a.a, b: b.b }
    },
  }),
  "ask.loop": defineCommand({
    description: "Asks forever",
    input: z.object({}),
    async execute(_input, ctx) {
      for (let i = 0; ; i++) await ctx.ask({ kind: "input", message: `Round ${i}?`, schema: z.object({ v: z.string() }) })
    },
  }),
  "jobs.run": defineCommand({
    description: "Long job with progress",
    input: z.object({ steps: z.number() }),
    task: true,
    async execute({ steps }, ctx) {
      for (let i = 1; i <= steps; i++) ctx.progress({ progress: i, total: steps, message: `step ${i}` })
      return { done: steps }
    },
  }),
  "media.shot": defineCommand({
    description: "Value with an image",
    input: z.object({}),
    readOnly: true,
    execute: () => withContent({ ok: true }, [image("aGVsbG8=", "image/png")]),
  }),
  "users.find": defineCommand({
    description: "Find users",
    input: z.object({ q: z.string().min(1) }),
    readOnly: true,
    deprecated: true,
    http: { method: "GET", path: "/users" },
    execute: ({ q }) => [{ id: q }],
  }),
}

const registry = createRegistry({ commands: Object.entries(commands).map(([id, command]) => ({ id, command })) })

const BASE = "http://127.0.0.1:3100"

interface Sent {
  url: string
  method: string
  headers: Headers
  body: unknown
}

function server(options: Partial<McpHttpOptions> = {}) {
  const handler = createMcpFetchHandler({
    registry,
    auth: () => human,
    api: { versions: { v0: { status: "retired" }, v1: { status: "deprecated", deprecatedAt: "2026-06-01", sunset: "2027-01-01" }, v2: { status: "current" } } },
    ...options,
  })
  const sent: Sent[] = []
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const text = request.method === "GET" ? "" : await request.clone().text()
    sent.push({ url: request.url, method: request.method, headers: request.headers, body: text === "" ? undefined : JSON.parse(text) })
    return handler.fetch(request)
  }) as typeof globalThis.fetch
  return { fetch, sent }
}

/** console.warn 기록 (개발 모드 경고 횟수) */
const warnings: string[] = []
const originalWarn = console.warn
beforeEach(() => {
  warnings.length = 0
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "))
  }
})
afterEach(() => {
  console.warn = originalWarn
})

describe("HTTP 모드 호출 (§11)", () => {
  test("version 있음 = POST {url}/<version>/actions/<id> · Mext-Request · Mext-Client · token", async () => {
    const { fetch, sent } = server()
    const client = createClient({ url: `${BASE}/`, version: "v2", fetch, token: "t1", clientInfo: { name: "studio", version: "1.2.3" } })
    assert.equal(client.version, "v2")
    assert.deepEqual(await client.call("users.get", { id: "u9" }), { id: "u9", name: "Ada" })
    assert.equal(sent.length, 1)
    assert.equal(sent[0]!.url, `${BASE}/v2/actions/users.get`)
    assert.equal(sent[0]!.method, "POST")
    assert.deepEqual(sent[0]!.body, { id: "u9" })
    assert.equal(sent[0]!.headers.get("mext-request"), "1")
    assert.equal(sent[0]!.headers.get("mext-client"), "studio/1.2.3")
    assert.equal(sent[0]!.headers.get("authorization"), "Bearer t1")
    assert.equal(sent[0]!.headers.get("accept"), "application/json")
  })

  test("http.path 명령어도 기본 경로 (경로 표 불필요). safeCall = 오류 값", async () => {
    const { fetch, sent } = server()
    const client = createClient({ url: BASE, version: "v2", fetch })
    assert.deepEqual(await client.call("users.find", { q: "a" }), [{ id: "a" }])
    assert.equal(sent[0]!.url, `${BASE}/v2/actions/users.find`)
    const missing = await client.safeCall("nope.cmd" as never, {} as never)
    assert.equal(missing.ok, false)
    assert.ok(!missing.ok && missing.error.status === 404)
  })

  test("오류 본문 → CallError (code · details · status). 410 = API_VERSION_RETIRED", async () => {
    const { fetch } = server()
    const bad = await createClient({ url: BASE, version: "v2", fetch, validate: false })
      .call("users.get", {} as never)
      .catch((e: unknown) => e)
    assert.ok(isCallError(bad, "INVALID_ARGUMENT"))
    assert.equal(bad.status, 400)
    assert.deepEqual(bad.details.missing_fields, ["id"])
    assert.equal(bad.details.source, undefined)
    const retired = await createClient({ url: BASE, version: "v0", fetch })
      .call("users.get", { id: "u1" })
      .catch((e: unknown) => e)
    assert.ok(isCallError(retired, "API_VERSION_RETIRED"))
    assert.equal(retired.status, 410)
    assert.equal(retired.details.current, "v2")
  })

  test("fetch 실패 = CallError REMOTE_ERROR (cause 원래 예외), 취소 = signal.reason", async () => {
    const down = new TypeError("fetch failed")
    const fetch = (async () => {
      throw down
    }) as typeof globalThis.fetch
    const client = createClient({ url: BASE, version: "v2", fetch })
    const failed = await client.call("users.get", { id: "u1" }).catch((e: unknown) => e)
    assert.ok(isCallError(failed, "REMOTE_ERROR"))
    assert.equal(failed.cause, down)
    assert.ok(isCallError(await client.commands().catch((e: unknown) => e), "REMOTE_ERROR"))
    const controller = new AbortController()
    const reason = new Error("stop")
    controller.abort(reason)
    assert.equal(await client.call("users.get", { id: "u1" }, { signal: controller.signal }).catch((e: unknown) => e), reason)
  })

  test("입력 요청 428 → onInput → 재시도 (Mext-Input-Responses · Mext-Input-State)", async () => {
    const { fetch, sent } = server()
    const client = createClient({ url: BASE, version: "v2", fetch })
    const asked: string[] = []
    const value = await client.call(
      "ask.form",
      { n: 1 },
      {
        onInput: (request) => {
          asked.push(`${request.kind}:${request.message}:${request.command}`)
          return { action: "accept", content: request.message === "First?" ? { a: "A" } : { b: "B" } }
        },
      },
    )
    assert.deepEqual(value, { n: 1, a: "A", b: "B" })
    assert.deepEqual(asked, ["form:First?:ask.form", "form:Second?:ask.form"])
    assert.equal(sent.length, 3)
    assert.equal(sent[0]!.headers.get("mext-input-responses"), null)
    assert.ok(sent[1]!.headers.get("mext-input-responses"))
    assert.ok(sent[2]!.headers.get("mext-input-state"))
  })

  test("onInput 없음 = INPUT_UNAVAILABLE, 라운드 상한 8 = REMOTE_ERROR", async () => {
    const { fetch, sent } = server()
    const client = createClient({ url: BASE, version: "v2", fetch })
    const none = await client.call("ask.form", { n: 1 }).catch((e: unknown) => e)
    assert.ok(isCallError(none, "INPUT_UNAVAILABLE"))
    sent.length = 0
    const loop = await client.call("ask.loop", {}, { onInput: () => ({ action: "accept", content: { v: "x" } }) }).catch((e: unknown) => e)
    assert.ok(isCallError(loop, "REMOTE_ERROR"))
    assert.match(loop.message, /more than 8 input request rounds/)
    assert.equal(sent.length, 9)
  })

  test("confirmed: true = Mext-Approval: confirmed + confirm 입력 요청 자동 승인. 없음 = onInput", async () => {
    const { fetch, sent } = server()
    const client = createClient({ url: BASE, version: "v2", fetch })
    assert.deepEqual(await client.call("posts.publish", { id: "p1" }, { confirmed: true }), { published: "p1" })
    assert.equal(sent[0]!.headers.get("mext-approval"), "confirmed")
    const declined = await client.call("posts.publish", { id: "p1" }, { onInput: () => false }).catch((e: unknown) => e)
    assert.ok(isCallError(declined, "INPUT_DECLINED"))
    assert.equal(declined.status, 409)
    const client2 = server({ approval: { surfaces: { http: "client" } } })
    const unconfirmed = await createClient({ url: BASE, version: "v2", fetch: client2.fetch })
      .call("posts.publish", { id: "p1" })
      .catch((e: unknown) => e)
    assert.ok(isCallError(unconfirmed, "APPROVAL_REQUIRED"))
    assert.equal(unconfirmed.status, 428)
  })

  test("onProgress = SSE (Accept: text/event-stream), task 명령어도 동기 결과", async () => {
    const { fetch, sent } = server()
    const client = createClient({ url: BASE, version: "v2", fetch })
    const progress: string[] = []
    let tasks = 0
    const value = await client.call(
      "jobs.run",
      { steps: 3 },
      {
        onProgress: (p) => progress.push(`${p.progress}/${p.total} ${p.message}`),
        onTask: () => {
          tasks++
        },
      },
    )
    assert.deepEqual(value, { done: 3 })
    assert.deepEqual(progress, ["1/3 step 1", "2/3 step 2", "3/3 step 3"])
    assert.equal(tasks, 0)
    assert.equal(sent[0]!.headers.get("accept"), "text/event-stream")
  })

  test("onContent = Mext-Content: blocks, 반환 = 값. onContent 없음 = 값만", async () => {
    const { fetch, sent } = server()
    const client = createClient({ url: BASE, version: "v2", fetch })
    const blocks: unknown[] = []
    assert.deepEqual(await client.call("media.shot", {}, { onContent: (c) => blocks.push(...c) }), { ok: true })
    assert.equal(sent[0]!.headers.get("mext-content"), "blocks")
    assert.deepEqual(blocks, [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }])
    assert.deepEqual(await client.call("media.shot", {}), { ok: true })
    assert.equal(sent[1]!.headers.get("mext-content"), null)
  })

  test("Deprecation · Sunset = 개발 모드 경고 1회 (버전 · 명령어별)", async () => {
    const { fetch } = server()
    const client = createClient({ url: BASE, version: "v1", fetch })
    await client.call("users.get", { id: "a" })
    await client.call("users.get", { id: "b" })
    await client.call("users.find", { q: "a" })
    assert.equal(warnings.length, 2)
    assert.match(warnings[0]!, /users\.get \(API v1\) is deprecated, sunset /)
    assert.match(warnings[1]!, /users\.find \(API v1\)/)
    await createClient({ url: BASE, version: "v2", fetch }).call("users.get", { id: "a" })
    assert.equal(warnings.length, 2)
  })

  test("commands · describe = openapi.json 1회 조회", async () => {
    const { fetch, sent } = server()
    const client = createClient({ url: BASE, version: "v2", fetch })
    const list = await client.commands()
    assert.ok(list.commands.some((c) => c.id === "users.get" && c.readOnly))
    assert.ok(list.namespaces.some((n) => n.id === "users"))
    const info = await client.describe("users.find")
    assert.equal(info.deprecated, true)
    assert.deepEqual(info.inputSchema.required, ["q"])
    const publish = await client.describe("posts.publish")
    assert.equal(publish.readOnly, false)
    assert.ok((await client.describe("users.get")).outputSchema)
    assert.equal(sent.filter((r) => r.url.endsWith("/v2/openapi.json")).length, 1)
    const unknown = await client.describe("nope").catch((e: unknown) => e)
    assert.ok(isCallError(unknown, "UNKNOWN_COMMAND"))
    client.refresh()
    await client.commands()
    assert.equal(sent.filter((r) => r.url.endsWith("/v2/openapi.json")).length, 2)
  })

  test("help · server · task · subscribe = TypeError (MCP 모드 전용)", () => {
    const client = createClient({ url: BASE, version: "v2", fetch: server().fetch })
    assert.throws(() => client.help(), TypeError)
    assert.throws(() => client.server(), TypeError)
    assert.throws(() => client.task("t1"), TypeError)
    assert.throws(() => client.subscribe(["mext://x"]), /MCP mode only/)
  })
})

/** 생성 파일 모양 (mext.schemas.gen.ts) */
const schemas = {
  manifestHash: "expected-hash",
  commands: {
    "users.get": { input: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  },
  versions: {
    v2: {
      contract: "expected-contract",
      commands: {
        "users.get": {
          input: { type: "object", properties: { id: { type: "string", minLength: 2 } }, required: ["id"] },
          output: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } }, required: ["id", "name"] },
        },
        "users.raw": {
          input: { type: "object", properties: { name: {} } },
          output: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } }, required: ["id", "name"] },
        },
      },
    },
  },
} as const satisfies ClientSchemas

describe("런타임 검사 (§11 C1 ~ C5)", () => {
  test("입력 검사 실패 = INVALID_ARGUMENT (source client), 요청 없음", async () => {
    const { fetch, sent } = server()
    const client = createClient({ url: BASE, version: "v2", fetch, schemas })
    const missing = await client.call("users.get", {} as never).catch((e: unknown) => e)
    assert.ok(isCallError(missing, "INVALID_ARGUMENT"))
    assert.deepEqual(missing.details.missing_fields, ["id"])
    assert.equal(missing.details.source, "client")
    assert.deepEqual(missing.details.expected_schema, schemas.versions.v2.commands["users.get"].input)
    const short = await client.call("users.get", { id: "a" }).catch((e: unknown) => e)
    assert.ok(isCallError(short, "INVALID_ARGUMENT"))
    assert.equal((short.details.issues as { code: string }[])[0]!.code, "too_small")
    assert.equal(sent.length, 0)
    assert.deepEqual(await client.call("users.get", { id: "ab" }), { id: "ab", name: "Ada" })
  })

  test("출력 검사 실패 = RESPONSE_MISMATCH (details.issues). output 스키마 없는 명령어 = 검사 없음", async () => {
    const { fetch } = server()
    const client = createClient({ url: BASE, version: "v2", fetch, schemas, validate: "both" })
    const mismatch = await client.call("users.raw", { name: 3 }).catch((e: unknown) => e)
    assert.ok(mismatch instanceof CallError)
    assert.equal(mismatch.code, "RESPONSE_MISMATCH")
    assert.deepEqual(
      (mismatch.details.issues as { path: string }[]).map((i) => i.path),
      ["name"],
    )
    assert.deepEqual(await client.call("users.raw", { name: "Ada" }), { id: "u1", name: "Ada" })
    assert.deepEqual(await client.call("media.shot", {}), { ok: true })
  })

  test("validate 범위: input = 출력 검사 없음, output = 입력 검사 없음, false = 둘 다 없음", async () => {
    const { fetch, sent } = server()
    assert.deepEqual(await createClient({ url: BASE, version: "v2", fetch, schemas, validate: "input" }).call("users.raw", { name: 3 }), { id: "u1", name: 3 })
    const output = createClient({ url: BASE, version: "v2", fetch, schemas, validate: "output" })
    assert.deepEqual(await output.call("users.get", { id: "a" }), { id: "a", name: "Ada" })
    const off = createClient({ url: BASE, version: "v2", fetch, schemas, validate: false })
    assert.deepEqual(await off.call("users.raw", { name: 3 }), { id: "u1", name: 3 })
    const server400 = await off.call("users.get", {} as never).catch((e: unknown) => e)
    assert.ok(isCallError(server400, "INVALID_ARGUMENT"))
    assert.equal(server400.status, 400)
    assert.equal(sent.length, 4)
  })

  test("schemas 없음 = 검사 없음 (validate 무시)", async () => {
    const { fetch, sent } = server()
    const client = createClient({ url: BASE, version: "v2", fetch, validate: "both" })
    assert.deepEqual(await client.call("users.raw", { name: 3 }), { id: "u1", name: 3 })
    await client.call("users.get", {} as never).catch(() => undefined)
    assert.equal(sent.length, 2)
  })

  test("Mext-Contract ≠ schemas contract = 개발 모드 경고 1회, 결과 그대로", async () => {
    const { fetch } = server()
    const client = createClient({ url: BASE, version: "v2", fetch, schemas })
    assert.deepEqual(await client.call("users.get", { id: "ab" }), { id: "ab", name: "Ada" })
    await client.call("users.get", { id: "cd" })
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /v2 contract differs from the generated schemas/)
  })

  test("Mext-Contract = schemas contract = 경고 없음", async () => {
    const { fetch } = server()
    const doc = await fetch(`${BASE}/v2/openapi.json`)
    const contract = doc.headers.get("mext-contract")
    assert.ok(contract)
    const matching = { versions: { v2: { contract, commands: {} } } } satisfies ClientSchemas
    await createClient({ url: BASE, version: "v2", fetch, schemas: matching }).call("users.get", { id: "ab" })
    assert.equal(warnings.length, 0)
  })

  test("MCP 모드: schemas.commands 로 입력 검사 (요청 없음)", async () => {
    let requests = 0
    const fetch = (async () => {
      requests++
      return new Response("{}", { status: 500 })
    }) as typeof globalThis.fetch
    const client = createClient({ url: `${BASE}/mcp`, fetch, schemas })
    assert.equal(client.version, undefined)
    const error = await client.call("users.get", {} as never).catch((e: unknown) => e)
    assert.ok(isCallError(error, "INVALID_ARGUMENT"))
    assert.equal(error.details.source, "client")
    assert.equal(requests, 0)
  })
})

describe("JSON Schema 부분 검사기 (§11 검사기)", () => {
  const issues = (schema: unknown, value: unknown): string[] => validateValue(schema, value).map((i) => `${i.path}:${i.code}`)

  test("type · required · additionalProperties · 수치 · 문자열 · 배열 제약", () => {
    const schema = {
      type: "object",
      properties: {
        n: { type: "integer", minimum: 1, maximum: 5 },
        s: { type: "string", maxLength: 3, pattern: "^a" },
        list: { type: "array", items: { type: "number" }, minItems: 1, uniqueItems: true },
      },
      required: ["n", "s"],
      additionalProperties: false,
    }
    assert.deepEqual(issues(schema, { n: 2, s: "ab", list: [1, 2] }), [])
    const found = validateValue(schema, { s: "bcde", list: [1, "x", 1], extra: true })
    assert.deepEqual(missingFields(found), ["n"])
    assert.deepEqual(new Set(found.map((i) => `${i.path}:${i.code}`)), new Set(["n:invalid_type", "s:too_big", "s:invalid_format", "list.1:invalid_type", "list:invalid_value", "extra:unrecognized_keys"]))
    assert.deepEqual(issues({ type: "integer" }, 1.5), [":invalid_type"])
    assert.deepEqual(issues({ type: ["string", "null"] }, null), [])
  })

  test("enum · const · anyOf · oneOf · allOf · $ref · prefixItems", () => {
    assert.deepEqual(issues({ enum: ["a", "b"] }, "c"), [":invalid_value"])
    assert.deepEqual(issues({ const: { a: [1] } }, { a: [1] }), [])
    assert.deepEqual(issues({ anyOf: [{ type: "string" }, { type: "number" }] }, true), [":invalid_union"])
    assert.deepEqual(issues({ oneOf: [{ type: "number" }, { type: "integer" }] }, 1), [":invalid_union"])
    assert.deepEqual(issues({ allOf: [{ type: "number" }, { minimum: 3 }] }, 2), [":too_small"])
    const ref = { $defs: { id: { type: "string" } }, type: "object", properties: { id: { $ref: "#/$defs/id" } } }
    assert.deepEqual(issues(ref, { id: 1 }), ["id:invalid_type"])
    assert.deepEqual(issues({ type: "array", prefixItems: [{ type: "string" }, { type: "number" }] }, ["a", "b"]), ["1:invalid_type"])
  })

  test("format (email · uuid · date-time · uri), 모르는 format · 키워드 = 통과", () => {
    assert.deepEqual(issues({ type: "string", format: "email" }, "a@b.co"), [])
    assert.deepEqual(issues({ type: "string", format: "email" }, "nope"), [":invalid_format"])
    assert.deepEqual(issues({ format: "uuid" }, "123e4567-e89b-12d3-a456-426614174000"), [])
    assert.deepEqual(issues({ format: "date-time" }, "2026-11-13T10:00:00Z"), [])
    assert.deepEqual(issues({ format: "date-time" }, "2026-11-13"), [":invalid_format"])
    assert.deepEqual(issues({ format: "uri" }, "https://example.com/a"), [])
    assert.deepEqual(issues({ format: "ipv4", "x-unknown": true }, "anything"), [])
  })
})
