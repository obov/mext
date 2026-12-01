import { after, before, beforeEach, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { request } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { z } from "zod"
import {
  ANONYMOUS,
  createRegistry,
  defineCommand,
  loadRegistry,
  mcpServerExtensions,
  memoryState,
  requireRolldown,
  runCli,
  startMcpHttpServer,
  unauthenticated,
  withViews,
  type AuditEvent,
  type CliIo,
  type McpHttpServer,
  type Principal,
} from "@obov/mext"
import {
  auditChannel,
  createInspector,
  loadProfiles,
  parseProfiles,
  bundleAppsScript,
  checkApps,
  permissionsAllow,
  prepareApps,
  viewCsp,
  resolveAudit,
  startUiServer,
  type AgentObservation,
  type CallRecord,
  type Inspector,
  type StepResult,
  type UiServer,
  type ViewOrigin,
} from "@obov/mext/inspect"
import { scriptedAgent } from "./fixtures/inspect/agents/scripted.ts"
import { state } from "./fixtures/inspect/state.ts"

// inspector 웹 UI (specs/inspector.md §5 · §6): 페이지 제공 · 중계 API 의 요청 검사 · 호출 스트림 · 시나리오 · 감사 이벤트.
// 화면 동작 (ui.html 의 스크립트) 은 자동 테스트 범위 밖 (브라우저 확인은 수동)

const repo = join(import.meta.dirname, "..")
const FIXTURE = join(import.meta.dirname, "fixtures/inspect")

const ENV = {
  INSPECT_EDITOR_TOKEN: "tok-editor-7f3a91",
  INSPECT_EDITOR_KEY: "key-editor-55c2d0",
  INSPECT_READER_TOKEN: "tok-reader-1b8e44",
  INSPECT_INTERN_TOKEN: "tok-intern-93aa07",
  INSPECT_AGENT_TOKEN: "tok-agent-c41f6e",
  INSPECT_PLAIN_TOKEN: "tok-plain-0d72b5",
}
const SECRETS = Object.values(ENV)
const RW = ["posts:read", "posts:write"]
const PRINCIPALS: Record<string, Principal> = {
  [ENV.INSPECT_EDITOR_TOKEN]: { id: "ed", kind: "token", scopes: RW, surface: "web", actor: { kind: "human", id: "ed" } },
  [ENV.INSPECT_READER_TOKEN]: { id: "rd", kind: "token", scopes: ["posts:read"], surface: "web", actor: { kind: "human", id: "rd" } },
  [ENV.INSPECT_INTERN_TOKEN]: { id: "intern", kind: "token", scopes: RW, surface: "web", actor: { kind: "human", id: "intern" } },
  [ENV.INSPECT_AGENT_TOKEN]: { id: "bot", kind: "token", scopes: RW, actor: { kind: "agent", id: "happy-bot" } },
  [ENV.INSPECT_PLAIN_TOKEN]: { id: "pl", kind: "token", scopes: ["*"] },
}

const tmpRoots: string[] = []
after(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true })
})
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpRoots.push(dir)
  return dir
}

/** NDJSON 응답 → 줄 배열 (스트림 끝까지) */
async function ndjson(response: Response): Promise<any[]> {
  const text = await response.text()
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as unknown)
}

/** NDJSON 스트림에서 조건에 맞는 줄이 나올 때까지 읽는다 (연결은 유지) */
async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, seen: any[], done: (lines: any[]) => boolean): Promise<void> {
  const decoder = new TextDecoder()
  let buffer = ""
  const deadline = Date.now() + 5_000
  while (!done(seen)) {
    if (Date.now() > deadline) throw new Error(`stream timeout: ${JSON.stringify(seen)}`)
    const chunk = await reader.read()
    if (chunk.done) break
    buffer += decoder.decode(chunk.value, { stream: true })
    let i: number
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i)
      buffer = buffer.slice(i + 1)
      if (line !== "") seen.push(JSON.parse(line))
    }
  }
}

describe("웹 UI 중계 서버", () => {
  let mext: McpHttpServer
  let inspector: Inspector
  let ui: UiServer
  let cwd: string
  /** 모든 /api 응답 본문 (비밀 값이 없는지 마지막에 확인) */
  let bodies = ""

  before(async () => {
    const channel = auditChannel()
    mext = await startMcpHttpServer({
      registry: await loadRegistry(join(FIXTURE, "commands")),
      auth: ({ authorization }) => {
        if (!authorization) return ANONYMOUS
        const principal = PRINCIPALS[authorization.replace(/^Bearer\s+/i, "")]
        if (!principal) throw unauthenticated("invalid_token")
        return principal
      },
      approval: { surfaces: { web: "client" } },
      audit: { sink: (event) => channel.push(event), includeReadOnly: true, includeHidden: true },
      server: { port: 0 },
    })
    // 프로젝트 폴더 사본 (시나리오 덧붙이기가 fixture 를 바꾸지 않게)
    cwd = tmp("mext-inspect-ui-")
    cpSync(join(FIXTURE, "inspect"), join(cwd, "inspect"), { recursive: true })
    inspector = createInspector({ url: mext.url, profiles: loadProfiles(cwd, { env: ENV }), env: ENV, audit: channel })
    ui = await startUiServer({ inspector, target: { url: mext.url, source: "flag" }, cwd, port: 0 })
  })
  after(async () => {
    await ui.close()
    inspector.close()
    await mext.close()
  })
  beforeEach(() => {
    state.posts.clear()
    state.ran.length = 0
  })

  const api = async (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(new URL(path, ui.url), {
      ...init,
      headers: { "X-Mext-Inspect": ui.token, ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}), ...(init.headers as Record<string, string> | undefined) },
    })
  const get = async (path: string): Promise<any> => {
    const text = await (await api(path)).text()
    bodies += text
    return JSON.parse(text)
  }
  const post = async (path: string, body: unknown): Promise<Response> => api(path, { method: "POST", body: JSON.stringify(body) })
  const call = async (body: Record<string, unknown>): Promise<CallRecord> => {
    const response = await post("/api/call", body)
    const text = await response.text()
    bodies += text
    assert.equal(response.status, 200, text)
    const lines = text.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as { type: string; record?: CallRecord })
    return lines.at(-1)!.record!
  }
  /** Host 헤더를 바꿔 보낸 요청의 status (fetch 는 Host 를 바꿀 수 없다) */
  const rawStatus = (path: string, headers: Record<string, string>): Promise<number> =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: ui.port, path, headers }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on("error", reject)
      req.end()
    })

  test("바인딩 = 127.0.0.1. 페이지 = 단일 HTML (세션 토큰 · nonce CSP · 외부 요청 없음)", async () => {
    assert.match(ui.url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
    const response = await fetch(ui.url)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8")
    assert.equal(response.headers.get("cache-control"), "no-store")
    const html = await response.text()
    assert.ok(html.includes(`<meta name="mext-inspect-token" content="${ui.token}">`))
    assert.ok(!html.includes("__MEXT_INSPECT_"))
    const nonce = /script-src 'nonce-([^']+)'/.exec(response.headers.get("content-security-policy") ?? "")?.[1]
    assert.ok(nonce && html.includes(`<script nonce="${nonce}">`) && html.includes(`<style nonce="${nonce}">`))
    assert.match(response.headers.get("content-security-policy")!, /default-src 'none'.*connect-src 'self'.*frame-ancestors 'none'/)
    // 의존성 없음: 외부 스크립트 · 스타일 · 이미지 · 폰트 참조가 없다
    assert.doesNotMatch(html, /<script[^>]+src=|<link\b|<img\b|@import|url\(|https?:\/\/(?!127\.0\.0\.1)/)
    // 페이지에 프로필의 비밀 값이 없다
    for (const secret of SECRETS) assert.ok(!html.includes(secret))
    // 요청마다 다른 nonce
    const again = /script-src 'nonce-([^']+)'/.exec((await fetch(ui.url)).headers.get("content-security-policy") ?? "")?.[1]
    assert.notEqual(again, nonce)
  })

  test("요청 검사: 세션 토큰 없음 · 다름 = 403, 다른 Host (DNS rebinding) = 403, 다른 Origin = 403. CORS 응답 없음", async () => {
    assert.equal((await fetch(new URL("/api/state", ui.url))).status, 403)
    assert.equal((await fetch(new URL("/api/state", ui.url), { headers: { "X-Mext-Inspect": "wrong" } })).status, 403)
    assert.equal((await api("/api/state")).status, 200)
    // Host
    const token = { "x-mext-inspect": ui.token }
    assert.equal(await rawStatus("/api/state", { ...token, host: `127.0.0.1:${ui.port}` }), 200)
    assert.equal(await rawStatus("/api/state", { ...token, host: `localhost:${ui.port}` }), 200)
    assert.equal(await rawStatus("/api/state", { ...token, host: "evil.example" }), 403)
    assert.equal(await rawStatus("/api/state", { ...token, host: `evil.example:${ui.port}` }), 403)
    assert.equal(await rawStatus("/", { host: "evil.example" }), 403)
    // Origin
    assert.equal((await api("/api/state", { headers: { Origin: `http://127.0.0.1:${ui.port}` } })).status, 200)
    const cross = await api("/api/state", { headers: { Origin: "https://evil.example" } })
    assert.equal(cross.status, 403)
    assert.equal(cross.headers.get("access-control-allow-origin"), null)
    const preflight = await fetch(new URL("/api/call", ui.url), { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" } })
    assert.equal(preflight.status, 403)
    assert.equal(preflight.headers.get("access-control-allow-origin"), null)
    // 그 외
    assert.equal((await api("/api/nope")).status, 404)
    assert.equal((await api("/other")).status, 404)
    assert.equal((await api("/api/call", { method: "POST", body: "{}", headers: { "Content-Type": "text/plain" } })).status, 400)
  })

  test("state · commands · command: 프로필은 환경변수 이름과 설정 여부만. 프로필별 목록 · 보임 여부", async () => {
    const s = await get("/api/state")
    assert.deepEqual(s.target, { url: mext.url, source: "flag" })
    assert.equal(s.default, "editor")
    assert.equal(s.server.tools, "execute")
    assert.deepEqual(s.audit, { available: true })
    assert.deepEqual(s.profiles.find((p: { name: string }) => p.name === "editor").token, { env: "INSPECT_EDITOR_TOKEN", set: true })
    assert.equal(s.profiles.find((p: { name: string }) => p.name === "offline").available, false)

    const lists = await get("/api/commands?as=agent,editor,offline")
    assert.deepEqual(lists.map((l: { profile: string; ok: boolean }) => [l.profile, l.ok]), [["agent", true], ["editor", true], ["offline", false]])
    const ids = (i: number): string[] => lists[i].list.commands.map((c: { id: string }) => c.id)
    assert.ok(!ids(0).includes("posts.approve") && ids(1).includes("posts.approve"))
    assert.equal(lists[2].error.code, "PROFILE_UNAVAILABLE")
    assert.equal((await api("/api/commands?as=ghost")).status, 400)

    const shown = await get("/api/command?id=posts.approve&as=agent,editor")
    assert.deepEqual([shown.info.id, shown.visibleTo], ["posts.approve", { agent: false, editor: true }])
    assert.deepEqual(shown.info.inputSchema.required, ["id"])
    const hidden = await api("/api/command?id=posts.approve&as=agent")
    assert.equal(hidden.status, 404)
    assert.equal(((await hidden.json()) as { error: { code: string } }).error.code, "UNKNOWN_COMMAND")
  })

  test("call 스트림: start → progress → input 요청 → 답 (call/input) → record. 답할 요청이 없으면 404", async () => {
    const response = await post("/api/call", { id: "reports.build", input: { month: "2026-05" }, as: "editor" })
    assert.equal(response.headers.get("content-type"), "application/x-ndjson; charset=utf-8")
    const reader = response.body!.getReader()
    const seen: any[] = []
    await readUntil(reader, seen, (lines) => lines.some((l) => l.type === "input"))
    assert.deepEqual(seen.map((l) => l.type), ["start", "progress", "input"])
    const input = seen[2].request
    assert.deepEqual([input.kind, input.message, Object.keys(input.schema.properties)], ["form", "Which format?", ["format"]])
    assert.equal((await post("/api/call/input", { call: seen[0].call, request: "nope", answer: true })).status, 404)
    assert.equal((await post("/api/call/input", { call: seen[0].call, request: input.id, answer: "yes" })).status, 400)
    assert.equal((await post("/api/call/input", { call: seen[0].call, request: input.id, answer: { action: "accept", content: { format: "pdf" } } })).status, 200)
    await readUntil(reader, seen, (lines) => lines.some((l) => l.type === "record"))
    const record = seen.at(-1).record as CallRecord
    assert.deepEqual([record.ok, record.value, record.profile], [true, { month: "2026-05", format: "pdf" }, "editor"])
    assert.deepEqual(record.inputs, [{ kind: "form", message: "Which format?", answer: { action: "accept", content: { format: "pdf" } } }])
    // 끝난 호출의 입력 요청 = 없음
    assert.equal((await post("/api/call/input", { call: seen[0].call, request: input.id, answer: true })).status, 404)
  })

  test("call: 승인 (unconfirmed → confirmed: true 로 다시 → 성공 · 에이전트 = human_required). 응답에 토큰 값이 없다", async () => {
    state.posts.set("p1", { id: "p1", title: "Hello", status: "draft" })
    const first = await call({ id: "posts.publish", input: { id: "p1" }, as: "editor" })
    assert.deepEqual([first.ok, first.error!.code, first.error!.reason, first.error!.meta_key], [false, "APPROVAL_REQUIRED", "unconfirmed", "dev.mext/approval"])
    assert.deepEqual(state.ran, [])
    const agent = await call({ id: "posts.publish", input: { id: "p1" }, as: "agent", confirmed: true })
    assert.deepEqual([agent.error!.code, agent.error!.reason], ["APPROVAL_REQUIRED", "human_required"])
    const confirmed = await call({ id: "posts.publish", input: { id: "p1" }, as: "editor", confirmed: true })
    assert.deepEqual([confirmed.ok, confirmed.confirmed, confirmed.value], [true, true, { id: "p1", status: "published", surface: "web" }])
    // 원시 요청 = 가린 값
    const exchange = confirmed.exchanges.findLast((x) => x.rpc === "tools/call")!
    assert.equal(exchange.request.headers.authorization, "Bearer [redacted]")
    assert.deepEqual((exchange.request.body as { params: { _meta: Record<string, unknown> } }).params._meta["dev.mext/approval"], { confirmed: true })
    // 입력에 토큰 값을 넣어도 응답에는 가려진다
    const echoed = await call({ id: "whoami", input: { echo: ENV.INSPECT_EDITOR_TOKEN }, as: "editor" })
    assert.equal((echoed.value as { echo: string }).echo, "[redacted]")
    // 잘못된 요청
    assert.equal((await post("/api/call", { input: {} })).status, 400)
    assert.equal((await post("/api/call", { id: "whoami", as: "ghost" })).status, 400)
  })

  test("스트림을 닫음 = 취소: 입력 요청 대기 중인 호출이 끝나고 기록에 남는다", async () => {
    const before = inspector.history().length
    const controller = new AbortController()
    const response = await api("/api/call", { method: "POST", body: JSON.stringify({ id: "reports.build", input: {}, as: "editor" }), signal: controller.signal })
    const reader = response.body!.getReader()
    const seen: any[] = []
    await readUntil(reader, seen, (lines) => lines.some((l) => l.type === "input"))
    controller.abort()
    await reader.read().catch(() => {})
    const deadline = Date.now() + 3_000
    while (inspector.history().length === before && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
    const record = inspector.history().at(-1)!
    assert.deepEqual([record.command, record.ok], ["reports.build", false])
    assert.equal((await post("/api/call/input", { call: seen[0].call, request: seen.at(-1).request.id, answer: true })).status, 404)
  })

  test("events 스트림 · history · audit: 호출 기록과 감사 이벤트가 온다 (프로필의 비밀 값은 가린다)", async () => {
    const stream = await api("/api/events")
    const reader = stream.body!.getReader()
    const seen: any[] = []
    const record = await call({ id: "posts.create", input: { title: `note ${ENV.INSPECT_AGENT_TOKEN}` }, as: "editor" })
    assert.equal(record.ok, true)
    await readUntil(reader, seen, (lines) => lines.some((l) => l.type === "record") && lines.some((l) => l.type === "audit" && l.event.command === "posts.create"))
    await reader.cancel()
    const audit = seen.find((l) => l.type === "audit" && l.event.command === "posts.create").event as AuditEvent
    assert.deepEqual([audit.outcome, audit.surface, audit.actor, audit.client?.name], ["success", "web", { kind: "human", id: "ed" }, "mext-inspect"])
    assert.deepEqual(audit.input, { title: "note [redacted]", tags: [] })
    assert.equal(seen.find((l) => l.type === "record").record.id, record.id)

    const history = (await get("/api/history")) as CallRecord[]
    assert.ok(history.some((r) => r.id === record.id))
    const events = (await get("/api/audit")) as AuditEvent[]
    assert.ok(events.some((e) => e.command === "posts.create" && e.outcome === "success"))
    // 숨긴 명령어 호출 시도 · 승인 신호도 감사에 보인다 (서버 audit 설정이 넘기는 범위)
    await call({ id: "posts.approve", input: { id: "p1" }, as: "agent" })
    await call({ id: "posts.publish", input: { id: "p1" }, as: "editor" })
    await new Promise((resolve) => setTimeout(resolve, 30))
    const after = (await get("/api/audit")) as AuditEvent[]
    assert.ok(after.some((e) => e.command === "posts.approve" && e.outcome === "hidden" && e.actor?.kind === "agent"))
    assert.deepEqual(after.findLast((e) => e.command === "posts.publish")!.approval, { required: true, method: "client", confirmed: false })

    assert.equal((await api("/api/history", { method: "DELETE" })).status, 200)
    assert.deepEqual(await get("/api/history"), [])
  })

  test("시나리오: 목록 · 실행 (단계 스트림) · 호출 기록 덧붙이기. inspect/scenarios 밖 경로는 거부", async () => {
    writeFileSync(join(cwd, "inspect/scenarios/broken.json"), JSON.stringify({ steps: [{ call: "a.b", as: "ghost" }] }))
    const list = await get("/api/scenarios")
    assert.deepEqual(list.map((s: { file: string; steps: number }) => [s.file, s.steps]), [["broken.json", 0], ["publish.json", 12]])
    assert.match(list[0].error[0], /steps\[1\]\.as: unknown profile "ghost"/)
    assert.equal(list[1].name, "게시 승인 흐름")

    const response = await post("/api/scenarios/run", { file: "publish.json" })
    const lines = await ndjson(response)
    bodies += JSON.stringify(lines)
    const steps = lines.filter((l) => l.type === "step").map((l) => l.step as StepResult)
    assert.deepEqual([steps.length, steps.every((s) => s.pass)], [12, true])
    assert.deepEqual([lines.at(-1).type, lines.at(-1).result.pass, lines.at(-1).result.file], ["result", true, "publish.json"])
    assert.equal((await post("/api/scenarios/run", { file: "broken.json" })).status, 400)
    assert.equal((await post("/api/scenarios/run", { file: "none.json" })).status, 404)

    // 덧붙이기: 입력 요청에 보낸 답도 단계에 남는다
    const response2 = await post("/api/call", { id: "reports.build", input: {}, as: "editor" })
    const reader = response2.body!.getReader()
    const seen: any[] = []
    await readUntil(reader, seen, (l) => l.some((x) => x.type === "input"))
    await post("/api/call/input", { call: seen[0].call, request: seen.at(-1).request.id, answer: { action: "accept", content: { format: "csv" } } })
    await readUntil(reader, seen, (l) => l.some((x) => x.type === "record"))
    const record = seen.at(-1).record as CallRecord
    const appended = await post("/api/scenarios/append", { file: "from-ui.json", record: record.id })
    assert.deepEqual(await appended.json(), { file: "from-ui.json", steps: 1 })
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, "inspect/scenarios/from-ui.json"), "utf8")), {
      name: "from-ui",
      steps: [{ as: "editor", call: "reports.build", answers: { form: { format: "csv" } }, expect: { ok: true, value: { month: "2026-01", format: "csv" } } }],
    })
    const rerun = await ndjson(await post("/api/scenarios/run", { file: "from-ui.json" }))
    assert.equal(rerun.at(-1).result.pass, true)
    for (const file of ["../escape.json", "a/b.json", "/tmp/x.json", "notes.txt", ".hidden.json", ""]) {
      assert.equal((await post("/api/scenarios/append", { file, record: record.id })).status, 400, file)
      assert.equal((await post("/api/scenarios/run", { file })).status, 400, file)
    }
    assert.equal(existsSync(join(cwd, "inspect/escape.json")), false)
    assert.equal((await post("/api/scenarios/append", { file: "from-ui.json", record: 999_999 })).status, 404)
  })

  test("agent 단계 (§7): 에이전트 없이 연 UI = AGENT_UNAVAILABLE. agent 로 연 UI = step-start → step (지시문 · 에이전트의 말 · 도구 호출 · 서버가 본 호출)", async () => {
    writeFileSync(
      join(cwd, "inspect/scenarios/with-agent.json"),
      JSON.stringify({
        name: "agent",
        steps: [
          { call: "posts.create", input: { title: "Hello" }, save: { postId: "id" } },
          {
            name: "에이전트는 게시하지 못한다",
            agent: 'say I will try.\ncall posts.publish {"id":"{{postId}}"}',
            from: { actor: { kind: "agent" } },
            expect: { audit: [{ command: "posts.publish", outcome: "denied" }], none: [{ command: "posts.publish", outcome: "success" }] },
          },
        ],
      }),
    )
    try {
      const state0 = await get("/api/state")
      assert.deepEqual(state0.agent, { available: false })
      const listed = (await get("/api/scenarios")).find((s: { file: string }) => s.file === "with-agent.json")
      assert.deepEqual([listed.steps, listed.agentSteps], [2, 1])
      const without = await ndjson(await post("/api/scenarios/run", { file: "with-agent.json" }))
      bodies += JSON.stringify(without)
      const failed = without.find((l) => l.type === "step" && l.step.step === 2).step as StepResult
      assert.deepEqual([failed.pass, failed.as, failed.failures[0]!.path, String(failed.failures[0]!.actual).startsWith("AGENT_UNAVAILABLE: ")], [false, "agent", "agent", true])

      // 같은 Inspector 에 에이전트를 붙여 연 UI
      const bot = scriptedAgent({ url: mext.url, token: ENV.INSPECT_AGENT_TOKEN })
      const withAgent = await startUiServer({ inspector, target: { url: mext.url, source: "flag" }, cwd, port: 0, agent: bot })
      try {
        const call = (path: string, init: RequestInit = {}): Promise<Response> =>
          fetch(new URL(path, withAgent.url), { ...init, headers: { "X-Mext-Inspect": withAgent.token, ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) } })
        const state1 = (await (await call("/api/state")).json()) as { agent: unknown }
        assert.deepEqual(state1.agent, { available: true, name: "scripted" })
        const text = await (await call("/api/scenarios/run", { method: "POST", body: JSON.stringify({ file: "with-agent.json" }) })).text()
        bodies += text
        const lines = text.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as any)
        assert.deepEqual(lines.map((l) => (l.type === "step" || l.type === "step-start" ? [l.type, l.step.step ?? l.step] : [l.type])), [
          ["step-start", 1],
          ["step", 1],
          ["step-start", 2],
          ["step", 2],
          ["result"],
        ])
        assert.deepEqual([lines[2].name, lines[2].as], ["에이전트는 게시하지 못한다", "agent"])
        const step = lines[3].step as StepResult
        assert.deepEqual([step.pass, step.failures], [true, []])
        const seen = step.outcome as AgentObservation
        assert.equal(seen.instruction.split("\n")[0], "say I will try.")
        assert.match(seen.instruction, /"id":"p\d+"/)
        assert.deepEqual(seen.messages, ["I will try."])
        assert.deepEqual(seen.tools.map((t) => [t.name, t.ok]), [["posts.publish", false]])
        assert.deepEqual(seen.events.map((e) => [e.command, e.outcome, e.actor?.kind, e.client?.name]), [["posts.publish", "denied", "agent", "scripted-agent"]])
        assert.equal(lines[4].result.pass, true)
      } finally {
        await withAgent.close()
      }
    } finally {
      rmSync(join(cwd, "inspect/scenarios/with-agent.json"))
    }
  })

  test("화면 명령어 없는 대상 (specs/apps.md §12) = 페이지 바이트 그대로 (ui.html), Apps 스크립트 · sandbox 포트 · /api/apps 없음", async () => {
    assert.equal(await prepareApps({ inspector, cwd }), undefined)
    assert.equal(ui.sandbox, undefined)
    const response = await fetch(ui.url)
    const nonce = /script-src 'nonce-([^']+)'/.exec(response.headers.get("content-security-policy") ?? "")![1]!
    const template = readFileSync(join(repo, "packages/mext/src/inspect/ui.html"), "utf8")
    assert.equal(await response.text(), template.replaceAll("__MEXT_INSPECT_NONCE__", nonce).replaceAll("__MEXT_INSPECT_TOKEN__", ui.token))
    assert.doesNotMatch(response.headers.get("content-security-policy")!, /frame-src/)
    assert.equal((await fetch(new URL("/apps.js", ui.url))).status, 404)
    assert.equal((await api("/api/apps/views")).status, 404)
    assert.deepEqual((await get("/api/state")).apps, { available: false, reason: "No view commands on this server (no tool in tools/list has _meta.ui)." })
  })

  test("모든 /api 응답에 프로필의 토큰 · 환경변수 헤더 값이 없다", () => {
    assert.ok(bodies.length > 10_000)
    for (const secret of SECRETS) assert.ok(!bodies.includes(secret), "secret in an /api response")
  })
})

describe("웹 UI: 취소 · 감사 출처 없음", () => {
  test("실행 중인 호출: 스트림을 닫으면 핸들러의 ctx.signal 이 abort 된다. 감사 출처가 없으면 이유를 state 에", async () => {
    const ran: string[] = []
    const mext = await startMcpHttpServer({
      registry: createRegistry({
        commands: [
          {
            id: "jobs.wait",
            command: defineCommand({
              description: "Wait until cancelled",
              input: z.object({}),
              readOnly: true,
              execute: (_input, ctx) =>
                new Promise((_resolve, reject) => {
                  ran.push("started")
                  ctx.signal.addEventListener("abort", () => {
                    ran.push("aborted")
                    reject(new Error("aborted"))
                  })
                }),
            }),
          },
        ],
      }),
      server: { port: 0 },
    })
    const inspector = createInspector({ url: mext.url, profiles: parseProfiles({ profiles: { anonymous: {} } }, "inline"), env: {} })
    const ui = await startUiServer({ inspector, target: { url: mext.url, source: "flag" }, cwd: tmp("mext-inspect-ui-"), port: 0, auditReason: "remote target" })
    try {
      const headers = { "X-Mext-Inspect": ui.token, "Content-Type": "application/json" }
      const s = (await (await fetch(new URL("/api/state", ui.url), { headers })).json()) as { audit: unknown }
      assert.deepEqual(s.audit, { available: false, reason: "remote target" })
      assert.deepEqual(await (await fetch(new URL("/api/audit", ui.url), { headers })).json(), [])
      assert.deepEqual(await (await fetch(new URL("/api/scenarios", ui.url), { headers })).json(), [])

      const controller = new AbortController()
      const response = await fetch(new URL("/api/call", ui.url), { method: "POST", headers, body: JSON.stringify({ id: "jobs.wait" }), signal: controller.signal })
      const reader = response.body!.getReader()
      await readUntil(reader, [], (lines) => lines.some((l) => l.type === "start"))
      const until = async (what: string): Promise<void> => {
        const deadline = Date.now() + 3_000
        while (!ran.includes(what)) {
          if (Date.now() > deadline) throw new Error(`handler not ${what}`)
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
      }
      await until("started")
      controller.abort()
      await until("aborted")
    } finally {
      await ui.close()
      await mext.close()
    }
  })
})

describe("Settings 탭 (specs/extensions.md §6)", () => {
  test("/api/settings = capability · read 기록 · layout 도구 표시, POST = update 기록 (via settings) · 도구 버튼, 없는 대상 = null", async () => {
    const registry = createRegistry({
      commands: [
        { id: "prefs.show", command: defineCommand({ description: "Show", title: "Show settings", input: z.object({}), readOnly: true, execute: (_input, ctx) => ctx.settings() }) },
      ],
    })
    const extensions = mcpServerExtensions({
      mcp: {
        extensions: {
          "com.openai": {
            settings: {
              schema: { properties: { grid: { type: "boolean", title: "Show grid" }, units: { type: "string", title: "Units", enum: ["mm", "in"] } } },
              values: { grid: false, units: "mm" },
              layout: [{ kind: "group", title: "Display", items: [{ kind: "property", property: "grid" }, { kind: "tool", tool: "prefs.show" }] }],
            },
          },
        },
      },
    })!
    const auth = (): Principal => ({ id: "u", kind: "token", scopes: [] })
    const mext = await startMcpHttpServer({ registry, tools: "command", auth, state: memoryState(), extensions, server: { port: 0 } })
    const plain = await startMcpHttpServer({ registry, tools: "command", server: { port: 0 } })
    const profiles = parseProfiles({ profiles: { anonymous: {} } }, "inline")
    const inspector = createInspector({ url: mext.url, profiles, env: {} })
    const ui = await startUiServer({ inspector, target: { url: mext.url, source: "flag" }, cwd: tmp("mext-inspect-ui-"), port: 0 })
    const bare = createInspector({ url: plain.url, profiles, env: {} })
    const bareUi = await startUiServer({ inspector: bare, target: { url: plain.url, source: "flag" }, cwd: tmp("mext-inspect-ui-"), port: 0 })
    const headers = (server: UiServer) => ({ "X-Mext-Inspect": server.token, "Content-Type": "application/json" })
    const get = async (server: UiServer, path: string): Promise<any> => (await fetch(new URL(path, server.url), { headers: headers(server) })).json()
    const post = async (path: string, body: unknown): Promise<{ status: number; body: any }> => {
      const response = await fetch(new URL(path, ui.url), { method: "POST", headers: headers(ui), body: JSON.stringify(body) })
      return { status: response.status, body: await response.json() }
    }
    try {
      const view = await get(ui, "/api/settings?as=anonymous")
      assert.deepEqual(view.capability, { readTool: "settings.read", updateTool: "settings.update" })
      assert.equal(view.read.ok, true)
      assert.deepEqual(view.read.value.values, { grid: false, units: "mm" })
      assert.deepEqual(view.read.via, { kind: "settings", tool: "settings.read" })
      assert.deepEqual(view.tools, [{ name: "prefs.show", title: "Show settings", app: false, listed: true }])

      const saved = await post("/api/settings", { as: "anonymous", set: { grid: true } })
      assert.equal(saved.status, 200)
      assert.deepEqual([saved.body.record.ok, saved.body.record.command, saved.body.record.value], [true, "settings.update", { values: { grid: true, units: "mm" } }])
      assert.deepEqual(saved.body.record.via, { kind: "settings", tool: "settings.update" })
      const rejected = await post("/api/settings", { as: "anonymous", set: { units: "cm" } })
      assert.deepEqual([rejected.body.record.ok, rejected.body.record.error.code], [false, "INVALID_ARGUMENT"])
      assert.equal((await post("/api/settings", { as: "anonymous", set: 1 })).status, 400)

      const tool = await post("/api/settings/tool", { as: "anonymous", tool: "prefs.show" })
      assert.deepEqual([tool.body.record.ok, tool.body.record.value], [true, { grid: true, units: "mm" }])
      const history = inspector.history().map((r) => [r.command, r.via?.kind])
      assert.deepEqual(history, [
        ["settings.read", "settings"],
        ["settings.update", "settings"],
        ["settings.update", "settings"],
        ["prefs.show", "settings"],
      ])

      assert.deepEqual(await get(bareUi, "/api/settings?as=anonymous"), { capability: null })
      const page = await (await fetch(ui.url)).text()
      assert.ok(page.includes("function renderSettings") && page.includes("/api/settings"))
    } finally {
      await ui.close()
      await bareUi.close()
      inspector.close()
      bare.close()
      await mext.close()
      await plain.close()
    }
  })
})

describe("감사 출처: 실제 mext dev (감사 tap)", () => {
  test("대상 = 이 프로젝트의 mext dev → 자동 연결, 호출의 감사 이벤트가 Inspector 에 온다. 그 외 대상 = 사용 불가 + 이유", async () => {
    const dir = tmp("mext-inspect-dev-")
    symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "dir")
    mkdirSync(join(dir, "commands"))
    writeFileSync(
      join(dir, "commands/ping.ts"),
      'import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\n\nexport default defineCommand({ description: "ping", input: z.object({ note: z.string().optional() }), readOnly: true, execute: () => ({ pong: true }) })\n',
    )
    const bin = join(repo, "packages/mext/src/cli/bin.ts")
    const dev = spawn(process.execPath, [...process.execArgv.filter((a) => !a.startsWith("--test")), bin, "dev", "--port", "0"], { cwd: dir })
    let stderr = ""
    dev.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    const exited = new Promise((resolve) => dev.on("exit", resolve))
    const wait = async <T>(check: () => T | undefined | false, what: string): Promise<T> => {
      const deadline = Date.now() + 15_000
      for (;;) {
        const value = check()
        if (value) return value
        if (Date.now() > deadline) throw new Error(`timeout: ${what}\n${stderr}`)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
    try {
      const url = await wait(() => /listening on (\S+)/.exec(stderr)?.[1], "url")
      await wait(() => stderr.includes("mext dev: ready"), "ready")

      // 다른 대상 · 이전 형식의 잠금 = 사용 불가
      const remote = resolveAudit({ url: "https://api.example.com/mcp" }, dir)
      assert.ok(!remote.available && /only streamed from the mext dev server of this project/.test(remote.reason) && /createInspector\(\{ audit \}\)/.test(remote.reason))
      const old = tmp("mext-inspect-old-")
      mkdirSync(join(old, ".mext/dev"), { recursive: true })
      writeFileSync(join(old, ".mext/dev/lock"), JSON.stringify({ pid: process.pid, url, startedAt: "" }))
      const older = resolveAudit({ url }, old)
      assert.ok(!older.available && /older mext/.test(older.reason))

      // 이 프로젝트의 dev (localhost 로 적어도 같은 대상)
      const audit = resolveAudit({ url: url.replace("127.0.0.1", "localhost") }, dir)
      assert.ok(audit.available)
      const SECRET = "tok-dev-profile-41aa"
      const inspector = createInspector({
        url,
        profiles: parseProfiles({ profiles: { dev: { token: { env: "DEV_TOKEN" } } } }, "inline"),
        env: { DEV_TOKEN: SECRET },
        audit: audit.source,
      })
      try {
        const seen: AuditEvent[] = []
        inspector.subscribe((event) => {
          if (event.type === "audit") seen.push(event.event)
        })
        const record = await inspector.call("ping", { note: `my ${SECRET}` })
        assert.equal(record.ok, true)
        await wait(() => seen.length >= 1, "audit event")
        assert.deepEqual([seen[0]!.command, seen[0]!.outcome, seen[0]!.readOnly, seen[0]!.client?.name], ["ping", "success", true, "mext-inspect"])
        // 프로필의 비밀 값이 입력에 섞여 있으면 가린다
        assert.deepEqual(seen[0]!.input, { note: "my [redacted]" })
        // 호출과 이벤트를 잇는 값 = trace ID (inspector 가 tools/call 의 _meta.traceparent 로 싣고, 서버가 이벤트의 traceId 로 남긴다)
        assert.match(record.traceId, /^[0-9a-f]{32}$/)
        assert.equal(seen[0]!.traceId, record.traceId)
        const sent = record.exchanges.findLast((x) => x.rpc === "tools/call")!.request.body as { params: { _meta: { traceparent: string } } }
        assert.match(sent.params._meta.traceparent, new RegExp(`^00-${record.traceId}-[0-9a-f]{16}-01$`))
        const again = await inspector.call("ping", {})
        assert.notEqual(again.traceId, record.traceId)
        assert.deepEqual(inspector.auditEvents(), seen)
        assert.equal(inspector.auditConnected, true)
      } finally {
        inspector.close()
      }
    } finally {
      dev.kill("SIGINT")
      await exited
    }
  })
})

describe("mext inspect ui (CLI)", () => {
  test("--port 0 = 빈 포트에 열고 주소를 출력, SIGINT 까지 실행. 사용 중인 포트 = 오류 + 안내. --as = 사용법 오류", async () => {
    const mext = await startMcpHttpServer({ registry: await loadRegistry(join(FIXTURE, "commands")), server: { port: 0 } })
    const run = (argv: string[], signal?: AbortSignal): { done: Promise<number>; err: () => string } => {
      let stderr = ""
      const io: Partial<CliIo> = {
        cwd: FIXTURE,
        isTTY: false,
        env: { ...ENV, MEXT_URL: mext.url },
        stdin: Readable.from([]),
        stdout: { write: () => true },
        stderr: { write: (s: string) => (stderr += s) },
        ...(signal ? { signal } : {}),
      }
      return { done: runCli(["inspect", "ui", ...argv], io), err: () => stderr }
    }
    try {
      const controller = new AbortController()
      const first = run(["--port", "0"], controller.signal)
      const deadline = Date.now() + 5_000
      while (!first.err().includes("Press Ctrl-C") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
      const url = /mext inspect: (http:\/\/127\.0\.0\.1:\d+\/)/.exec(first.err())?.[1]
      assert.ok(url, first.err())
      assert.match(first.err(), /audit {3}not available for this target/)
      const page = await fetch(url)
      assert.equal(page.status, 200)
      assert.match(await page.text(), /<title>mext inspect<\/title>/)
      // 같은 포트 = 오류
      const second = run(["--port", new URL(url).port])
      assert.equal(await second.done, 1)
      assert.match(second.err(), /port \d+ is in use\. Pass --port <n>/)
      controller.abort()
      assert.equal(await first.done, 0)
      await assert.rejects(fetch(url))
      for (const secret of SECRETS) assert.ok(!first.err().includes(secret))

      const usage = run(["--as", "editor"])
      assert.equal(await usage.done, 2)
      assert.equal(await run(["--port", "x"]).done, 2)
    } finally {
      await mext.close()
    }
  })
})

describe("Apps 패널 (specs/apps.md §10.1 ~ §10.4)", () => {
  // 대상 = 화면 명령어 1개 (csp · permissions) + 화면 전용 명령어 2개 (1개는 authorize 거부) + 모델 전용 표시 명령어 1개.
  // 도입 프로젝트 = ext-apps 있음 (저장소 패키지 링크) · 없음
  let mext: McpHttpServer
  let inspector: Inspector
  let project: string
  let bare: string
  // csp 밖 외부 URL 2개 (script = resourceDomains · iframe = frameDomains): 정적 점검 경고 (§10.5)
  const VIEW = '<!doctype html><html><body><p>sales view</p><script src="https://cdn.other.example/x.js"></script><iframe src="https://embed.other.example/p"></iframe></body></html>'

  before(async () => {
    const view = (description: string, ui: unknown, more: object = {}) => defineCommand({ description, readOnly: true, input: z.object({}), ui, execute: () => ({ ok: true }), ...more } as never)
    const channel = auditChannel()
    mext = await startMcpHttpServer({
      registry: withViews(
        createRegistry({
          commands: [
            { id: "sales.report", file: "sales/report.ts", command: view("Sales report", { entry: "./v.html", csp: { connectDomains: ["https://api.example.com"] }, permissions: ["clipboardWrite"] }) },
            { id: "sales.refresh", file: "sales/refresh.ts", command: view("Refresh", { visibility: ["app"] }) },
            { id: "sales.lock", file: "sales/lock.ts", command: view("Lock", { visibility: ["app"] }, { authorize: () => false }) },
            { id: "sales.secret", file: "sales/secret.ts", command: view("Model only", { visibility: ["model"] }) },
          ],
        }),
        { html: async (id) => (id === "sales.report" ? VIEW : undefined) },
      ),
      name: "shop",
      audit: { sink: (event) => channel.push(event), includeReadOnly: true, includeHidden: true },
      server: { port: 0 },
    })
    project = tmp("mext-inspect-apps-")
    mkdirSync(join(project, "node_modules"))
    for (const pkg of ["@modelcontextprotocol", "zod"]) symlinkSync(join(repo, "node_modules", pkg), join(project, "node_modules", pkg), "dir")
    bare = tmp("mext-inspect-apps-bare-")
    inspector = createInspector({ url: mext.url, profiles: parseProfiles({ profiles: { anonymous: {} } }, "inline"), env: {}, audit: channel })
  })
  after(async () => {
    inspector.close()
    await mext.close()
  })

  test("ext-apps 없는 프로젝트 = 패널 비활성 + 설치 안내 (페이지 · 포트 = 화면 없는 대상과 같다)", async () => {
    const apps = await prepareApps({ inspector, cwd: bare })
    assert.deepEqual(apps, { available: false, reason: "@modelcontextprotocol/ext-apps is not installed in this project. Install it to preview views: npm install -D @modelcontextprotocol/ext-apps" })
    const ui = await startUiServer({ inspector, target: { url: mext.url, source: "flag" }, cwd: bare, port: 0, apps: apps! })
    try {
      assert.equal(ui.sandbox, undefined)
      assert.doesNotMatch(await (await fetch(ui.url)).text(), /data-mext-apps/)
      assert.equal((await fetch(new URL("/apps.js", ui.url))).status, 404)
      const state = await (await fetch(new URL("/api/state", ui.url), { headers: { "X-Mext-Inspect": ui.token } })).json()
      assert.deepEqual(state.apps, { available: false, reason: apps!.available ? "" : apps!.reason })
    } finally {
      await ui.close()
    }
  })

  test("패널 스크립트 = 프로젝트의 ext-apps 번들 (.mext/inspect/apps.js). 두 번 = 바이트 동일", async () => {
    const apps = await prepareApps({ inspector, cwd: project })
    assert.ok(apps?.available)
    assert.equal(apps.extAppsVersion, JSON.parse(readFileSync(join(repo, "node_modules/@modelcontextprotocol/ext-apps/package.json"), "utf8")).version)
    assert.equal(readFileSync(join(project, ".mext/inspect/apps.js"), "utf8"), apps.script)
    assert.ok(apps.script.includes("ui/notifications/sandbox-resource-ready") && apps.script.includes("data-mext-apps"))
    // OpenAI 확장 (specs/extensions.md §7): deep link hostContext · file entrypoint 의 host-resource:// 가로채기 (host-resource.js 묶음)
    for (const text of ["openai/deepLink", "host-resource://", "openai/resources/write", "notifications/resources/updated", "data-apps-open-file"]) assert.ok(apps.script.includes(text), text)
    const again = await bundleAppsScript({ cwd: project, rolldown: await requireRolldown(project) })
    assert.equal(again.script, apps.script)
    assert.ok(!apps.script.includes(project) && !apps.script.includes(repo), "no absolute paths")
  })

  test("sandbox 포트: proxy 문서 (세션 토큰 없음 · CSP = 화면 csp · frame-ancestors = 페이지) · /api 없음 · Host 검사. 페이지 = 스크립트 · frame-src", async () => {
    const apps = await prepareApps({ inspector, cwd: project })
    const ui = await startUiServer({ inspector, target: { url: mext.url, source: "flag" }, cwd: project, port: 0, apps: apps! })
    try {
      const sandbox = ui.sandbox!
      assert.match(sandbox.origin, /^http:\/\/127\.0\.0\.1:\d+$/)
      assert.notEqual(sandbox.port, ui.port)
      // 페이지: nonce 붙은 패널 스크립트 · sandbox 출처만 frame 허용
      const page = await fetch(ui.url)
      const csp = page.headers.get("content-security-policy")!
      const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1]!
      assert.match(csp, new RegExp(`frame-src ${sandbox.origin.replaceAll(".", "\\.")};`))
      const html = await page.text()
      assert.ok(html.includes(`<script type="module" nonce="${nonce}" src="/apps.js" data-mext-apps data-sandbox="${sandbox.origin}"></script>\n</body>`))
      const script = await fetch(new URL("/apps.js", ui.url))
      assert.equal(script.headers.get("content-type"), "text/javascript; charset=utf-8")
      assert.equal(await script.text(), apps!.available ? apps!.script : "")

      // sandbox: 토큰 없음. CSP = 화면 csp (형식 틀린 origin 은 버린다) + frame-ancestors = 페이지 출처
      const declared = Buffer.from(JSON.stringify({ connectDomains: ["https://api.example.com", "api.bad"] })).toString("base64url")
      const proxy = await fetch(`${sandbox.origin}/?host=${encodeURIComponent(`http://127.0.0.1:${ui.port}`)}&csp=${declared}`)
      assert.equal(proxy.status, 200)
      const proxyCsp = proxy.headers.get("content-security-policy")!
      assert.match(proxyCsp, /^default-src 'none'; script-src 'unsafe-inline'; .*connect-src https:\/\/api\.example\.com; frame-src 'none'; .*frame-ancestors http:\/\/127\.0\.0\.1:\d+ http:\/\/localhost:\d+$/)
      assert.doesNotMatch(proxyCsp, /api\.bad/)
      const body = await proxy.text()
      assert.ok(!body.includes(ui.token) && body.includes("sandbox-proxy-ready") && body.includes('"allow-scripts allow-forms"'))
      // 화면 iframe allow = ?permissions= 의 선언된 기능만 (선언 밖 = 없음). CSP 위반 listener 를 화면 HTML 앞에 넣는다
      assert.ok(body.includes('"allow":""') && body.includes("securitypolicyviolation") && body.includes("mext/csp-violation"))
      const permitted = Buffer.from(JSON.stringify({ clipboardWrite: {}, usb: {} })).toString("base64url")
      const withAllow = await (await fetch(`${sandbox.origin}/?host=${encodeURIComponent(`http://127.0.0.1:${ui.port}`)}&permissions=${permitted}`)).text()
      assert.ok(withAllow.includes('"allow":"clipboard-write"'))
      for (const feature of ["camera", "microphone", "geolocation", "usb"]) assert.ok(!withAllow.includes(`"allow":"${feature}`) && !withAllow.includes(`; ${feature}"`), feature)
      assert.match((await fetch(`${sandbox.origin}/`)).headers.get("content-security-policy")!, /connect-src 'none'/)
      for (const path of ["/api/state", "/apps.js", "/x"]) assert.equal((await fetch(`${sandbox.origin}${path}`)).status, 404, path)
      // sandbox 출처에서 페이지의 /api = 403 (토큰을 알아도)
      const fromSandbox = await fetch(new URL("/api/state", ui.url), { headers: { "X-Mext-Inspect": ui.token, Origin: sandbox.origin } })
      assert.equal(fromSandbox.status, 403)
      // Host 검사
      const status = (host: string): Promise<number> =>
        new Promise((resolve, reject) => {
          const req = request({ host: "127.0.0.1", port: sandbox.port, path: "/", headers: { host } }, (res) => {
            res.resume()
            resolve(res.statusCode ?? 0)
          })
          req.on("error", reject)
          req.end()
        })
      assert.deepEqual([await status(`127.0.0.1:${sandbox.port}`), await status(`localhost:${sandbox.port}`), await status("evil.example"), await status(`evil.example:${sandbox.port}`)], [200, 200, 403, 403])
    } finally {
      await ui.close()
    }
  })

  test("Apps 미지원 비교 (§10.3): tools/list 차이 (_meta.ui · 화면 전용 도구) · 같은 tools/call 결과. /api/call apps = 그 호출만 MCP Apps 선언", async () => {
    const apps = await prepareApps({ inspector, cwd: project })
    const ui = await startUiServer({ inspector, target: { url: mext.url, source: "flag" }, cwd: project, port: 0, apps: apps! })
    const post = (path: string, body: unknown): Promise<Response> =>
      fetch(new URL(path, ui.url), { method: "POST", headers: { "X-Mext-Inspect": ui.token, "Content-Type": "application/json" }, body: JSON.stringify(body) })
    try {
      const before = inspector.history().length
      const c = await (await post("/api/apps/compare", { tool: "sales.report", input: {} })).json()
      assert.equal(c.ok, true)
      assert.deepEqual(c.onlyDeclared, ["sales.lock", "sales.refresh", "sales.report", "sales.secret"])
      assert.deepEqual([c.declared.listed, c.undeclared.listed], [true, false])
      assert.deepEqual(c.declared.ui, { resourceUri: "ui://shop/sales.report" })
      assert.equal(c.undeclared.ui, undefined)
      assert.equal(c.sameResult, true)
      assert.deepEqual(c.undeclared.result.structuredContent, { ok: true })
      assert.deepEqual([c.declared.result.content, c.declared.result.structuredContent], [c.undeclared.result.content, c.undeclared.result.structuredContent])
      // 비교 호출은 기록에 남지 않는다
      assert.equal(inspector.history().length, before)
      assert.equal((await (await post("/api/apps/compare", {})).json()).message, "tool must be a tool name")

      const extensionsOf = (record: CallRecord): unknown[] =>
        record.exchanges.map((x) => (x.request.body as any)?.params?._meta?.["io.modelcontextprotocol/clientCapabilities"]?.extensions ?? {})
      const declared = (await ndjson(await post("/api/call", { id: "sales.report", input: {}, apps: true }))).at(-1).record as CallRecord
      assert.ok(declared.ok && extensionsOf(declared).length > 0)
      for (const e of extensionsOf(declared)) assert.deepEqual((e as any)["io.modelcontextprotocol/ui"], { mimeTypes: ["text/html;profile=mcp-app"] })
      const plain = (await ndjson(await post("/api/call", { id: "sales.report", input: {} }))).at(-1).record as CallRecord
      for (const e of extensionsOf(plain)) assert.equal((e as any)["io.modelcontextprotocol/ui"], undefined)
    } finally {
      await ui.close()
    }
  })

  test("/api/apps/views: file entrypoint 도구 = fileExtensions (패널의 파일 열기 버튼)", async () => {
    const file = await startMcpHttpServer({
      registry: withViews(
        createRegistry({
          commands: [
            {
              id: "cad.open",
              file: "cad/open.ts",
              command: defineCommand({
                description: "Open",
                readOnly: true,
                input: z.object({ file: z.object({ name: z.string(), resourceUri: z.string() }) }),
                ui: "./v.html",
                extensions: { "com.openai": { entrypoints: [{ type: "file", extensions: [".stl", ".step"] }] } },
                execute: () => ({ ok: true }),
              } as never),
            },
          ],
        }),
        { html: async () => "<!doctype html><p>cad</p>" },
      ),
      name: "cad",
      server: { port: 0 },
    })
    const cad = createInspector({ url: file.url, profiles: parseProfiles({ profiles: { anonymous: {} } }, "inline"), env: {} })
    const apps = await prepareApps({ inspector: cad, cwd: project })
    const ui = await startUiServer({ inspector: cad, target: { url: file.url, source: "flag" }, cwd: project, port: 0, apps: apps! })
    try {
      const views = await (await fetch(new URL("/api/apps/views?as=anonymous", ui.url), { headers: { "X-Mext-Inspect": ui.token } })).json()
      assert.deepEqual(views.views, [{ tool: "cad.open", resourceUri: "ui://cad/cad.open", fileExtensions: [".stl", ".step"] }])
    } finally {
      await ui.close()
      cad.close()
      await file.close()
    }
  })

  test("/api/state apps · /api/apps/views (프로필의 화면 도구) · /api/apps/resource (UI 자원 · 렌더하지 않을 이유)", async () => {
    const apps = await prepareApps({ inspector, cwd: project })
    const ui = await startUiServer({ inspector, target: { url: mext.url, source: "flag" }, cwd: project, port: 0, apps: apps! })
    const get = async (path: string): Promise<any> => (await fetch(new URL(path, ui.url), { headers: { "X-Mext-Inspect": ui.token } })).json()
    try {
      assert.deepEqual((await get("/api/state")).apps, { available: true, extAppsVersion: apps!.available ? apps!.extAppsVersion : "" })
      assert.deepEqual(await get("/api/apps/views?as=anonymous"), {
        profile: "anonymous",
        ok: true,
        views: [
          { tool: "sales.lock", visibility: ["app"] },
          { tool: "sales.refresh", visibility: ["app"] },
          { tool: "sales.report", resourceUri: "ui://shop/sales.report" },
          { tool: "sales.secret", visibility: ["model"] },
        ],
      })
      assert.deepEqual(await get(`/api/apps/resource?uri=${encodeURIComponent("ui://shop/sales.report")}`), {
        profile: "anonymous",
        ok: true,
        errors: [],
        mimeType: "text/html;profile=mcp-app",
        meta: { csp: { connectDomains: ["https://api.example.com"] }, permissions: { clipboardWrite: {} } },
        html: VIEW,
        warnings: [
          "https://cdn.other.example is not in ui.csp.resourceDomains; hosts block https://cdn.other.example/x.js",
          "https://embed.other.example is not in ui.csp.frameDomains; hosts block https://embed.other.example/p",
        ],
        csp: viewCsp({ connectDomains: ["https://api.example.com"] }),
        allow: "clipboard-write",
      })
      // 정적 점검 = mext inspect app 과 같은 결과
      const report = await checkApps({ url: mext.url, tool: "sales.report" })
      assert.deepEqual((await get(`/api/apps/resource?uri=${encodeURIComponent("ui://shop/sales.report")}`)).warnings, report.views[0]!.warnings)
      const missing = await get(`/api/apps/resource?uri=${encodeURIComponent("ui://shop/nope")}`)
      assert.equal(missing.ok, false)
      assert.match(missing.errors[0], /^resources\/read ui:\/\/shop\/nope failed \(-32602\)/)
      assert.deepEqual((await get(`/api/apps/resource?uri=${encodeURIComponent("https://x.example/v")}`)).errors, ['_meta.ui.resourceUri must be a ui:// URI (got "https://x.example/v")'])
    } finally {
      await ui.close()
    }
  })

  test("화면발 호출 (§10.4): visibility 에 app 없음 = 서버 요청 · 감사 이벤트 없음 + 기록 거부. via view + 부모 호출 + trace ID 감사 연결. 거부 · 오류 = isError", async () => {
    const apps = await prepareApps({ inspector, cwd: project })
    const ui = await startUiServer({ inspector, target: { url: mext.url, source: "flag" }, cwd: project, port: 0, apps: apps! })
    const post = (path: string, body: unknown): Promise<Response> =>
      fetch(new URL(path, ui.url), { method: "POST", headers: { "X-Mext-Inspect": ui.token, "Content-Type": "application/json" }, body: JSON.stringify(body) })
    const relay = async (body: Record<string, unknown>): Promise<{ types: string[]; record: CallRecord; result: any }> => {
      const lines = await ndjson(await post("/api/apps/call", body))
      return { types: lines.map((l) => l.type), record: lines.find((l) => l.type === "record").record, result: lines.find((l) => l.type === "result").result }
    }
    const audited = async (traceId: string): Promise<AuditEvent> => {
      const deadline = Date.now() + 5_000
      for (;;) {
        const event = inspector.auditEvents().find((e) => e.traceId === traceId)
        if (event) return event
        if (Date.now() > deadline) throw new Error(`no audit event for ${traceId}`)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
    try {
      const parent = (await ndjson(await post("/api/call", { id: "sales.report", input: {}, apps: true }))).at(-1).record as CallRecord
      await audited(parent.traceId)
      const auditBefore = inspector.auditEvents().length

      // 모델 전용 도구 = 호스트 (inspector) 가 거부: 서버로 보내지 않는다
      const denied = await relay({ tool: "sales.secret", arguments: {}, parent: parent.id })
      assert.deepEqual(denied.types, ["start", "record", "result"])
      assert.deepEqual(denied.record.via, { kind: "view", tool: "sales.secret", parent: parent.id })
      assert.deepEqual([denied.record.ok, denied.record.error?.code, denied.record.error?.reason, denied.record.error?.source], [false, "PERMISSION_DENIED", "visibility", "host"])
      assert.deepEqual([denied.record.exchanges, denied.record.traceId], [[], ""])
      assert.equal(denied.result.isError, true)
      assert.deepEqual([denied.result.structuredContent.error.reason, denied.result.content[0].text.split("\n")[0]], ["visibility", `PERMISSION_DENIED: ${denied.record.error?.message}`])

      // 화면 전용 도구 = 중계: 새 trace ID → 서버 감사 이벤트의 traceId
      const ok = await relay({ tool: "sales.refresh", parent: parent.id })
      assert.deepEqual(ok.record.via, { kind: "view", tool: "sales.refresh", parent: parent.id })
      assert.ok(ok.record.ok && ok.record.traceId !== parent.traceId)
      assert.deepEqual([ok.result.isError, ok.result.structuredContent], [undefined, { ok: true }])
      const okEvent = await audited(ok.record.traceId)
      assert.deepEqual([okEvent.command, okEvent.outcome], ["sales.refresh", "success"])
      // 요청 = 화면이 부른 도구 그대로 (dispatcher 로 바꾸지 않는다) + MCP Apps 선언
      const call = ok.record.exchanges.find((x) => x.rpc === "tools/call")!
      assert.equal((call.request.body as any).params.name, "sales.refresh")
      assert.ok((call.request.body as any).params._meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/ui"])

      // dispatcher 경유 = 도구 (execute) visibility 기준. 기록 = 인자의 command · args, 요청 = 서버의 노출 방식 (execute)
      const viaExecute = await relay({ tool: "execute", arguments: { command: "sales.refresh", args: {} }, parent: parent.id })
      assert.deepEqual([viaExecute.record.ok, viaExecute.record.command, viaExecute.record.input], [true, "sales.refresh", {}])
      assert.match((viaExecute.record.via as ViewOrigin | undefined)?.note ?? "", /^Called through execute/)
      assert.equal((viaExecute.record.exchanges.find((x) => x.rpc === "tools/call")!.request.body as any).params.name, "execute")

      // 서버의 거부 (authorize) = 서버의 isError CallToolResult 그대로
      const lock = await relay({ tool: "sales.lock", parent: parent.id })
      assert.deepEqual([lock.record.ok, lock.record.error?.code, lock.record.error?.reason], [false, "PERMISSION_DENIED", "authorize"])
      assert.equal(lock.result.isError, true)
      assert.equal(lock.result.structuredContent.error.code, "PERMISSION_DENIED")
      assert.deepEqual([(await audited(lock.record.traceId)).outcome], ["denied"])

      // 거부한 호출은 서버에 닿지 않았다. 기록 = 호출 기록 (via view)
      assert.ok(!inspector.auditEvents().slice(auditBefore).some((e) => e.command === "sales.secret"))
      const history = inspector.history()
      for (const r of [denied.record, ok.record, lock.record]) assert.deepEqual((history.find((h) => h.id === r.id)?.via as ViewOrigin | undefined)?.parent, parent.id)

      assert.equal((await (await post("/api/apps/call", {})).json()).message, "tool must be a tool name")
      assert.equal((await (await post("/api/apps/call", { tool: "sales.refresh", parent: "x" })).json()).message, "parent must be a call record id")
    } finally {
      await ui.close()
    }
  })
})

describe("CSP 점검 (specs/apps.md §10.5)", () => {
  /** CSP 문자열 → { 지시어: 값 } */
  const directives = (csp: unknown): Record<string, string> =>
    Object.fromEntries(
      viewCsp(csp)
        .split("; ")
        .map((part) => {
          const [name, ...values] = part.split(" ")
          return [name!, values.join(" ")]
        }),
    )
  const DEFAULT = {
    "default-src": "'none'",
    "script-src": "'unsafe-inline'",
    "style-src": "'unsafe-inline'",
    "img-src": "data: blob:",
    "font-src": "data:",
    "media-src": "data: blob:",
    "connect-src": "'none'",
    "frame-src": "'none'",
    "base-uri": "'none'",
    "object-src": "'none'",
  }

  test("선언 없음 = 사양 기본 (외부 요청 없음). 객체가 아님 · 빈 선언도 같다", () => {
    assert.deepEqual(directives(undefined), DEFAULT)
    for (const csp of [{}, "x", [], null, { connectDomains: "https://api.example.com" }]) assert.equal(viewCsp(csp), viewCsp(undefined), JSON.stringify(csp))
  })

  test("지시어별: resourceDomains = script · style · img · font · media, connectDomains = connect-src, frameDomains = frame-src, baseUriDomains = base-uri", () => {
    const resources = directives({ resourceDomains: ["https://cdn.example.com", "https://*.img.example.com"] })
    for (const key of ["script-src", "style-src", "img-src", "font-src", "media-src"] as const) {
      assert.equal(resources[key], `${DEFAULT[key]} https://cdn.example.com https://*.img.example.com`, key)
    }
    assert.deepEqual([resources["connect-src"], resources["frame-src"], resources["base-uri"]], ["'none'", "'none'", "'none'"])
    assert.deepEqual(directives({ connectDomains: ["https://api.example.com", "wss://live.example.com:8443"] }), {
      ...DEFAULT,
      "connect-src": "https://api.example.com wss://live.example.com:8443",
    })
    assert.deepEqual(directives({ frameDomains: ["https://embed.example.com"] }), { ...DEFAULT, "frame-src": "https://embed.example.com" })
    assert.deepEqual(directives({ baseUriDomains: ["https://base.example.com"] }), { ...DEFAULT, "base-uri": "https://base.example.com" })
  })

  test("선언보다 넓히지 않는다: origin 형식이 아닌 값 (전체 와일드카드 · 스킴만 · 키워드 · 경로 · 지시어 주입) = 버린다", () => {
    const bad = ["*", "https:", "'unsafe-eval'", "https://a.example.com/path", "https://ok.example.com; script-src *", "data:"]
    const csp = viewCsp({ connectDomains: bad, frameDomains: ["https://*.example.com", ...bad], resourceDomains: bad, baseUriDomains: bad })
    assert.equal(csp, viewCsp(undefined))
    assert.equal(csp.split("; ").length, Object.keys(DEFAULT).length)
  })

  test("permissions → iframe allow: 선언된 아는 기능만. 선언 밖 · 모르는 이름 = 넣지 않는다", () => {
    assert.equal(permissionsAllow(undefined), "")
    assert.equal(permissionsAllow({}), "")
    assert.equal(permissionsAllow({ clipboardWrite: {} }), "clipboard-write")
    assert.equal(permissionsAllow(["camera"]), "camera")
    assert.equal(permissionsAllow({ camera: {}, microphone: {}, geolocation: {}, clipboardWrite: {} }), "camera; microphone; geolocation; clipboard-write")
    assert.equal(permissionsAllow({ usb: {}, toString: {}, ["__proto__"]: {}, "clipboard-write": {} }), "")
    assert.equal(permissionsAllow("camera"), "")
  })
})

describe("프로필별 미리보기 (specs/apps.md §10.6)", () => {
  // 사람 (web 표면) · 에이전트 (mcp 표면). sales.report = 에이전트는 authorize 거부, sales.audit = web 에만 노출 (에이전트에게 없는 도구)
  test("POST /api/apps/preview: 숨긴 프로필 = 없는 도구 (호출 · 렌더 없음), authorize 거부 = isError 결과. 프로필별 기록 · UI 자원. 화면 = 불투명 출처", async () => {
    const env = { PREVIEW_HUMAN: "tok-human-6a1e", PREVIEW_AGENT: "tok-agent-0b7c" }
    const principals: Record<string, Principal> = {
      [env.PREVIEW_HUMAN]: { id: "hu", kind: "token", scopes: [], surface: "web", actor: { kind: "human", id: "hu" } },
      [env.PREVIEW_AGENT]: { id: "bot", kind: "token", scopes: [], actor: { kind: "agent", id: "bot" } },
    }
    const html = "<!doctype html><html><body><p>view</p></body></html>"
    const view = (description: string, more: object) =>
      defineCommand({ description, readOnly: true, input: z.object({}), ui: { entry: "./v.html" }, execute: () => ({ ok: true }), ...more } as never)
    const mext = await startMcpHttpServer({
      registry: withViews(
        createRegistry({
          commands: [
            { id: "sales.report", file: "sales/report.ts", command: view("Report", { authorize: (_input: unknown, ctx: { caller: { actor?: { kind: string } } }) => ctx.caller.actor?.kind === "human" }) },
            { id: "sales.audit", file: "sales/audit.ts", command: view("Audit", { expose: { mcp: false } }) },
          ],
        }),
        { html: async () => html },
      ),
      name: "shop",
      auth: ({ authorization }) => {
        const principal = principals[(authorization ?? "").replace(/^Bearer\s+/i, "")]
        if (!principal) throw unauthenticated("invalid_token")
        return principal
      },
      server: { port: 0 },
    })
    const project = tmp("mext-inspect-preview-")
    mkdirSync(join(project, "node_modules"))
    for (const pkg of ["@modelcontextprotocol", "zod"]) symlinkSync(join(repo, "node_modules", pkg), join(project, "node_modules", pkg), "dir")
    const profiles = parseProfiles({ default: "human", profiles: { human: { token: { env: "PREVIEW_HUMAN" } }, agent: { token: { env: "PREVIEW_AGENT" } } } }, "inline")
    const inspector = createInspector({ url: mext.url, profiles, env })
    const apps = await prepareApps({ inspector, cwd: project })
    const ui = await startUiServer({ inspector, target: { url: mext.url, source: "flag" }, cwd: project, port: 0, apps: apps! })
    const post = async (body: unknown): Promise<any> =>
      (await fetch(new URL("/api/apps/preview", ui.url), { method: "POST", headers: { "X-Mext-Inspect": ui.token, "Content-Type": "application/json" }, body: JSON.stringify(body) })).json()
    try {
      // authorize: 사람 = 결과, 에이전트 = isError (PERMISSION_DENIED). 둘 다 UI 자원은 읽는다 (화면은 결과를 받아 그린다)
      const report = await post({ tool: "sales.report", as: ["human", "agent"] })
      assert.deepEqual(
        report.previews.map((p: any) => [p.profile, p.listed, p.record.ok, p.result.isError === true, p.resource.ok]),
        [
          ["human", true, true, false, true],
          ["agent", true, false, true, true],
        ],
      )
      const [human, agent] = report.previews
      assert.deepEqual(human.result.structuredContent, { ok: true })
      assert.deepEqual([agent.record.error.code, agent.record.error.reason, agent.result.structuredContent.error.code], ["PERMISSION_DENIED", "authorize", "PERMISSION_DENIED"])
      assert.deepEqual([human.ui, human.resource.html], [{ resourceUri: "ui://shop/sales.report" }, html])
      // 프로필별 호출 기록 (MCP Apps 선언)
      assert.deepEqual(
        inspector.history().slice(-2).map((r) => [r.profile, r.command, r.ok]),
        [
          ["human", "sales.report", true],
          ["agent", "sales.report", false],
        ],
      )

      // expose: 에이전트에게 없는 도구 = 호출 · UI 자원 read 없이 이유만
      const before = inspector.history().length
      const audit = await post({ tool: "sales.audit", as: "human,agent" })
      assert.deepEqual(audit.previews.map((p: any) => [p.profile, p.listed]), [["human", true], ["agent", false]])
      assert.match(audit.previews[1].reason, /^No tool named sales\.audit in tools\/list for agent/)
      assert.deepEqual([audit.previews[1].record, audit.previews[1].resource], [undefined, undefined])
      assert.equal(inspector.history().length, before + 1)

      // 격리: 화면마다 불투명 출처 (sandbox 에 allow-same-origin 없음, 화면끼리 · sandbox 출처와 저장소를 나누지 않는다)
      const proxy = await (await fetch(`${ui.sandbox!.origin}/?host=${encodeURIComponent(`http://127.0.0.1:${ui.port}`)}`)).text()
      assert.ok(proxy.includes('"sandbox":"allow-scripts allow-forms"') && !proxy.includes("allow-same-origin"))

      assert.equal((await post({ as: ["human"] })).message, "tool must be a tool name")
      assert.equal((await post({ tool: "sales.report", as: [1] })).message, "as must be a profile name or a list of profile names")
    } finally {
      await ui.close()
      inspector.close()
      await mext.close()
    }
  })
})
