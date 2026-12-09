import { after, before, beforeEach, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { ANONYMOUS, loadRegistry, runCli, startMcpHttpServer, unauthenticated, type CliIo, type McpHttpServer, type Principal, type ToolExposure } from "@obov/mext"
import {
  createInspector,
  devEventsSource,
  eventsChannel,
  InspectUsageError,
  loadProfiles,
  loadScenario,
  parseProfiles,
  parseScenario,
  ProfileFileError,
  resolveEvents,
  resolveTarget,
  runScenario,
  ScenarioFileError,
  type CallRecord,
  type EventObservation,
  type Inspector,
} from "@obov/mext/inspect"
import { state } from "./fixtures/inspect/state.ts"

// inspector (specs/inspector.md §2 ~ §4): 호출자 프로필 · Inspector (호출 기록 · 비밀 값 가림) · 시나리오 · mext inspect CLI.
// 서버 = fixtures/inspect 의 명령어 (expose · scopes · authorize · 승인 · 확인 · 입력 요청)

const FIXTURE = join(import.meta.dirname, "fixtures/inspect")

/** 프로필 파일이 가리키는 환경변수 (테스트 값. INSPECT_MISSING_TOKEN 은 없다) */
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

async function serve(tools: ToolExposure): Promise<McpHttpServer> {
  return startMcpHttpServer({
    registry: await loadRegistry(join(FIXTURE, "commands")),
    tools,
    auth: ({ authorization }) => {
      if (!authorization) return ANONYMOUS
      const principal = PRINCIPALS[authorization.replace(/^Bearer\s+/i, "")]
      if (!principal) throw unauthenticated("invalid_token")
      return principal
    },
    approval: { surfaces: { web: "client" } },
    server: { port: 0 },
  })
}

const reset = (): void => {
  state.posts.clear()
  state.ran.length = 0
}

describe("호출자 프로필 (§2)", () => {
  test("파일 읽기: 순서 · default · 환경변수 참조. 값은 표시용 목록에 없다", () => {
    const set = loadProfiles(FIXTURE, { env: ENV })
    assert.equal(set.default, "editor")
    assert.deepEqual(set.profiles.map((p) => p.name), ["anonymous", "editor", "reader", "intern", "agent", "plain", "offline"])
    const views = createInspector({ url: "http://127.0.0.1:9/mcp", profiles: set, env: ENV }).profiles()
    assert.deepEqual(views.find((v) => v.name === "editor"), {
      name: "editor",
      default: true,
      description: "사람 편집자 (web)",
      token: { env: "INSPECT_EDITOR_TOKEN", set: true },
      headers: [
        { name: "X-Trace", value: "t-1" },
        { name: "X-Api-Key", env: "INSPECT_EDITOR_KEY", set: true },
      ],
      available: true,
    })
    assert.deepEqual(views.find((v) => v.name === "offline"), {
      name: "offline",
      default: false,
      description: "환경변수 없음",
      token: { env: "INSPECT_MISSING_TOKEN", set: false },
      headers: [],
      available: false,
    })
    for (const secret of SECRETS) assert.ok(!JSON.stringify(views).includes(secret))
  })

  test("평문 토큰 · 평문 비밀 헤더 · 모르는 키 · 잘못된 이름 = 파일 오류 (한 번에)", () => {
    const bad = {
      extra: 1,
      default: "nope",
      profiles: {
        a: { token: "sk-plain-text" },
        b: { headers: { Authorization: "Bearer sk-plain", Cookie: "sid=1", "X-Ok": "fine" } },
        c: { tokn: { env: "X" } },
        Bad_Name: {},
        d: { token: { env: "has space" } },
      },
    }
    assert.throws(
      () => parseProfiles(bad, "/x/profiles.json"),
      (error: unknown) => {
        assert.ok(error instanceof ProfileFileError)
        assert.deepEqual(error.issues, [
          "extra: unknown key",
          'profiles.a.token: must be { "env": "<variable name>" }. Do not write token values in this file',
          'profiles.b.headers.Authorization: must be { "env": "<variable name>" }. Do not write secret header values in this file',
          'profiles.b.headers.Cookie: must be { "env": "<variable name>" }. Do not write secret header values in this file',
          "profiles.c.tokn: unknown key",
          "profiles.Bad_Name: profile name must be kebab-case",
          'profiles.d.token: must be { "env": "<variable name>" }',
          "default: must be one of the profile names ()",
        ])
        // 오류 메시지에 평문 값을 다시 싣지 않는다
        assert.ok(!error.message.includes("sk-plain"))
        return true
      },
    )
  })

  test("파일 없음 = 내장 프로필 default (MEXT_TOKEN 이 있으면 그 토큰). --profiles 로 지정한 파일이 없으면 오류", () => {
    const dir = mkdtempSync(join(tmpdir(), "mext-inspect-"))
    try {
      const without = loadProfiles(dir, { env: {} })
      assert.deepEqual([without.file, without.default, without.profiles.map((p) => [p.name, p.token])], [undefined, "default", [["default", undefined]]])
      const withToken = loadProfiles(dir, { env: { MEXT_TOKEN: "t" } })
      assert.deepEqual(withToken.profiles[0]!.token, { env: "MEXT_TOKEN" })
      assert.throws(() => loadProfiles(dir, { file: "nope.json", env: {} }), ProfileFileError)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("대상 서버 (§1)", () => {
  test("--url > MEXT_URL > mext dev (.mext/dev/lock). 셋 다 없음 = 오류", () => {
    const dir = mkdtempSync(join(tmpdir(), "mext-inspect-"))
    try {
      assert.throws(() => resolveTarget({ cwd: dir, env: {} }), InspectUsageError)
      mkdirSync(join(dir, ".mext/dev"), { recursive: true })
      writeFileSync(join(dir, ".mext/dev/lock"), JSON.stringify({ pid: process.pid, url: "http://127.0.0.1:3100/mcp", startedAt: new Date().toISOString() }))
      assert.deepEqual(resolveTarget({ cwd: dir, env: {} }), { url: "http://127.0.0.1:3100/mcp", source: "dev" })
      assert.deepEqual(resolveTarget({ cwd: dir, env: { MEXT_URL: "http://e/mcp" } }), { url: "http://e/mcp", source: "env" })
      assert.deepEqual(resolveTarget({ cwd: dir, env: { MEXT_URL: "http://e/mcp" }, url: "http://f/mcp" }), { url: "http://f/mcp", source: "flag" })
      assert.throws(() => resolveTarget({ cwd: dir, env: {}, url: "localhost:3000" }), /http\(s\) URL/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

for (const tools of ["execute", "split", "command"] as const satisfies readonly ToolExposure[]) {
  describe(`Inspector: tools ${tools}`, () => {
    let server: McpHttpServer
    let inspector: Inspector
    before(async () => {
      server = await serve(tools)
      inspector = createInspector({ url: server.url, profiles: loadProfiles(FIXTURE, { env: ENV }), env: ENV })
    })
    after(() => server.close())
    beforeEach(reset)

    test("프로필마다 보이는 목록이 다르다 (expose)", async () => {
      const ids = async (profile: string): Promise<string[]> => (await inspector.commands(profile)).commands.map((c) => c.id)
      const all = ["posts.approve", "posts.create", "posts.get", "posts.publish", "posts.remove", "reports.build", "whoami"]
      assert.deepEqual(await ids("editor"), all)
      assert.deepEqual(await ids("agent"), all.filter((id) => id !== "posts.approve"))
      assert.deepEqual(await ids("anonymous"), all.filter((id) => id !== "posts.approve"))
      const publish = (await inspector.commands("editor")).commands.find((c) => c.id === "posts.publish")!
      assert.deepEqual([publish.readOnly, publish.requiresConfirmation], [false, true])
    })

    test("같은 호출 · 다른 프로필 = 다른 결과 (scopes · authorize · 승인 · expose)", async () => {
      state.posts.set("p1", { id: "p1", title: "Hello", status: "draft" })
      const error = async (profile: string, id: string, confirmed = false): Promise<unknown> => {
        const record = await inspector.call(id, { id: "p1" }, { profile, confirmed })
        assert.equal(record.ok, false, JSON.stringify(record.value))
        return [record.error!.code, record.error!.reason]
      }
      assert.deepEqual(await error("reader", "posts.publish"), ["PERMISSION_DENIED", "scope"])
      assert.deepEqual(await error("intern", "posts.approve"), ["PERMISSION_DENIED", "authorize"])
      assert.deepEqual(await error("agent", "posts.approve"), ["UNKNOWN_COMMAND", undefined])
      assert.deepEqual(await error("editor", "posts.publish"), ["APPROVAL_REQUIRED", "unconfirmed"])
      assert.deepEqual(await error("agent", "posts.publish", true), ["APPROVAL_REQUIRED", "human_required"])
      assert.deepEqual(state.ran, [])
      const ok = await inspector.call("posts.publish", { id: "p1" }, { profile: "editor", confirmed: true })
      assert.deepEqual([ok.ok, ok.value, ok.confirmed], [true, { id: "p1", status: "published", surface: "web" }, true])
      assert.deepEqual(state.ran, ["publish:p1"])
    })

    test("호출 기록: 원시 요청 · 응답. 토큰 · 환경변수 헤더 값은 어디에도 없고 [redacted] 로 나온다", async () => {
      // 입력에 토큰 값을 그대로 넣어도 (서버가 그대로 돌려줘도) 기록에서 가려진다
      const record = await inspector.call("whoami", { echo: `my token is ${ENV.INSPECT_EDITOR_TOKEN}` }, { profile: "editor" })
      assert.equal(record.ok, true)
      assert.deepEqual(record.value, { id: "ed", surface: "web", actor: { kind: "human", id: "ed" }, client: "mext-inspect", echo: "my token is [redacted]" })
      assert.deepEqual(record.input, { echo: "my token is [redacted]" })
      const text = JSON.stringify(inspector.history())
      for (const secret of SECRETS) assert.ok(!text.includes(secret), "secret in history")
      const call = record.exchanges.findLast((x) => x.rpc === "tools/call")!
      assert.equal(call.request.method, "POST")
      assert.equal(call.request.url, server.url)
      assert.equal(call.request.headers.authorization, "Bearer [redacted]")
      assert.equal(call.request.headers["x-api-key"], "[redacted]")
      assert.equal(call.request.headers["x-trace"], "t-1")
      assert.equal(call.response!.status, 200)
      assert.ok(JSON.stringify(call.request.body).includes("my token is [redacted]"))
      assert.ok(JSON.stringify(call.response!.body).includes('"surface":"web"'))
      // 프로필의 clientInfo = ctx.caller.client
      assert.equal(((await inspector.call("whoami", {}, { profile: "agent" })).value as { client: string }).client, "happy-bot")
    })

    test("환경변수 없는 프로필 = PROFILE_UNAVAILABLE (요청을 보내지 않는다)", async () => {
      const record = await inspector.call("whoami", {}, { profile: "offline" })
      assert.deepEqual(record.error, {
        code: "PROFILE_UNAVAILABLE",
        message: 'Profile "offline" needs environment variable INSPECT_MISSING_TOKEN (not set).',
        profile: "offline",
        missing: ["INSPECT_MISSING_TOKEN"],
      })
      assert.deepEqual(record.exchanges, [])
      await assert.rejects(inspector.commands("offline"), /INSPECT_MISSING_TOKEN/)
      assert.throws(() => inspector.profile("nobody"), InspectUsageError)
    })

    test("진행률 · 입력 요청 (answers · decline · 답 없음) · 확인 (confirmed · answers.confirm)", async () => {
      const seen: unknown[] = []
      const built = await inspector.call("reports.build", { month: "2026-03" }, { answers: { form: { format: "pdf" } }, onProgress: (u) => seen.push(u.message) })
      assert.deepEqual([built.ok, built.value], [true, { month: "2026-03", format: "pdf" }])
      // 입력 요청 뒤 다시 실행 (MRTR) = 앞 단계 진행률이 한 번 더 온다
      assert.deepEqual(seen, ["collecting", "collecting", "rendering"])
      assert.deepEqual(built.progress.map((p) => p.message), seen)
      assert.deepEqual(built.inputs, [{ kind: "form", message: "Which format?", answer: { action: "accept", content: { format: "pdf" } } }])

      const none = await inspector.call("reports.build", {})
      assert.equal(none.error!.code, "INPUT_UNAVAILABLE")
      const wrongKind = await inspector.call("reports.build", {}, { answers: { confirm: true } })
      assert.deepEqual([wrongKind.error!.code, wrongKind.error!.kind], ["INPUT_UNAVAILABLE", "form"])
      const declined = await inspector.call("reports.build", {}, { decline: true })
      assert.equal(declined.error!.code, "INPUT_DECLINED")

      // ask 방식 표면 (plain): destructive 확인 = 입력 요청
      state.posts.set("p1", { id: "p1", title: "x", status: "draft" })
      const refused = await inspector.call("posts.remove", { id: "p1" }, { profile: "plain", answers: { confirm: false } })
      assert.equal(refused.error!.code, "INPUT_DECLINED")
      const removed = await inspector.call("posts.remove", { id: "p1" }, { profile: "plain", confirmed: true })
      assert.deepEqual(removed.value, { id: "p1", removed: true })
    })

    test("시나리오: 통과하는 파일 = pass. 기대를 바꾸면 실패 항목 (path · expected · actual)", async () => {
      const profiles = inspector.profileSet
      const scenario = loadScenario(join(FIXTURE, "inspect/scenarios/publish.json"), profiles)
      const result = await runScenario(inspector, scenario)
      assert.deepEqual(
        result.steps.filter((s) => !s.pass).map((s) => [s.step, s.failures, s.outcome]),
        [],
      )
      assert.equal(result.pass, true)
      assert.equal(result.name, "게시 승인 흐름")
      assert.deepEqual(result.steps.map((s) => s.as), ["agent", "agent", "editor", "editor", "agent", "editor", "reader", "intern", "editor", "editor", "plain", "anonymous"])
      assert.equal(result.steps[0]!.name, "에이전트에게 승인 명령어가 보이지 않는다")
      assert.equal(result.steps[2]!.name, "posts.create as editor")

      reset()
      const changed = parseScenario(
        {
          as: "editor",
          steps: [
            { as: "agent", commands: { visible: ["posts.approve"], hidden: ["posts.get"] } },
            { call: "posts.create", input: { title: "T" }, expect: { value: { status: "published", tags: ["a"] } }, save: { postId: "id", nope: "missing.path" } },
            { call: "posts.publish", input: { id: "{{postId}}" }, expect: { error: { code: "APPROVAL_REQUIRED", reason: "human_required" } } },
            { call: "posts.publish", input: { id: "{{postId}}" }, confirmed: true, expect: { error: "PERMISSION_DENIED" } },
            { call: "posts.get", input: { id: "{{unset}}" }, expect: { ok: true } },
            { as: "reader", call: "posts.create", input: { title: "x" }, expect: { ok: true } },
            { call: "posts.get", input: { id: "post-{{postId}}" }, expect: { error: "OTHER" } },
          ],
        },
        "/x/changed.json",
        profiles,
      )
      const failed = await runScenario(inspector, changed)
      assert.equal(failed.pass, false)
      assert.deepEqual(failed.steps.map((s) => [s.step, s.pass, s.failures]), [
        [1, false, [
          { path: "commands.visible", expected: ["posts.approve"], actual: "hidden" },
          { path: "commands.hidden", expected: ["posts.get"], actual: "visible" },
        ]],
        [2, false, [
          { path: "value.status", expected: "published", actual: "draft" },
          { path: "value.tags.length", expected: 1, actual: 0 },
          { path: "save.nope", expected: "missing.path", actual: undefined },
        ]],
        [3, false, [{ path: "error.reason", expected: "human_required", actual: "unconfirmed" }]],
        [4, false, [{ path: "ok", expected: false, actual: true }]],
        [5, false, [{ path: "input", expected: "{{unset}}", actual: undefined }]],
        [6, false, [{ path: "ok", expected: true, actual: false }]],
        [7, false, [{ path: "error.code", expected: "OTHER", actual: "POST_NOT_FOUND" }]],
      ])
      // 문자열 일부의 변수 = 문자열로 끼워 넣는다
      assert.deepEqual((failed.steps[6]!.outcome as unknown as { error: { id: string } }).error.id, "post-p1")
      // --bail = 첫 실패에서 멈춤
      const bailed = await runScenario(inspector, changed, { bail: true })
      assert.deepEqual([bailed.pass, bailed.steps.length], [false, 1])
    })
  })
}

describe("시나리오 파일 형식 (§4)", () => {
  test("모르는 키 · call 과 commands 를 같이 씀 · 없는 프로필 = 단계 번호와 함께 오류", () => {
    const profiles = loadProfiles(FIXTURE, { env: ENV })
    assert.throws(
      () =>
        parseScenario(
          {
            title: "x",
            as: "nobody",
            steps: [
              { call: "a.b", commands: { visible: [] } },
              { input: {} },
              { call: "a.b", expects: {} },
              { call: "a.b", as: "ghost", expect: { ok: true, error: "X" } },
              { commands: {} },
              { call: "a.b", answers: { confirm: "yes" }, save: { v: 1 }, input: [] },
            ],
          },
          "/x/s.json",
          profiles,
        ),
      (error: unknown) => {
        assert.ok(error instanceof ScenarioFileError)
        assert.deepEqual(error.issues, [
          "title: unknown key",
          'as: unknown profile "nobody" (profiles: anonymous, editor, reader, intern, agent, plain, offline)',
          'steps[1]: use either "call" or "commands", not both',
          'steps[2]: needs "call" (a command ID), "commands", "agent" (an instruction), or "ui" (a view tool)',
          "steps[3].expects: unknown key",
          'steps[4].as: unknown profile "ghost" (profiles: anonymous, editor, reader, intern, agent, plain, offline)',
          'steps[4].expect: "error" cannot be combined with "ok": true or "value"',
          'steps[5].commands: needs "visible" or "hidden"',
          "steps[6].input: must be an object",
          "steps[6].answers.confirm: must be true or false",
          'steps[6].save: must be { "<variable>": "<path in the result>" }',
        ])
        return true
      },
    )
    assert.throws(() => parseScenario({ steps: [] }, "/x/s.json"), /steps: must be a non-empty array/)
  })
})

describe("mext inspect CLI (§3)", () => {
  let server: McpHttpServer
  let tmp: string
  before(async () => {
    server = await serve("execute")
    tmp = mkdtempSync(join(tmpdir(), "mext-inspect-cli-"))
  })
  after(async () => {
    await server.close()
    rmSync(tmp, { recursive: true, force: true })
  })
  beforeEach(reset)

  interface Run {
    code: number
    stdout: string
    stderr: string
  }
  async function inspect(argv: string[], options: { env?: Record<string, string>; cwd?: string; url?: string | null } = {}): Promise<Run> {
    let stdout = ""
    let stderr = ""
    const io: Partial<CliIo> = {
      cwd: options.cwd ?? FIXTURE,
      isTTY: false,
      env: { ...ENV, ...(options.url === null ? {} : { MEXT_URL: options.url ?? server.url }), ...options.env },
      stdin: Readable.from([]),
      stdout: { write: (s: string) => (stdout += s) },
      stderr: { write: (s: string) => (stderr += s) },
    }
    const code = await runCli(["inspect", ...argv], io)
    for (const secret of SECRETS) assert.ok(!(stdout + stderr).includes(secret), `secret in output of inspect ${argv.join(" ")}`)
    return { code, stdout, stderr }
  }

  test("profiles: 이름 · 토큰 환경변수 이름과 설정 여부 · 헤더. 값은 출력하지 않는다", async () => {
    const r = await inspect(["profiles"], { url: null })
    assert.equal(r.code, 0, r.stderr)
    const rows = r.stdout.split("\n").map((l) => l.split(/ {2,}/))
    assert.deepEqual(rows.slice(0, 4), [
      ["Profiles: inspect/profiles.json"],
      ["", "NAME", "TOKEN", "HEADERS", "DESCRIPTION"],
      ["", "anonymous", "-", "-", "토큰 없음"],
      ["* editor", "INSPECT_EDITOR_TOKEN (set)", "X-Trace=t-1, X-Api-Key=$INSPECT_EDITOR_KEY", "사람 편집자 (web)"],
    ])
    assert.match(r.stdout, /offline\s+INSPECT_MISSING_TOKEN \(not set\)/)
    const json = JSON.parse((await inspect(["profiles", "--json"], { url: null })).stdout) as { default: string; profiles: { name: string }[] }
    assert.deepEqual([json.default, json.profiles.length], ["editor", 7])
  })

  test("commands: 한 프로필 = 네임스페이스별 목록 + 안전성. 여러 프로필 = 보임 · 숨김 표", async () => {
    const one = await inspect(["commands"])
    assert.equal(one.code, 0, one.stderr)
    assert.deepEqual(
      one.stdout.split("\n").map((l) => l.trim().split(/ {2,}/)),
      [
        [`${server.url} · as editor`],
        [""],
        ["(root)"],
        ["whoami", "read-only", "Show the caller"],
        [""],
        ["posts"],
        ["posts.approve", "writes", "Approve a post for publishing"],
        ["posts.create", "writes", "Create a draft post"],
        ["posts.get", "read-only", "Get a post"],
        ["posts.publish", "writes, requires confirmation", "Publish a post"],
        ["posts.remove", "writes, destructive, requires confirmation", "Delete a post"],
        [""],
        ["reports"],
        ["reports.build", "read-only", "Build a report"],
        [""],
      ],
    )
    const many = await inspect(["commands", "posts", "--as", "anonymous,editor,agent,offline"])
    assert.equal(many.code, 1)
    assert.equal(
      many.stdout,
      [
        server.url,
        "",
        "               anonymous  editor   agent    offline",
        "posts.approve  hidden     visible  hidden   PROFILE_UNAVAILABLE",
        "posts.create   visible    visible  visible  PROFILE_UNAVAILABLE",
        "posts.get      visible    visible  visible  PROFILE_UNAVAILABLE",
        "posts.publish  visible    visible  visible  PROFILE_UNAVAILABLE",
        "posts.remove   visible    visible  visible  PROFILE_UNAVAILABLE",
        "",
      ].join("\n"),
    )
    const json = JSON.parse((await inspect(["commands", "reports", "--json", "--as", "agent"])).stdout) as { commands: { id: string }[] }
    assert.deepEqual(json.commands.map((c) => c.id), ["reports.build"])
  })

  test("show: 설명 · 안전성 · 승인 · scopes · 입력 스키마 · 예시. 여러 프로필 = 보임 여부", async () => {
    const r = await inspect(["show", "posts.publish"])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^posts\.publish — Publish a post\n\nSafety {4}writes, requires confirmation\nApproval {2}required\nScopes {4}posts:write\n/)
    assert.match(r.stdout, /Input schema:\n {2}\{\n {4}"\$schema": [^\n]+\n {4}"type": "object"/)
    const get = await inspect(["show", "posts.get"])
    assert.match(get.stdout, /Examples:\n {2}\{"id":"p1"\}/)
    const many = await inspect(["show", "posts.approve", "--as", "agent,editor"])
    assert.match(many.stdout, /Visible to {2}agent no · editor yes/)
    const json = JSON.parse((await inspect(["show", "posts.approve", "--as", "agent,editor", "--json"])).stdout) as Record<string, unknown>
    assert.deepEqual([json.id, json.visibleTo], ["posts.approve", { agent: false, editor: true }])
    const hidden = await inspect(["show", "posts.approve", "--as", "agent"])
    assert.equal(hidden.code, 1)
    assert.match(hidden.stderr, /^error: UNKNOWN_COMMAND: /)
  })

  test("call: 입력 = mext run 과 같은 플래그 · --input-json. 결과 = 값 또는 오류 본문, exit 0 · 1", async () => {
    state.posts.set("p1", { id: "p1", title: "Hello", status: "draft" })
    const ok = await inspect(["call", "posts.get", "p1"])
    assert.equal(ok.code, 0, ok.stderr)
    assert.match(ok.stdout, /^✓ posts\.get as editor \(\d+ms\)\n {2}id {6}p1\n {2}title {3}Hello\n {2}status {2}draft\n$/)
    const json = await inspect(["call", "--json", "posts.create", "--title", "Second", "--tags", "a", "--tags", "b"])
    assert.equal(json.code, 0, json.stderr)
    const [first] = JSON.parse(json.stdout) as [{ profile: string; ok: boolean; value: unknown; durationMs: number }]
    assert.deepEqual([first.profile, first.ok, first.value], ["editor", true, { id: "p2", title: "Second", status: "draft", tags: ["a", "b"], author: "ed" }])
    const failed = await inspect(["call", "posts.get", "--input-json", '{"id":"zzz"}'])
    assert.equal(failed.code, 1)
    assert.match(failed.stdout, /^✗ posts\.get as editor \(\d+ms\) POST_NOT_FOUND\n {2}\{\n {4}"code": "POST_NOT_FOUND",/)
    // 입력 오류 = 사용법 오류 (호출하지 않는다)
    const usage = await inspect(["call", "posts.get", "--nope", "1"])
    assert.equal(usage.code, 2)
    assert.match(usage.stderr, /error: invalid arguments for posts get[\s\S]*Run "mext inspect show posts\.get" for the input schema\./)
  })

  test("call --as a,b,c: 프로필별 결과가 구분되어 나온다 (hidden · PERMISSION_DENIED reason · 승인)", async () => {
    state.posts.set("p1", { id: "p1", title: "Hello", status: "draft" })
    const approve = await inspect(["call", "--as", "anonymous,intern,agent", "posts.approve", "--id", "p1"])
    assert.equal(approve.code, 1)
    const heads = approve.stdout.split("\n").filter((l) => /^[✓✗]/.test(l)).map((l) => l.replace(/\(\d+ms\)/, "(ms)"))
    assert.deepEqual(heads, [
      "✗ posts.approve as anonymous (ms) UNKNOWN_COMMAND",
      "✗ posts.approve as intern (ms) PERMISSION_DENIED (authorize)",
      "✗ posts.approve as agent (ms) UNKNOWN_COMMAND",
    ])
    const publish = await inspect(["call", "--json", "--confirmed", "--as", "reader,agent,editor", "posts.publish", "--id", "p1"])
    assert.equal(publish.code, 1)
    const rows = (JSON.parse(publish.stdout) as { profile: string; ok: boolean; error?: { code: string; reason?: string } }[]).map((r) => [
      r.profile,
      r.ok,
      r.error?.code,
      r.error?.reason,
    ])
    assert.deepEqual(rows, [
      ["reader", false, "PERMISSION_DENIED", "scope"],
      ["agent", false, "APPROVAL_REQUIRED", "human_required"],
      ["editor", true, undefined, undefined],
    ])
    // 어느 프로필에도 보이지 않는 명령어 = --input-json 으로만 입력
    const blind = await inspect(["call", "--as", "agent", "posts.approve", "--input-json", '{"id":"p1"}'])
    assert.equal(blind.code, 1)
    assert.match(blind.stdout, /UNKNOWN_COMMAND/)
    assert.equal((await inspect(["call", "--as", "agent", "posts.approve", "--id", "p1"])).code, 2)
  })

  test("call: --yes (id 뒤) = --confirmed · --answers · --decline · 진행률 = stderr · --raw = 원시 요청 (가림)", async () => {
    state.posts.set("p1", { id: "p1", title: "Hello", status: "draft" })
    assert.equal((await inspect(["call", "posts.publish", "--id", "p1"])).code, 1)
    assert.equal((await inspect(["call", "posts.publish", "--id", "p1", "--yes"])).code, 0)
    const built = await inspect(["call", "--answers", '{"form":{"format":"csv"}}', "reports.build", "--json"])
    assert.equal(built.code, 0, built.stderr)
    assert.equal(built.stderr, "[1/2] collecting\n[1/2] collecting\n[2/2] rendering\n")
    assert.deepEqual((JSON.parse(built.stdout) as [{ value: unknown }])[0].value, { month: "2026-01", format: "csv" })
    const declined = await inspect(["call", "--decline", "reports.build"])
    assert.match(declined.stdout, /INPUT_DECLINED/)
    const raw = await inspect(["call", "--raw", "whoami"])
    assert.match(raw.stdout, /Requests:\n {2}→ POST http:\/\/[^ ]+ (server\/discover|tools\/call|tools\/list) \(200, \d+ms\)/)
    assert.match(raw.stdout, /"authorization": "Bearer \[redacted\]"/)
    const rawJson = JSON.parse((await inspect(["call", "--raw", "--json", "whoami"])).stdout) as [{ exchanges: { rpc: string }[] }]
    assert.ok(rawJson[0].exchanges.some((x) => x.rpc === "tools/call"))
  })

  test("call --save: 호출과 관찰한 결과를 시나리오 단계로 덧붙이고, run 으로 다시 실행하면 통과한다", async () => {
    const file = join(tmp, "saved/flow.json")
    const created = await inspect(["call", "--save", file, "posts.create", "--title", "Saved"])
    assert.equal(created.code, 0, created.stderr)
    assert.match(created.stderr, /Saved step to .*flow\.json \(1 step\)\n$/)
    await inspect(["call", "--save", file, "--as", "editor,agent", "posts.publish", "--id", "p1"])
    await inspect(["call", "--save", file, "--confirmed", "posts.publish", "--id", "p1"])
    const saved = JSON.parse(readFileSync(file, "utf8")) as { name: string; steps: unknown[] }
    assert.deepEqual(saved, {
      name: "flow",
      steps: [
        { as: "editor", call: "posts.create", input: { title: "Saved" }, expect: { ok: true, value: { id: "p1", title: "Saved", status: "draft", tags: [], author: "ed" } } },
        { as: "editor", call: "posts.publish", input: { id: "p1" }, expect: { error: { code: "APPROVAL_REQUIRED", reason: "unconfirmed" } } },
        { as: "agent", call: "posts.publish", input: { id: "p1" }, expect: { error: { code: "APPROVAL_REQUIRED", reason: "human_required" } } },
        { as: "editor", call: "posts.publish", input: { id: "p1" }, confirmed: true, expect: { ok: true, value: { id: "p1", status: "published", surface: "web" } } },
      ],
    })
    reset()
    const rerun = await inspect(["run", file])
    assert.equal(rerun.code, 0, rerun.stdout + rerun.stderr)
    assert.match(rerun.stdout, /1\/1 scenario passed, 4\/4 steps passed\n$/)
  })

  test("run: 폴더 = 그 안의 *.json. 통과 = exit 0, 실패 = exit 1 + 실패 항목, 형식 오류 = exit 2", async () => {
    const pass = await inspect(["run"])
    assert.equal(pass.code, 0, pass.stdout + pass.stderr)
    const lines = pass.stdout.split("\n").map((l) => l.replace(/, \d+ms\)/, ", ms)"))
    assert.deepEqual(lines.slice(0, 3), [
      "게시 승인 흐름 (inspect/scenarios/publish.json)",
      "  ✓ 1. 에이전트에게 승인 명령어가 보이지 않는다 (as agent, ms)",
      "  ✓ 2. posts.approve as agent (as agent, ms)",
    ])
    assert.equal(lines.at(-2), "1/1 scenario passed, 12/12 steps passed")

    reset()
    const failing = join(tmp, "failing.json")
    writeFileSync(
      failing,
      JSON.stringify({
        steps: [
          { call: "posts.create", input: { title: "T" }, expect: { value: { status: "published" } } },
          { as: "agent", call: "posts.publish", input: { id: "p1" }, confirmed: true, expect: { ok: true } },
        ],
      }),
    )
    const failed = await inspect(["run", failing])
    assert.equal(failed.code, 1)
    assert.match(failed.stdout, /✗ 1\. posts\.create as editor \(as editor, \d+ms\)\n {6}value\.status: expected "published", got "draft"\n/)
    assert.match(failed.stdout, /✗ 2\. posts\.publish as agent[^\n]*\n {6}ok: expected true, got false\n {6}result: APPROVAL_REQUIRED: /)
    assert.match(failed.stdout, /0\/1 scenario passed, 0\/2 steps passed\n$/)
    reset()
    const bailed = JSON.parse((await inspect(["run", "--bail", "--json", failing])).stdout) as { pass: boolean; scenarios: { steps: unknown[] }[] }
    assert.deepEqual([bailed.pass, bailed.scenarios[0]!.steps.length], [false, 1])

    const broken = join(tmp, "broken.json")
    writeFileSync(broken, JSON.stringify({ steps: [{ call: "a.b", as: "ghost" }] }))
    const invalid = await inspect(["run", broken])
    assert.equal(invalid.code, 2)
    assert.match(invalid.stderr, /broken\.json: invalid scenario file\n {2}steps\[1\]\.as: unknown profile "ghost"/)
    assert.equal((await inspect(["run", join(tmp, "none.json")])).code, 2)
  })

  test("mcp-config: 에이전트용 mcp.toml 스니펫 (토큰 = 환경변수 이름, 값 없음). 파일을 쓰지 않는다. --as 필수", async () => {
    const url = "http://127.0.0.1:3199/mcp"
    const r = await inspect(["mcp-config", "--as", "agent", "--name", "demo", "--url", url])
    assert.equal(r.code, 0, r.stderr)
    const lines = r.stdout.trimEnd().split("\n")
    assert.deepEqual(lines.filter((l) => !l.startsWith("#")), ["[mcp_servers.demo]", "url = " + JSON.stringify(url), 'bearer_token_env_var = "INSPECT_AGENT_TOKEN"'])
    assert.match(r.stdout, /^# 1\. Add it to the mcp\.toml in the bot's folder .* This command does not write that file\.$/m)
    assert.match(r.stdout, /^# 2\. The Happy daemon reads the token from its own environment: INSPECT_AGENT_TOKEN must be set where the daemon runs/m)
    // 고정 헤더 = http_headers, 환경변수 참조 헤더 = 넣지 않고 주석 (값은 어디에도 없다: inspect() 가 확인)
    const editor = await inspect(["mcp-config", "--as", "editor"])
    assert.match(editor.stdout, /^\[mcp_servers\.inspect\]$/m) // 기본 이름 = 프로젝트 폴더 이름
    assert.match(editor.stdout, /^http_headers = \{ "X-Trace" = "t-1" \}$/m)
    assert.match(editor.stdout, /^# Not included: header X-Api-Key comes from \$INSPECT_EDITOR_KEY/m)
    assert.doesNotMatch(editor.stdout, /"X-Api-Key" =/)
    // 토큰 없는 프로필 · 환경변수가 설정되지 않은 프로필도 출력한다 (이름만 쓴다)
    const anonymous = await inspect(["mcp-config", "--as", "anonymous", "--name", "my server"])
    assert.match(anonymous.stdout, /^\[mcp_servers\."my server"\]$/m)
    assert.doesNotMatch(anonymous.stdout, /bearer_token_env_var/)
    assert.match((await inspect(["mcp-config", "--as", "offline"])).stdout, /^bearer_token_env_var = "INSPECT_MISSING_TOKEN"$/m)
    const json = JSON.parse((await inspect(["mcp-config", "--as", "editor", "--json", "--name", "demo"])).stdout) as Record<string, unknown>
    assert.deepEqual(
      [json.name, json.profile, json.bearerTokenEnvVar, json.httpHeaders, json.skippedHeaders, json.toml],
      [
        "demo",
        "editor",
        "INSPECT_EDITOR_TOKEN",
        { "X-Trace": "t-1" },
        [{ name: "X-Api-Key", env: "INSPECT_EDITOR_KEY" }],
        "[mcp_servers.demo]\nurl = " + JSON.stringify(server.url) + '\nbearer_token_env_var = "INSPECT_EDITOR_TOKEN"\nhttp_headers = { "X-Trace" = "t-1" }\n',
      ],
    )
    // mext dev 대상 = 포트를 고정하라는 안내. 아무 파일도 만들지 않는다
    const project = mkdtempSync(join(tmpdir(), "mext-inspect-mcp-"))
    try {
      mkdirSync(join(project, ".mext/dev"), { recursive: true })
      writeFileSync(join(project, ".mext/dev/lock"), JSON.stringify({ pid: process.pid, url, startedAt: new Date().toISOString() }))
      const dev = await inspect(["mcp-config", "--as", "default"], { url: null, cwd: project })
      assert.match(dev.stdout, /^# This URL is this project's mext dev server\. Keep the port fixed \(mext dev --port 3199\)/m)
      assert.deepEqual(readdirSync(project), [".mext"])
      assert.deepEqual(readdirSync(join(project, ".mext/dev")), ["lock"])
    } finally {
      rmSync(project, { recursive: true, force: true })
    }
    // --as 없음 · 여러 개 · 없는 프로필 = 사용법 오류
    const none = await inspect(["mcp-config"])
    assert.deepEqual([none.code, /needs --as <profile>/.test(none.stderr), none.stdout], [2, true, ""])
    assert.equal((await inspect(["mcp-config", "--as", "editor,agent"])).code, 2)
    assert.equal((await inspect(["mcp-config", "--as", "ghost"])).code, 2)
  })

  test("대상 서버 없음 · 모르는 플래그 · 없는 프로필 = exit 2. 연결 실패 = exit 1. help", async () => {
    const none = await inspect(["commands"], { url: null, cwd: tmp })
    assert.equal(none.code, 2)
    assert.match(none.stderr, /No server to inspect\. Start "mext dev" in this project, or pass --url <url>/)
    assert.equal((await inspect(["commands", "--nope"])).code, 2)
    assert.equal((await inspect(["commands", "--bail"])).code, 2)
    const ghost = await inspect(["commands", "--as", "ghost"])
    assert.equal(ghost.code, 2)
    assert.match(ghost.stderr, /Unknown profile "ghost"\. Profiles: anonymous, editor/)
    const down = await inspect(["commands", "--url", "http://127.0.0.1:9/mcp"])
    assert.equal(down.code, 1)
    assert.match(down.stderr, /^error: REMOTE_ERROR: /)
    const help = await inspect(["--help"], { url: null })
    assert.equal(help.code, 0)
    assert.match(help.stdout, /mext inspect call \[flags\] <id> \[input\]/)
    // mext dev 가 실행 중인 프로젝트 = --url 없이 그 서버 (프로필 파일 없음 = 내장 default)
    mkdirSync(join(tmp, ".mext/dev"), { recursive: true })
    writeFileSync(join(tmp, ".mext/dev/lock"), JSON.stringify({ pid: process.pid, url: server.url, startedAt: new Date().toISOString() }))
    const dev = await inspect(["call", "whoami", "--json"], { url: null, cwd: tmp })
    assert.equal(dev.code, 0, dev.stderr)
    const [who] = JSON.parse(dev.stdout) as [{ profile: string; value: { id: string } }]
    assert.deepEqual([who.profile, who.value.id], ["default", "anonymous"])
  })
})

/** 기록 타입이 export 되는지 (컴파일 확인) */
export type _Record = CallRecord

describe("이벤트 전달 관측 출처 (specs/inspector.md §6.1)", () => {
  const fanout = (n: number, extra: Record<string, unknown> = {}): EventObservation => ({ type: "fanout", at: n, eventId: `e${n}`, name: "todo.created", candidates: 1, targets: 1, filtered: 0, ...extra }) as EventObservation
  const profiles = parseProfiles({ profiles: { dev: { token: { env: "EVENTS_TOKEN" } } } }, "inline")

  test("createInspector({ events }): 최근 500건 보관 · subscribe { type: events } · 비밀 값 [redacted] · close 로 해제", () => {
    const channel = eventsChannel()
    const inspector = createInspector({ url: "http://127.0.0.1:1/mcp", profiles, env: { EVENTS_TOKEN: "tok-events-secret-1" }, events: channel, eventsLimit: 3 })
    const seen: EventObservation[] = []
    inspector.subscribe((event) => {
      if (event.type === "events") seen.push(event.record)
    })
    assert.equal(inspector.eventsConnected, true)
    for (let n = 1; n <= 5; n++) channel.push(fanout(n, n === 5 ? { name: "leak tok-events-secret-1" } : {}))
    assert.equal(seen.length, 5)
    assert.deepEqual(inspector.eventObservations().map((r) => r.at), [3, 4, 5])
    assert.equal((inspector.eventObservations().at(-1) as { name: string }).name, "leak [redacted]")
    inspector.close()
    channel.push(fanout(6))
    assert.equal(inspector.eventObservations().length, 3)
    // 출처 없음 = 연결 안 됨
    const bare = createInspector({ url: "http://127.0.0.1:1/mcp", profiles, env: {} })
    assert.deepEqual([bare.eventsConnected, bare.eventObservations()], [false, []])
  })

  test("devEventsSource: { seq, record } 를 읽고, 끊기면 ?after 로 이어 받는다 (토큰은 Authorization 헤더로만)", async () => {
    const requests: { url: string; authorization: string | null }[] = []
    const lines = [[1, 2], [3]]
    const fetchStub = (async (input: URL | string, init?: RequestInit) => {
      const url = new URL(input)
      requests.push({ url: url.href, authorization: new Headers(init?.headers).get("authorization") })
      const batch = lines.shift()
      if (!batch) return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))
      return new Response(batch.map((seq) => `${JSON.stringify({ seq, record: fanout(seq) })}\n`).join(""), { status: 200 })
    }) as typeof fetch
    const source = devEventsSource({ credentials: { url: "http://127.0.0.1:4000/mcp", token: "tap-secret" }, fetch: fetchStub, retryMs: 5 })
    const seen: number[] = []
    const stop = source.subscribe((record) => seen.push(record.at))
    const end = Date.now() + 3_000
    while (seen.length < 3 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10))
    stop()
    assert.deepEqual(seen, [1, 2, 3])
    assert.equal(requests[0]!.url, "http://127.0.0.1:4000/__mext/dev/events")
    assert.equal(requests[1]!.url, "http://127.0.0.1:4000/__mext/dev/events?after=2")
    assert.ok(requests.every((r) => r.authorization === "Bearer tap-secret" && !r.url.includes("tap-secret")))
  })

  test("resolveEvents: lock 이 없는 · 다른 대상 · 토큰 없는 이전 형식 = 사용 불가 + 이유, 이 프로젝트의 dev = 연결 가능", () => {
    const none = mkdtempSync(join(tmpdir(), "mext-events-none-"))
    const remote = resolveEvents({ url: "https://api.example.com/mcp" }, none)
    assert.ok(!remote.available && /only streamed from the mext dev server of this project/.test(remote.reason) && /createInspector\(\{ events \}\)/.test(remote.reason))
    const dev = mkdtempSync(join(tmpdir(), "mext-events-dev-"))
    mkdirSync(join(dev, ".mext/dev"), { recursive: true })
    writeFileSync(join(dev, ".mext/dev/lock"), JSON.stringify({ pid: process.pid, url: "http://127.0.0.1:4100/mcp", startedAt: "", auditToken: "t" }))
    assert.equal(resolveEvents({ url: "http://localhost:4100/mcp" }, dev).available, true)
    assert.equal(resolveEvents({ url: "http://127.0.0.1:4101/mcp" }, dev).available, false)
    writeFileSync(join(dev, ".mext/dev/lock"), JSON.stringify({ pid: process.pid, url: "http://127.0.0.1:4100/mcp", startedAt: "" }))
    const older = resolveEvents({ url: "http://127.0.0.1:4100/mcp" }, dev)
    assert.ok(!older.available && /older mext/.test(older.reason))
  })
})
