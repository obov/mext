import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { z } from "zod"
import {
  CommandError,
  createMcpFetchHandler,
  createRegistry,
  defineCommand,
  image,
  MextBuildError,
  MextError,
  startMcpHttpServer,
  unauthenticated,
  withContent,
  type AuditEvent,
  type McpHttpOptions,
  type Principal,
} from "@obov/mext"

// HTTP API 어댑터 (specs/http.md §3 · §4): 경로 · 요청 → 입력 · 상태 표 · Origin · CSRF · Content-Type · 본문 상한 ·
// 승인 428 · 결과 콘텐츠 · SSE · 취소 · task 동기 · 감사 apiVersion · 입력 요청 (428 inputRequired)

const human: Principal = { id: "u1", kind: "token", scopes: ["*"], actor: { kind: "human", id: "u1" } }
const agent: Principal = { id: "a1", kind: "token", scopes: ["*"], actor: { kind: "agent", id: "a1" } }

const g = globalThis as { __httpAborted?: boolean; __httpRuns?: number }

const commands = {
  "users.get": defineCommand({
    description: "Get a user",
    input: z.object({ id: z.string(), limit: z.number().optional(), tag: z.array(z.string()).optional(), active: z.boolean().optional() }),
    readOnly: true,
    http: { method: "GET", path: "/users/{id}", errors: { USER_NOT_FOUND: 404 } },
    execute: ({ id, limit, tag, active }) => {
      if (id === "missing") throw new CommandError("USER_NOT_FOUND", "No such user")
      return { id, limit, tag, active }
    },
  }),
  "users.remove": defineCommand({
    description: "Remove a user",
    input: z.object({ id: z.string() }),
    destructive: true,
    http: { method: "DELETE", path: "/users/{id}" },
    execute: ({ id }) => ({ removed: id }),
  }),
  "users.rename": defineCommand({
    description: "Rename a user",
    input: z.object({ id: z.string(), name: z.string() }),
    http: { method: "PATCH", path: "/users/{id}" },
    execute: ({ id, name }) => ({ id, name }),
  }),
  "posts.create": defineCommand({
    description: "Create a post",
    input: z.object({ title: z.string() }),
    execute: ({ title }) => {
      if (title === "dup") throw new CommandError("DUPLICATE", "Exists", { title })
      if (title === "boom") throw new Error("kaboom")
      if (title === "unavailable") throw new MextError("INPUT_UNAVAILABLE", "cannot ask", { command: "posts.create" })
      return { title }
    },
  }),
  "posts.publish": defineCommand({
    description: "Publish a post",
    input: z.object({ id: z.string() }),
    needsApproval: true,
    execute: ({ id }) => ({ published: id }),
  }),
  "secret.peek": defineCommand({
    description: "Hidden from http",
    input: z.object({}),
    readOnly: true,
    expose: { http: false },
    http: { method: "GET", path: "/secret" },
    execute: () => ({ secret: true }),
  }),
  "web.only": defineCommand({
    description: "Only for http · web",
    input: z.object({}),
    readOnly: true,
    expose: { "*": false, http: true },
    execute: () => ({ ok: true }),
  }),
  "media.shot": defineCommand({
    description: "Value with an image",
    input: z.object({}),
    readOnly: true,
    execute: () => withContent({ ok: true }, [image("aGVsbG8=", "image/png")]),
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
  "jobs.wait": defineCommand({
    description: "Waits until cancelled",
    input: z.object({}),
    async execute(_input, ctx) {
      g.__httpAborted = false
      await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true }))
      g.__httpAborted = ctx.signal.aborted
      return null
    },
  }),
  "ask.form": defineCommand({
    description: "Two form asks",
    input: z.object({ n: z.number() }),
    async execute({ n }, ctx) {
      g.__httpRuns = (g.__httpRuns ?? 0) + 1
      const a = await ctx.ask({ kind: "input", message: "First?", schema: z.object({ a: z.string() }) })
      const b = await ctx.ask({ kind: "input", message: "Second?", schema: z.object({ b: z.string() }) })
      return { n, a: a.a, b: b.b }
    },
  }),
  "ask.url": defineCommand({
    description: "URL ask",
    input: z.object({}),
    async execute(_input, ctx) {
      const agreed = await ctx.ask({ kind: "url", message: "Connect", url: "https://example.com/connect" })
      return { agreed }
    },
  }),
  "ask.confirm": defineCommand({
    description: "Confirm ask",
    input: z.object({}),
    async execute(_input, ctx) {
      const ok = await ctx.ask({ kind: "confirm", message: "Sure?" })
      if (!ok) throw new MextError("INPUT_DECLINED", "declined", { command: "ask.confirm", kind: "confirm" })
      return { ok }
    },
  }),
}

const registry = createRegistry({ commands: Object.entries(commands).map(([id, command]) => ({ id, command })) })

function handler(options: Partial<McpHttpOptions> = {}) {
  return createMcpFetchHandler({ registry, api: { versions: { v1: { status: "current" } } }, ...options })
}

const BASE = "http://127.0.0.1:3100"

function req(path: string, init: RequestInit & { json?: unknown } = {}): Request {
  const { json, headers, ...rest } = init
  const h = new Headers(headers)
  if (json !== undefined) h.set("content-type", "application/json")
  if ((rest.method ?? "GET") !== "GET" && rest.method !== "HEAD" && !h.has("mext-request")) h.set("mext-request", "1")
  return new Request(`${BASE}${path}`, { ...rest, headers: h, ...(json !== undefined ? { body: JSON.stringify(json) } : {}) })
}

async function call(h: ReturnType<typeof handler>, path: string, init: RequestInit & { json?: unknown } = {}) {
  const response = await h.fetch(req(path, init))
  const text = await response.text()
  return { status: response.status, headers: response.headers, body: text === "" ? undefined : JSON.parse(text) }
}

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url")

describe("경로 · 요청 → 입력 (§3.1 · §3.2)", () => {
  const h = handler({ auth: () => human })

  test("GET http.path: 경로 변수 + query 변환 (number · 배열 반복 · boolean) · 공통 헤더", async () => {
    const r = await call(h, "/v1/users/u%201?limit=5&tag=a&tag=b&active=false")
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, { id: "u 1", limit: 5, tag: ["a", "b"], active: false })
    assert.equal(r.headers.get("mext-api-version"), "v1")
    assert.equal(r.headers.get("cache-control"), "no-store")
    assert.equal(r.headers.get("content-type"), "application/json")
  })

  test("http.path 명령어의 기본 경로 POST /actions/<id> = 같은 결과", async () => {
    const r = await call(h, "/v1/actions/users.get", { method: "POST", json: { id: "u 1", limit: 5, tag: ["a", "b"], active: false } })
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, { id: "u 1", limit: 5, tag: ["a", "b"], active: false })
  })

  test("http 없는 명령어 = POST /actions/<id>, PATCH = 본문 + 경로 변수", async () => {
    assert.deepEqual((await call(h, "/v1/actions/posts.create", { method: "POST", json: { title: "t" } })).body, { title: "t" })
    assert.deepEqual((await call(h, "/v1/users/u2", { method: "PATCH", json: { name: "N" } })).body, { id: "u2", name: "N" })
  })

  test("경로 변수와 본문 · query 의 같은 키: 같으면 하나, 다르면 400 path_conflict", async () => {
    assert.equal((await call(h, "/v1/users/u2", { method: "PATCH", json: { id: "u2", name: "N" } })).status, 200)
    const r = await call(h, "/v1/users/u2", { method: "PATCH", json: { id: "other", name: "N" } })
    assert.equal(r.status, 400)
    assert.equal(r.body.error.code, "INVALID_ARGUMENT")
    assert.equal(r.body.error.issues[0].code, "path_conflict")
    const q = await call(h, "/v1/users/u2?id=u3")
    assert.equal(q.body.error.issues[0].code, "path_conflict")
  })

  test("본문 없는 POST = {} (검증 실패 400), JSON 파싱 실패 = 400 invalid_json, 객체 아님 = 400", async () => {
    const empty = await call(h, "/v1/actions/posts.create", { method: "POST" })
    assert.equal(empty.status, 400)
    assert.deepEqual(empty.body.error.missing_fields, ["title"])
    const bad = await call(h, "/v1/actions/posts.create", { method: "POST", body: "{", headers: { "content-type": "application/json" } })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.error.reason, "invalid_json")
    const list = await call(h, "/v1/actions/posts.create", { method: "POST", json: [1] })
    assert.equal(list.status, 400)
    assert.equal(list.body.error.issues[0].code, "invalid_type")
  })

  test("DELETE + 본문 = 400 body_not_allowed", async () => {
    const r = await call(h, "/v1/users/u1", { method: "DELETE", json: { id: "u1" } })
    assert.equal(r.status, 400)
    assert.deepEqual([r.body.error.code, r.body.error.reason], ["REQUEST_REJECTED", "body_not_allowed"])
    assert.deepEqual((await call(h, "/v1/users/u1", { method: "DELETE" })).body, { removed: "u1" })
  })

  test("HEAD = GET 의 본문 제거", async () => {
    const response = await h.fetch(req("/v1/users/u1", { method: "HEAD" }))
    assert.equal(response.status, 200)
    assert.equal(await response.text(), "")
  })

  test("없는 경로 · 숨긴 명령어 (expose) = 같은 404 본문, 숨긴 명령어만 있는 경로의 다른 메서드 = 404 (405 아님)", async () => {
    const missing = await call(h, "/v1/nothing")
    assert.equal(missing.status, 404)
    assert.deepEqual(missing.body, { error: { code: "UNKNOWN_COMMAND", message: "No HTTP API path /v1/nothing.", path: "/v1/nothing" } })
    const hidden = await call(h, "/v1/secret")
    assert.equal(hidden.status, 404)
    assert.deepEqual(hidden.body, { error: { code: "UNKNOWN_COMMAND", message: "No HTTP API path /v1/secret.", path: "/v1/secret" } })
    const hiddenPost = await call(h, "/v1/secret", { method: "POST", json: {} })
    assert.equal(hiddenPost.status, 404)
    const hiddenAction = await call(h, "/v1/actions/secret.peek", { method: "POST", json: {} })
    assert.deepEqual(hiddenAction.body.error.path, "/v1/actions/secret.peek")
  })

  test("경로는 있고 메서드 없음 = 405 + Allow (보이는 명령어 기준)", async () => {
    const r = await call(h, "/v1/users/u1", { method: "PUT", json: {} })
    assert.equal(r.status, 405)
    assert.equal(r.body.error.reason, "method")
    assert.equal(r.headers.get("allow"), "GET, HEAD, DELETE, PATCH")
  })

  test("기본 표면 http: expose { '*': false, http: true } = 보임, principal.surface 가 있으면 그 값", async () => {
    assert.equal((await call(h, "/v1/actions/web.only", { method: "POST", json: {} })).status, 200)
    const web = handler({ auth: () => ({ ...human, surface: "web" }) })
    assert.equal((await call(web, "/v1/actions/web.only", { method: "POST", json: {} })).status, 404)
  })

  test("설정에 없는 버전 · api 없음 = HTTP API 아님 (지금과 같은 404)", async () => {
    const other = await call(h, "/v9/actions/posts.create", { method: "POST", json: { title: "t" } })
    assert.equal(other.status, 404)
    assert.equal(other.body.jsonrpc, "2.0")
    const off = createMcpFetchHandler({ registry, auth: () => human })
    const r = await call(off, "/v1/actions/posts.create", { method: "POST", json: { title: "t" } })
    assert.equal(r.status, 404)
    assert.equal(r.body.jsonrpc, "2.0")
  })

  test("basePath = 접두. 접두 밖 = HTTP API 아님", async () => {
    const based = handler({ auth: () => human, api: { versions: { v1: { status: "current" } }, basePath: "/api" } })
    assert.equal((await call(based, "/api/v1/users/u1")).status, 200)
    assert.equal((await call(based, "/v1/users/u1")).body.jsonrpc, "2.0")
  })

  test("경로 표 검사 실패 = 생성 시 MextBuildError", () => {
    const bad = createRegistry({
      commands: [{ id: "x.set", command: defineCommand({ description: "x", input: z.object({}), http: { method: "GET" }, execute: () => 1 }) }],
    })
    assert.throws(() => createMcpFetchHandler({ registry: bad, api: true }), MextBuildError)
  })
})

describe("상태 표 (§3.3)", () => {
  test("CommandError 기본 422 · http.errors · EXECUTION_ERROR 500 · INPUT_UNAVAILABLE 422", async () => {
    const h = handler({ auth: () => human })
    const dup = await call(h, "/v1/actions/posts.create", { method: "POST", json: { title: "dup" } })
    assert.equal(dup.status, 422)
    assert.deepEqual(dup.body, { error: { title: "dup", code: "DUPLICATE", message: "Exists" } })
    const missing = await call(h, "/v1/users/missing")
    assert.equal(missing.status, 404)
    assert.equal(missing.body.error.code, "USER_NOT_FOUND")
    const boom = await call(h, "/v1/actions/posts.create", { method: "POST", json: { title: "boom" } })
    assert.equal(boom.status, 500)
    assert.deepEqual(boom.body, { error: { code: "EXECUTION_ERROR", message: "kaboom" } })
    assert.equal((await call(h, "/v1/actions/posts.create", { method: "POST", json: { title: "unavailable" } })).status, 422)
  })

  test("UNAUTHENTICATED 401 + WWW-Authenticate · auth 예외 = 500", async () => {
    const h = handler({ auth: () => { throw unauthenticated("invalid_token") } })
    const r = await call(h, "/v1/users/u1")
    assert.equal(r.status, 401)
    assert.equal(r.body.error.code, "UNAUTHENTICATED")
    assert.equal(r.headers.get("www-authenticate"), 'Bearer error="invalid_token"')
    const errors: Error[] = []
    const broken = handler({ auth: () => { throw new Error("db down") }, onerror: (e) => errors.push(e) })
    assert.equal((await call(broken, "/v1/users/u1")).status, 500)
    assert.equal(errors[0]?.message, "db down")
  })

  test("PERMISSION_DENIED 403 (anonymous 의 변경 명령어)", async () => {
    const r = await call(handler(), "/v1/actions/posts.create", { method: "POST", json: { title: "t" } })
    assert.equal(r.status, 403)
    assert.deepEqual([r.body.error.code, r.body.error.reason], ["PERMISSION_DENIED", "anonymous"])
  })

  test("승인 client 방식: 표시 없음 = 428 (header Mext-Approval) → 표시 후 200, agent = 403 human_required", async () => {
    const approval = { surfaces: { http: "client" as const } }
    const h = handler({ auth: () => human, approval })
    const first = await call(h, "/v1/actions/posts.publish", { method: "POST", json: { id: "p1" } })
    assert.equal(first.status, 428)
    assert.deepEqual([first.body.error.code, first.body.error.reason, first.body.error.header], ["APPROVAL_REQUIRED", "unconfirmed", "Mext-Approval"])
    assert.equal(first.body.error.meta_key, undefined)
    const again = await call(h, "/v1/actions/posts.publish", { method: "POST", json: { id: "p1" }, headers: { "mext-approval": "confirmed" } })
    assert.equal(again.status, 200)
    assert.deepEqual(again.body, { published: "p1" })
    const byAgent = handler({ auth: () => agent, approval })
    const denied = await call(byAgent, "/v1/actions/posts.publish", { method: "POST", json: { id: "p1" }, headers: { "mext-approval": "confirmed" } })
    assert.equal(denied.status, 403)
    assert.equal(denied.body.error.reason, "human_required")
  })

  test("승인 ask 방식 (기본) = 입력 요청 confirm 428 → accept 200 · decline = 409 INPUT_DECLINED", async () => {
    const h = handler({ auth: () => human })
    const first = await call(h, "/v1/actions/posts.publish", { method: "POST", json: { id: "p1" } })
    assert.equal(first.status, 428)
    assert.equal(first.headers.get("mext-input-required"), "1")
    assert.deepEqual(first.body, {
      inputRequired: { requests: { "ask-0": { kind: "confirm", message: 'Run posts.publish with {"id":"p1"}?' } } },
    })
    const yes = { "mext-input-responses": b64({ "ask-0": { action: "accept", content: { confirm: true } } }) }
    assert.deepEqual((await call(h, "/v1/actions/posts.publish", { method: "POST", json: { id: "p1" }, headers: yes })).body, { published: "p1" })
    const no = { "mext-input-responses": b64({ "ask-0": { action: "decline" } }) }
    const declined = await call(h, "/v1/actions/posts.publish", { method: "POST", json: { id: "p1" }, headers: no })
    assert.equal(declined.status, 409)
    assert.equal(declined.body.error.code, "INPUT_DECLINED")
  })
})

describe("Origin · CSRF · Content-Type · 본문 상한 · Host (§4.3)", () => {
  const h = handler({ auth: () => human })

  test("Authorization · Mext-Request 없는 POST (쿠키만) = 403 csrf, Authorization 있으면 통과", async () => {
    const cookie = await call(h, "/v1/actions/posts.create", { method: "POST", json: { title: "t" }, headers: { cookie: "session=1", "mext-request": "" } })
    assert.equal(cookie.status, 403)
    assert.deepEqual([cookie.body.error.code, cookie.body.error.reason], ["REQUEST_REJECTED", "csrf"])
    const bearer = await call(h, "/v1/actions/posts.create", { method: "POST", json: { title: "t" }, headers: { authorization: "Bearer x", "mext-request": "" } })
    assert.equal(bearer.status, 200)
  })

  test("다른 Origin = 403 origin (GET 포함), loopback Origin = 통과, Sec-Fetch-Site cross-site = 403", async () => {
    const evil = await call(h, "/v1/users/u1", { headers: { origin: "https://evil.example" } })
    assert.equal(evil.status, 403)
    assert.equal(evil.body.error.reason, "origin")
    assert.equal((await call(h, "/v1/users/u1", { headers: { origin: "http://localhost:5173" } })).status, 200)
    assert.equal((await call(h, "/v1/users/u1", { headers: { "sec-fetch-site": "cross-site" } })).status, 403)
    assert.equal((await call(h, "/v1/users/u1", { headers: { "sec-fetch-site": "same-origin" } })).status, 200)
  })

  test("다른 Host = 403 host (server.allowedHosts)", async () => {
    const hosted = handler({ auth: () => human, server: { allowedHosts: ["api.example.com"] } })
    const r = await call(hosted, "/v1/users/u1")
    assert.equal(r.status, 403)
    assert.deepEqual([r.body.error.code, r.body.error.reason], ["REQUEST_REJECTED", "host"])
  })

  test("form · text/plain Content-Type = 415, Content-Type 없는 본문 = 415", async () => {
    const form = await call(h, "/v1/actions/posts.create", { method: "POST", body: "title=t", headers: { "content-type": "application/x-www-form-urlencoded" } })
    assert.equal(form.status, 415)
    assert.equal(form.body.error.reason, "content_type")
    const text = await h.fetch(new Request(`${BASE}/v1/actions/posts.create`, { method: "POST", body: new Blob(['{"title":"t"}']), headers: { "mext-request": "1" } }))
    assert.equal(text.status, 415)
    const json = await call(h, "/v1/actions/posts.create", { method: "POST", json: { title: "t" }, headers: { "content-type": "application/json; charset=utf-8" } })
    assert.equal(json.status, 200)
  })

  test("server.maxBodyBytes 초과 = 413 too_large (Content-Length · 스트림)", async () => {
    const small = handler({ auth: () => human, server: { maxBodyBytes: 16 } })
    const declared = await call(small, "/v1/actions/posts.create", { method: "POST", json: { title: "x".repeat(40) }, headers: { "content-length": "52" } })
    assert.equal(declared.status, 413)
    assert.deepEqual(declared.body.error, { code: "REQUEST_REJECTED", message: "Request body too large.", reason: "too_large", limit: 16 })
    const streamed = await call(small, "/v1/actions/posts.create", { method: "POST", json: { title: "x".repeat(40) } })
    assert.equal(streamed.status, 413)
  })
})

describe("인증 · 표면 · 감사 (§4.2 · §13)", () => {
  test("api.auth 가 있으면 그 함수 (req.surface http · Mext-Client), 없으면 최상위 auth", async () => {
    const seen: unknown[] = []
    const h = handler({
      auth: () => { throw new Error("top-level auth must not run") },
      api: {
        versions: { v1: { status: "current" } },
        auth: ({ surface, client, headers }) => {
          seen.push({ surface, client, cookie: headers.get("cookie") })
          return human
        },
      },
    })
    assert.equal((await call(h, "/v1/users/u1", { headers: { cookie: "s=1", "mext-client": "@acme/web/1.2.0" } })).status, 200)
    assert.deepEqual(seen, [{ surface: "http", client: { name: "@acme/web", version: "1.2.0" }, cookie: "s=1" }])
  })

  test("감사 이벤트: apiVersion · surface http · transport http · client", async () => {
    const events: AuditEvent[] = []
    const h = handler({ auth: () => human, audit: { sink: (e) => void events.push(e) } })
    await call(h, "/v1/actions/posts.create", { method: "POST", json: { title: "t" }, headers: { "mext-client": "web" } })
    assert.equal(events.length, 1)
    assert.deepEqual(
      { apiVersion: events[0]!.apiVersion, surface: events[0]!.surface, transport: events[0]!.transport, client: events[0]!.client, outcome: events[0]!.outcome },
      { apiVersion: "v1", surface: "http", transport: "http", client: { name: "web" }, outcome: "success" },
    )
  })
})

describe("결과 콘텐츠 · SSE · 취소 · task (§3.3 · §4.5)", () => {
  const h = handler({ auth: () => human })

  test("기본 = 값만 + Mext-Content: omitted, Mext-Content: blocks = { value, content } 봉투", async () => {
    const plain = await call(h, "/v1/actions/media.shot", { method: "POST", json: {} })
    assert.deepEqual(plain.body, { ok: true })
    assert.equal(plain.headers.get("mext-content"), "omitted")
    const blocks = await call(h, "/v1/actions/media.shot", { method: "POST", json: {}, headers: { "mext-content": "blocks" } })
    assert.deepEqual(blocks.body, { value: { ok: true }, content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }] })
    assert.equal(blocks.headers.get("mext-content"), "blocks")
    const none = await call(h, "/v1/actions/posts.create", { method: "POST", json: { title: "t" }, headers: { "mext-content": "blocks" } })
    assert.deepEqual(none.body, { value: { title: "t" }, content: [] })
    assert.equal(none.headers.get("mext-content"), "blocks")
  })

  test("Accept text/event-stream = progress 이벤트 → result { status, body }", async () => {
    const response = await h.fetch(req("/v1/actions/jobs.run", { method: "POST", json: { steps: 2 }, headers: { accept: "text/event-stream" } }))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("content-type"), "text/event-stream")
    assert.equal(response.headers.get("x-accel-buffering"), "no")
    const events = (await response.text()).trim().split("\n\n").map((block) => {
      const lines = block.split("\n")
      return { event: lines[0]!.slice("event: ".length), data: JSON.parse(lines[1]!.slice("data: ".length)) }
    })
    assert.deepEqual(events, [
      { event: "progress", data: { progress: 1, total: 2, message: "step 1" } },
      { event: "progress", data: { progress: 2, total: 2, message: "step 2" } },
      { event: "result", data: { status: 200, body: { done: 2 } } },
    ])
  })

  test("SSE 의 오류 = result 이벤트의 상태 · 본문", async () => {
    const response = await h.fetch(req("/v1/actions/posts.create", { method: "POST", json: { title: "dup" }, headers: { accept: "text/event-stream" } }))
    const text = await response.text()
    assert.match(text, /^event: result\ndata: \{"status":422,"body":\{"error":\{"title":"dup","code":"DUPLICATE"/)
  })

  test("task 명령어 + Prefer: respond-async = 200 동기 응답 (Preference-Applied 없음)", async () => {
    const r = await call(h, "/v1/actions/jobs.run", { method: "POST", json: { steps: 1 }, headers: { prefer: "respond-async" } })
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, { done: 1 })
    assert.equal(r.headers.get("preference-applied"), null)
  })

  test("연결 종료 = ctx.signal abort (node:http)", async () => {
    const server = await startMcpHttpServer({ registry, auth: () => human, api: true, server: { port: 0 } })
    try {
      const controller = new AbortController()
      const pending = fetch(`http://127.0.0.1:${server.port}/v1/actions/jobs.wait`, {
        method: "POST",
        headers: { "content-type": "application/json", "mext-request": "1" },
        body: "{}",
        signal: controller.signal,
      }).catch(() => undefined)
      const aborted = (): boolean | undefined => g.__httpAborted
      for (let i = 0; i < 100 && aborted() !== false; i++) await new Promise((r) => setTimeout(r, 10))
      assert.equal(aborted(), false)
      controller.abort()
      await pending
      for (let i = 0; i < 100 && aborted() !== true; i++) await new Promise((r) => setTimeout(r, 10))
      assert.equal(aborted(), true)
    } finally {
      await server.close()
    }
  })
})

describe("입력 요청 (§4.4)", () => {
  test("form 2라운드: 428 → 답 → 428 + state → 답 + state → 200. 대기 라운드 감사 없음", async () => {
    const events: AuditEvent[] = []
    const h = handler({ auth: () => human, audit: { sink: (e) => void events.push(e) } })
    const path = "/v1/actions/ask.form"
    const first = await call(h, path, { method: "POST", json: { n: 1 } })
    assert.equal(first.status, 428)
    const request0 = first.body.inputRequired.requests["ask-0"]
    assert.deepEqual([request0.kind, request0.message, request0.schema.properties], ["form", "First?", { a: { type: "string" } }])
    assert.equal(first.body.inputRequired.state, undefined)

    const r0 = { "ask-0": { action: "accept", content: { a: "A" } } }
    const second = await call(h, path, { method: "POST", json: { n: 1 }, headers: { "mext-input-responses": b64(r0) } })
    assert.equal(second.status, 428)
    assert.deepEqual(Object.keys(second.body.inputRequired.requests), ["ask-1"])
    const state = second.body.inputRequired.state as string
    assert.equal(typeof state, "string")

    const r1 = { "ask-1": { action: "accept", content: { b: "B" } } }
    const done = await call(h, path, { method: "POST", json: { n: 1 }, headers: { "mext-input-responses": b64(r1), "mext-input-state": state } })
    assert.equal(done.status, 200)
    assert.deepEqual(done.body, { n: 1, a: "A", b: "B" })
    assert.equal(events.length, 1)
    assert.equal(events[0]!.outcome, "success")

    // 다른 입력 · 다른 주체의 state = 400 input_state
    const otherInput = await call(h, path, { method: "POST", json: { n: 2 }, headers: { "mext-input-responses": b64(r1), "mext-input-state": state } })
    assert.equal(otherInput.status, 400)
    assert.equal(otherInput.body.error.reason, "input_state")
    const someoneElse = handler({ auth: () => ({ ...human, id: "u2" }) })
    const stolen = await call(someoneElse, path, { method: "POST", json: { n: 1 }, headers: { "mext-input-responses": b64(r1), "mext-input-state": state } })
    assert.equal(stolen.status, 400)
    assert.equal(stolen.body.error.reason, "input_state")
  })

  test("url · confirm 라운드 왕복, 형식이 틀린 Mext-Input-Responses = 400 input_responses", async () => {
    const h = handler({ auth: () => human })
    const url = await call(h, "/v1/actions/ask.url", { method: "POST", json: {} })
    assert.deepEqual(url.body.inputRequired.requests["ask-0"], { kind: "url", message: "Connect", url: "https://example.com/connect" })
    const agreed = await call(h, "/v1/actions/ask.url", { method: "POST", json: {}, headers: { "mext-input-responses": b64({ "ask-0": { action: "accept" } }) } })
    assert.deepEqual(agreed.body, { agreed: true })

    const confirm = await call(h, "/v1/actions/ask.confirm", { method: "POST", json: {} })
    assert.deepEqual(confirm.body.inputRequired.requests["ask-0"], { kind: "confirm", message: "Sure?" })
    const ok = await call(h, "/v1/actions/ask.confirm", {
      method: "POST",
      json: {},
      headers: { "mext-input-responses": b64({ "ask-0": { action: "accept", content: { confirm: true } } }) },
    })
    assert.deepEqual(ok.body, { ok: true })

    const bad = await call(h, "/v1/actions/ask.confirm", { method: "POST", json: {}, headers: { "mext-input-responses": "not json!" } })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.error.reason, "input_responses")
  })

  test("GET 명령어도 같은 헤더 방식 · SSE 의 428 = result 이벤트", async () => {
    const h = handler({ auth: () => human })
    const response = await h.fetch(req("/v1/actions/ask.confirm", { method: "POST", json: {}, headers: { accept: "text/event-stream" } }))
    const text = await response.text()
    assert.match(text, /^event: result\ndata: \{"status":428,"body":\{"inputRequired"/)
  })
})
