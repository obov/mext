import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import {
  buildManifest,
  buildProject,
  createMcpFetchHandler,
  invoke,
  loadConfig,
  loadRegistry,
  memoryState,
  MextBuildError,
  MextError,
  type FeedbackConfig,
  type FeedbackReport,
  type Principal,
  type Registry,
} from "@obov/mext"
import { loadBuild } from "@obov/mext/start"
import { email, githubIssue, githubIssueLink, jsonl, mailto, render, route, webhook } from "@obov/mext/feedback"
import { devFeedback } from "../packages/mext/src/feedback.ts"
import { errorOf, exec, result, rpc, withHttp } from "./support/boundary.ts"

// 에이전트 개선 요청 (specs/feedback.md §1 ~ §3 · §5.1): 설정 · feedback.send · 입력 형식 · 맥락 · sink 호출

const root = join(import.meta.dirname, "..")
const USER: Principal = { id: "user_1", kind: "token", scopes: ["*"] }

let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-feedback-"))
  symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
})
after(() => rmSync(tmp, { recursive: true, force: true }))

/** commands/users/get.ts (별칭 fetch) · commands/admin/purge.ts (mcp 표면에서 숨김) 프로젝트 */
function project(name: string, config = "export default {}\n", extra: Record<string, string> = {}): string {
  const dir = join(tmp, name)
  const files: Record<string, string> = {
    "package.json": `${JSON.stringify({ name, private: true, type: "module", dependencies: { "@obov/mext": "*", zod: "*" } })}\n`,
    "mext.config.ts": config,
    "commands/users/get.ts": [
      'import { z } from "zod"',
      'import { defineCommand } from "@obov/mext"',
      'export default defineCommand({ description: "Get a user", input: z.object({ id: z.string() }), readOnly: true, aliases: ["fetch"], execute: ({ id }) => ({ id }) })',
      "",
    ].join("\n"),
    "commands/admin/purge.ts": [
      'import { z } from "zod"',
      'import { defineCommand } from "@obov/mext"',
      'export default defineCommand({ description: "Purge", input: z.object({}), expose: { mcp: false }, execute: () => null })',
      "",
    ].join("\n"),
    ...extra,
  }
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  return dir
}

function collector(result?: unknown): { reports: FeedbackReport[]; sink: FeedbackConfig["sink"] } {
  const reports: FeedbackReport[] = []
  return { reports, sink: (report) => (reports.push(report), result as never) }
}

const AGENT_REPORT = {
  summary: "users.get has no email filter",
  category: "missing",
  severity: "workaround",
  command: "users.fetch",
  expected: "filter by email",
  proposedFix: "add an email argument",
}

async function send(registry: Registry, input: unknown, transport: "http" | "local" = "http") {
  return invoke(registry, "feedback.send", input, {
    principal: USER,
    transport,
    client: { name: "claude-code", version: "2.1.0" },
    traceContext: { traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" },
  })
}

describe("feedback.send", () => {
  let dir: string
  before(() => {
    dir = project("basic")
  })

  test("설정 없음 = 명령어 없음 (manifest 불변)", async () => {
    const registry = await loadRegistry(join(dir, "commands"))
    assert.equal(registry.commands.has("feedback.send"), false)
    assert.deepEqual(buildManifest(registry).commands.map((c) => c.id), ["admin.purge", "users.get"])
  })

  test("structured: 맥락 (server · surface · client · principal · trace · command 판정) 을 mext 가 채운다", async () => {
    const { reports, sink } = collector()
    const registry = await loadRegistry(join(dir, "commands"), { feedback: { sink }, mcp: { name: "awake" }, cli: { version: "1.2.3" } })
    assert.ok(registry.namespaces.get("feedback")?.description)
    const result = await send(registry, { ...AGENT_REPORT, ref: "opaque" })
    assert.deepEqual(result.value, { status: "recorded", message: "Feedback recorded. Thank you." })
    assert.equal(reports.length, 1)
    const r = reports[0]!
    assert.equal(r.source, "agent")
    assert.match(r.id, /^[0-9a-f-]{36}$/)
    assert.match(r.fingerprint, /^[0-9a-f]{16}$/)
    assert.deepEqual(r.report, AGENT_REPORT)
    assert.equal(r.context.server.name, "awake")
    assert.equal(r.context.server.version, "1.2.3")
    assert.match(r.context.server.manifestHash, /^[0-9a-f]+$/)
    assert.equal(r.context.surface, "mcp")
    assert.equal(r.context.transport, "http")
    assert.deepEqual(r.context.client, { name: "claude-code", version: "2.1.0" })
    assert.deepEqual(r.context.principal, { id: "user_1", kind: "token" })
    assert.equal(r.context.traceId, "0af7651916cd43dd8448eb211c80319c")
    assert.deepEqual(r.context.command, { id: "users.get", known: true, readOnly: true })
  })

  test("command 판정: 없는 ID = known false (원문) · 숨긴 명령어 = known false + hidden", async () => {
    const { reports, sink } = collector()
    const registry = await loadRegistry(join(dir, "commands"), { feedback: { sink } })
    await send(registry, { ...AGENT_REPORT, command: "users.search" })
    await send(registry, { ...AGENT_REPORT, command: "admin.purge" })
    await send(registry, { ...AGENT_REPORT, command: "admin.purge" }, "local")
    assert.deepEqual(
      reports.map((r) => r.context.command),
      [
        { id: "users.search", known: false },
        { id: "admin.purge", known: false, hidden: true },
        { id: "admin.purge", known: true, readOnly: false },
      ],
    )
    // fingerprint = category + 판정된 command. 같은 문제 = 같은 값
    assert.notEqual(reports[0]!.fingerprint, reports[1]!.fingerprint)
  })

  test("입력 검증: 기본 필드 필수 · 길이 상한 = INVALID_ARGUMENT", async () => {
    const registry = await loadRegistry(join(dir, "commands"), { feedback: { sink: collector().sink } })
    await assert.rejects(send(registry, { summary: "x" }), { code: "INVALID_ARGUMENT" })
    await assert.rejects(send(registry, { ...AGENT_REPORT, summary: "x".repeat(201) }), { code: "INVALID_ARGUMENT" })
    await assert.rejects(send(registry, { ...AGENT_REPORT, category: "rant" }), { code: "INVALID_ARGUMENT" })
  })

  test("free · zod 입력 형식 · fields · context.principal false", async () => {
    const free = collector()
    const freeRegistry = await loadRegistry(join(dir, "commands"), { feedback: { sink: free.sink, input: "free", context: { principal: false } } })
    await send(freeRegistry, { message: "The error said only 'Internal error'.", command: "users.get" })
    assert.deepEqual(free.reports[0]!.report, { message: "The error said only 'Internal error'.", command: "users.get" })
    assert.equal(free.reports[0]!.context.principal, undefined)
    assert.deepEqual(free.reports[0]!.context.command, { id: "users.get", known: true, readOnly: true })

    const custom = collector()
    const input = z.object({ title: z.string().describe("Short title"), steps: z.array(z.string()) })
    const customRegistry = await loadRegistry(join(dir, "commands"), { feedback: { sink: custom.sink, input } })
    const schema = customRegistry.commands.get("feedback.send")!.inputSchema as { properties: Record<string, { description?: string }> }
    assert.deepEqual(Object.keys(schema.properties).sort(), ["ref", "steps", "title"])
    assert.equal(schema.properties.title!.description, "Short title")
    await send(customRegistry, { title: "Slow export", steps: ["export", "wait"], ref: "r" })
    assert.deepEqual(custom.reports[0]!.report, { title: "Slow export", steps: ["export", "wait"] })

    const fields = collector()
    const fieldsRegistry = await loadRegistry(join(dir, "commands"), {
      feedback: { sink: fields.sink, fields: z.object({ customerImpact: z.enum(["none", "blocked"]) }) },
    })
    await send(fieldsRegistry, { ...AGENT_REPORT, customerImpact: "blocked" })
    assert.equal(fields.reports[0]!.report.customerImpact, "blocked")
    await assert.rejects(send(fieldsRegistry, AGENT_REPORT), { code: "INVALID_ARGUMENT" })
  })

  test("sink 반환 = 응답 (draft · id · url · message), 예외 = 원인 미전달 + onerror", async () => {
    const draft = await loadRegistry(join(dir, "commands"), {
      feedback: { sink: () => ({ status: "draft", url: "https://github.com/acme/x/issues/new?title=t", id: "draft-1" }) },
    })
    const result = await send(draft, AGENT_REPORT)
    assert.deepEqual(result.value, {
      status: "draft",
      id: "draft-1",
      url: "https://github.com/acme/x/issues/new?title=t",
      message: "A draft report was prepared. Ask the user to open the link, review the text, and submit it themselves.",
    })

    const errors: unknown[] = []
    const failing = await loadRegistry(join(dir, "commands"), {
      feedback: {
        sink: () => {
          throw new Error("SMTP 535 token=abc")
        },
        onerror: (e) => errors.push(e),
      },
    })
    await assert.rejects(send(failing, AGENT_REPORT), (e: Error) => e.message === "feedback could not be delivered")
    assert.equal((errors[0] as Error).message, "SMTP 535 token=abc")
  })

  test("namespace · 같은 ID 의 명령어 = FEEDBACK_CONFLICT", async () => {
    const { sink } = collector()
    const named = await loadRegistry(join(dir, "commands"), { feedback: { sink, namespace: "support" } })
    assert.ok(named.commands.has("support.send"))
    assert.equal(named.commands.has("feedback.send"), false)

    const clash = project("clash", "export default {}\n", {
      "commands/feedback/send.ts": 'import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand({ description: "x", input: z.object({}), execute: () => null })\n',
    })
    await assert.rejects(
      loadRegistry(join(clash, "commands"), { feedback: { sink } }),
      (e: unknown) => e instanceof MextBuildError && e.issues.some((i) => i.code === "FEEDBACK_CONFLICT" && i.id === "feedback.send"),
    )
  })
})

describe("feedback 설정 형식", () => {
  test("mext.config.ts feedback: sink 필수 · 모르는 키 · 타입", async () => {
    const cases: [string, RegExp][] = [
      ["{}", /feedback\.sink must be a function/],
      ["[]", /feedback must be an object/],
      ["{ sink: () => {}, input: 'json' }", /feedback\.input must be "structured", "free" or a zod object/],
      ["{ sink: () => {}, fields: { a: 1 } }", /feedback\.fields must be a zod object/],
      ["{ sink: () => {}, input: 'free', fields: z.object({ a: z.string() }) }", /feedback\.fields can only be used with input "structured"/],
      ["{ sink: () => {}, fields: z.object({ summary: z.string() }) }", /must not redefine built-in field: summary/],
      ["{ sink: () => {}, namespace: 'Bad Name' }", /feedback\.namespace must be a command namespace/],
      ["{ sink: () => {}, context: { principal: 'no' } }", /feedback\.context\.principal must be a boolean/],
      ["{ sink: () => {}, contex: {} }", /unknown feedback key: contex/],
      ["{ sink: () => {}, onerror: 1 }", /feedback\.onerror must be a function/],
    ]
    for (const [i, [feedback, message]] of cases.entries()) {
      const sub = project(`config-${i}`, `import { z } from "zod"\nexport default { feedback: ${feedback} }\n`)
      await assert.rejects(loadConfig(sub), (e: Error) => e instanceof TypeError && message.test(e.message), feedback)
    }
    const ok = project("config-ok", 'import { z } from "zod"\nexport default { feedback: { sink: () => {}, input: z.object({ a: z.string() }), namespace: "support", context: { principal: false } } }\n')
    assert.equal(typeof ((await loadConfig(ok)).feedback as FeedbackConfig).sink, "function")
  })
})

describe("빌드 산출물 (mext start)", () => {
  test("manifest module = mext:feedback, start 가 번들한 config 로 명령어를 만든다", async () => {
    const dir = project(
      "built",
      [
        'import { appendFileSync } from "node:fs"',
        `export default { mcp: { name: "built" }, feedback: { sink: (r: any) => { appendFileSync(${JSON.stringify(join(tmp, "built.log"))}, JSON.stringify(r) + "\\n"); return { status: "recorded", id: "42" } } } }`,
        "",
      ].join("\n"),
    )
    await buildProject({ cwd: dir })
    const build = await loadBuild(join(dir, ".mext"))
    assert.equal(build.manifest.commands.find((c) => c.id === "feedback.send")?.module, "mext:feedback")
    assert.equal(build.manifest.commands.find((c) => c.id === "feedback.send")?.file, undefined)
    const result = await send(build.registry, AGENT_REPORT)
    assert.deepEqual(result.value, { status: "recorded", id: "42", message: "Feedback recorded. Thank you." })
    const { readFileSync } = await import("node:fs")
    const report = JSON.parse(readFileSync(join(tmp, "built.log"), "utf8").trim()) as FeedbackReport
    assert.equal(report.context.server.name, "built")
    assert.equal(report.context.server.manifestHash, build.manifest.manifestHash)
    assert.deepEqual(report.context.command, { id: "users.get", known: true, readOnly: true })
  })
})

describe("실패 영수증 · 힌트 (§4)", () => {
  let dir: string
  before(() => {
    dir = project("receipts")
  })
  const auth = () => ({ id: "user_1", kind: "token" as const, scopes: ["*"] })
  const other = () => ({ id: "user_2", kind: "token" as const, scopes: ["*"] })

  test("오류 본문 feedback.ref → feedback.send 가 검증한 failure 를 맥락에 싣는다", async () => {
    const { reports, sink } = collector()
    const registry = await loadRegistry(join(dir, "commands"), { feedback: { sink }, secret: "s".repeat(32) })
    await withHttp({ registry, auth }, async (server) => {
      const unknown = errorOf(await exec(server.url, "users.search", { email: "a@b.c" }))
      assert.equal(unknown.code, "UNKNOWN_COMMAND")
      const { command, ref } = unknown.feedback as { command: string; ref: string }
      assert.equal(command, "feedback.send")
      assert.match(ref, /^f1\.[\w-]+\.[\w-]+$/)
      assert.ok(ref.length <= 300, String(ref.length))
      const invalid = errorOf(await exec(server.url, "users.get", {}))
      assert.equal(invalid.code, "INVALID_ARGUMENT")
      const ok = await exec(server.url, "feedback.send", { ...AGENT_REPORT, command: undefined, ref })
      assert.equal(ok.isError, undefined, JSON.stringify(ok))
      await exec(server.url, "feedback.send", { ...AGENT_REPORT, ref: (invalid.feedback as { ref: string }).ref })
    })
    assert.deepEqual({ ...reports[0]!.context.failure, at: undefined }, { command: "users.search", code: "UNKNOWN_COMMAND", surface: "mcp", at: undefined })
    assert.equal(reports[0]!.context.command, undefined)
    assert.deepEqual(reports[1]!.context.failure?.command, "users.get")
    assert.equal(reports[1]!.context.failure?.code, "INVALID_ARGUMENT")
    // fingerprint = category + command + failure.code
    assert.notEqual(reports[0]!.fingerprint, reports[1]!.fingerprint)
  })

  test("위조 · 다른 principal · 다른 키의 ref = failure 없음 (기록은 된다)", async () => {
    const { reports, sink } = collector()
    const registry = await loadRegistry(join(dir, "commands"), { feedback: { sink }, secret: "s".repeat(32) })
    const otherKey = await loadRegistry(join(dir, "commands"), { feedback: { sink: collector().sink }, secret: "t".repeat(32) })
    let ref = ""
    await withHttp({ registry: otherKey, auth }, async (server) => {
      ref = ((errorOf(await exec(server.url, "users.get", {})).feedback as { ref: string })).ref
    })
    await withHttp({ registry, auth }, async (server) => {
      const own = ((errorOf(await exec(server.url, "users.get", {})).feedback as { ref: string })).ref
      const [v, body, sig] = own.split(".")
      const claims = JSON.parse(Buffer.from(body!, "base64url").toString())
      const forged = `${v}.${Buffer.from(JSON.stringify({ ...claims, k: "EXECUTION_ERROR" })).toString("base64url")}.${sig}`
      await exec(server.url, "feedback.send", { ...AGENT_REPORT, ref })
      await exec(server.url, "feedback.send", { ...AGENT_REPORT, ref: forged })
      await exec(server.url, "feedback.send", { ...AGENT_REPORT, ref: "garbage" })
      await withHttp({ registry, auth: other }, async (second) => {
        await exec(second.url, "feedback.send", { ...AGENT_REPORT, ref: own })
      })
    })
    assert.equal(reports.length, 4)
    assert.deepEqual(reports.map((r) => r.context.failure), [undefined, undefined, undefined, undefined])
  })

  test("영수증 없음: feedback 설정 없음 · hints.errors false · anonymous (feedback.send = PERMISSION_DENIED)", async () => {
    const plain = await loadRegistry(join(dir, "commands"))
    const off = await loadRegistry(join(dir, "commands"), { feedback: { sink: collector().sink, hints: { errors: false } } })
    const on = await loadRegistry(join(dir, "commands"), { feedback: { sink: collector().sink } })
    for (const registry of [plain, off]) {
      await withHttp({ registry, auth }, async (server) => {
        assert.equal(errorOf(await exec(server.url, "users.get", {})).feedback, undefined)
      })
    }
    await withHttp({ registry: on }, async (server) => {
      const anonymous = errorOf(await exec(server.url, "users.get", {}))
      assert.equal(anonymous.feedback, undefined)
      assert.equal(errorOf(await exec(server.url, "feedback.send", AGENT_REPORT)).code, "PERMISSION_DENIED")
    })
  })

  test("CLI --json · EXECUTION_ERROR 본문에도 같은 키 (invoke 경계)", async () => {
    const registry = await loadRegistry(join(dir, "commands"), { feedback: { sink: collector().sink } })
    const error = await invoke(registry, "users.nope", {}, { principal: USER }).catch((e: unknown) => e)
    const { errorJson } = await import("../packages/mext/src/cli/output.ts")
    const body = errorJson(error) as { feedback?: { ref: string } }
    assert.match(body.feedback!.ref, /^f1\./)
  })

  test("도구 설명 · instructions 에 안내 1줄 (hints.tool · hints.instructions)", async () => {
    const registry = await loadRegistry(join(dir, "commands"), { feedback: { sink: collector().sink } })
    const muted = await loadRegistry(join(dir, "commands"), { feedback: { sink: collector().sink, hints: { tool: false } } })
    const hint = 'report it with the "feedback.send" command'
    await withHttp({ registry, auth, tools: "split" }, async (server) => {
      const { tools } = await result<{ tools: { name: string; description: string }[] }>(await rpc(server.url, "tools/list"))
      assert.equal(tools.find((t) => t.name === "query")!.description.includes(hint), false)
      assert.ok(tools.find((t) => t.name === "mutate")!.description.includes(hint))
    })
    await withHttp({ registry: muted, auth }, async (server) => {
      const { tools } = await result<{ tools: { name: string; description: string }[] }>(await rpc(server.url, "tools/list"))
      assert.equal(tools[0]!.description.includes(hint), false)
    })
    const cfg = project("instructions", 'export default { mcp: { instructions: "Use users.get." }, feedback: { sink: () => {} } }\n')
    const { mcpDeclarations } = await import("../packages/mext/src/config.ts")
    assert.match(mcpDeclarations(await loadConfig(cfg)).instructions!, /^Use users\.get\.\n\nIf a command fails/)
    const quiet = project("instructions-off", 'export default { feedback: { sink: () => {}, hints: { instructions: false } } }\n')
    assert.equal(mcpDeclarations(await loadConfig(quiet)).instructions, undefined)
  })
})

describe("형식 · 경로 · 내장 sink (§5.2 ~ §5.4)", () => {
  const BASE: FeedbackReport = {
    id: "00000000-0000-4000-8000-000000000000",
    at: "2026-12-04T00:00:00.000Z",
    source: "agent",
    fingerprint: "0123456789abcdef",
    report: { ...AGENT_REPORT, command: "users.fetch", actual: "no <filter> & no hint" },
    context: {
      server: { name: "acme", version: "1.2.0", manifestHash: "f".repeat(64) },
      surface: "mcp",
      transport: "http",
      client: { name: "claude-code", version: "2.1.0" },
      principal: { id: "user_secret_id", kind: "token" },
      traceId: "0af7651916cd43dd8448eb211c80319c",
      command: { id: "users.get", known: true, readOnly: true },
      failure: { command: "users.get", code: "INVALID_ARGUMENT", at: "2026-12-04T00:00:00.000Z", surface: "mcp" },
    },
  }
  const FREE: FeedbackReport = { ...BASE, report: { message: "The users list is slow.\nIt took 30s." }, context: { ...BASE.context, command: undefined, failure: undefined } }
  const CUSTOM: FeedbackReport = { ...FREE, report: { area: "billing", score: 2 } }

  test("render: 입력 형식별 text · markdown · html · short. principal.id 는 넣지 않는다", () => {
    const text = render(BASE, "text")
    assert.equal(text.subject, "users.get has no email filter")
    assert.equal(
      text.body,
      [
        "users.get has no email filter\n(missing, workaround)",
        "Expected:\nfilter by email",
        "Actual:\nno <filter> & no hint",
        "Proposed fix:\nadd an email argument",
        [
          "Context:",
          "  server: acme@1.2.0 (ffffffffffff)",
          "  surface: mcp (http)",
          "  command: users.get",
          "  failure: users.get INVALID_ARGUMENT at 2026-12-04T00:00:00.000Z",
          "  client: claude-code 2.1.0",
          "  trace: 0af7651916cd43dd8448eb211c80319c",
          "  report: 00000000-0000-4000-8000-000000000000 (0123456789abcdef)",
        ].join("\n"),
      ].join("\n\n") + "\n",
    )
    assert.equal(render(BASE, "short").body, "[workaround] users.get: INVALID_ARGUMENT — users.get has no email filter")
    assert.match(render(BASE, "markdown").body, /### Expected\n\nfilter by email\n\n[^]*- \*\*failure\*\*: `users.get INVALID_ARGUMENT/)
    const html = render(BASE, "html").body
    assert.match(html, /<p>no &lt;filter&gt; &amp; no hint<\/p>/)
    assert.doesNotMatch(html, /<filter>/)
    for (const as of ["text", "markdown", "html", "short"] as const) {
      assert.doesNotMatch(JSON.stringify(render(BASE, as)), /user_secret_id/)
    }
    assert.deepEqual(render(FREE, "short"), { subject: "The users list is slow.", body: "The users list is slow." })
    assert.match(render(FREE, "text").body, /^The users list is slow\.\nIt took 30s\.\n\nContext:/)
    assert.equal(render(CUSTOM, "text").subject, "Feedback for acme")
    assert.match(render(CUSTOM, "text").body, /^Report:\narea: billing\nscore: 2\n/)
    assert.equal(render({ ...BASE, report: { ...BASE.report, summary: "x".repeat(300) } }, "short").body.length, 160)
  })

  test("route: first = 처음 맞는 하나, all = 전부 (예외는 끝에), 마지막 규칙 when 필수 없음", async () => {
    const hit: string[] = []
    const mark = (name: string): FeedbackConfig["sink"] => () => (hit.push(name), { status: "recorded", id: name })
    const ctx = { signal: new AbortController().signal, occurrences: 1, render }
    const first = route([
      { when: (r) => r.report.severity === "blocker", sink: mark("phone") },
      { when: async (r) => r.report.category === "missing", sink: mark("issue") },
      { sink: mark("mail") },
    ])
    assert.deepEqual(await first(BASE, ctx), { status: "recorded", id: "issue" })
    assert.deepEqual(await first({ ...BASE, report: { ...BASE.report, category: "bug" } }, ctx), { status: "recorded", id: "mail" })
    hit.length = 0
    const all = route([{ when: () => true, sink: () => { throw new Error("down") } }, { sink: mark("mail") }], { mode: "all" })
    await assert.rejects(Promise.resolve(all(BASE, ctx)), /down/)
    assert.deepEqual(hit, ["mail"])
    assert.throws(() => route([{ when: () => true, sink: mark("a") }]), /last rule must have no `when`/)
    assert.throws(() => route([]), /non-empty/)
  })

  test("email · mailto · githubIssueLink (URL 상한 잘림) · githubIssue · webhook · jsonl", async () => {
    const ctx = { signal: new AbortController().signal, occurrences: 1, render }
    const mails: unknown[] = []
    await email({ to: "dev@example.com", from: "bot@example.com", send: (mail) => mails.push(mail), as: "html" })(BASE, ctx)
    const mail = mails[0] as Record<string, string>
    assert.deepEqual(Object.keys(mail), ["to", "from", "subject", "text", "html"])
    assert.equal(mail.subject, "users.get has no email filter")
    assert.match(mail.html!, /^<p>/)
    const templated = await email({ to: "dev@example.com", send: (m) => mails.push(m), template: () => ({ subject: "S", body: "B" }) })(BASE, ctx)
    assert.equal(templated, undefined)
    assert.deepEqual(mails[1], { to: "dev@example.com", subject: "S", text: "B" })
    assert.throws(() => email({ to: "nobody", send: () => {} }), /to must be/)

    const draft = mailto({ to: "dev@example.com" })(BASE, ctx) as { status: string; url: string; message?: string }
    assert.equal(draft.status, "draft")
    assert.match(draft.url, /^mailto:dev@example\.com\?subject=users\.get%20has%20no%20email%20filter&body=/)
    assert.equal(draft.message, undefined)
    const long = { ...BASE, report: { ...BASE.report, proposedFix: "z".repeat(4000) } }
    const cut = mailto({ to: "dev@example.com" })(long, ctx) as { url: string; message: string }
    assert.match(decodeURIComponent(cut.url), /\[truncated\]$/)
    assert.match(cut.message, /z{4000}/)

    const link = githubIssueLink({ repo: "acme/server", labels: ["feedback", "agent"] })(BASE, ctx) as { url: string; message?: string }
    assert.match(link.url, /^https:\/\/github\.com\/acme\/server\/issues\/new\?title=users\.get%20has%20no%20email%20filter&labels=feedback%2Cagent&body=users\.get%20has/)
    assert.equal(link.message, undefined)
    const huge = { ...BASE, report: { ...BASE.report, expected: "한".repeat(4000), actual: "글".repeat(4000) } }
    const short = githubIssueLink({ repo: "acme/server" })(huge, ctx) as { url: string; message: string }
    assert.ok(short.url.length <= 8000 && short.url.length > 7000, String(short.url.length))
    assert.match(decodeURIComponent(short.url), /\[truncated\]$/)
    assert.match(short.message, /글{4000}/)
    assert.throws(() => githubIssueLink({ repo: "acme" }), /owner\/name/)

    const requests: { url: string; init: RequestInit }[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, init })
      return url.includes("fail") ? new Response("no", { status: 500 }) : Response.json({ number: 42, html_url: "https://github.com/acme/server/issues/42" }, { status: 201 })
    }) as typeof fetch
    try {
      assert.deepEqual(await githubIssue({ repo: "acme/server", token: "ghp_x", labels: ["agent"] })(BASE, ctx), {
        status: "recorded",
        id: "42",
        url: "https://github.com/acme/server/issues/42",
      })
      assert.equal(requests[0]!.url, "https://api.github.com/repos/acme/server/issues")
      assert.equal((requests[0]!.init.headers as Record<string, string>).authorization, "Bearer ghp_x")
      assert.deepEqual(Object.keys(JSON.parse(requests[0]!.init.body as string)), ["title", "body", "labels"])
      await webhook("https://hooks.example.com/in")(BASE, ctx)
      assert.deepEqual(JSON.parse(requests[1]!.init.body as string), BASE)
      await webhook("https://hooks.example.com/in", { as: "short" })(BASE, ctx)
      assert.deepEqual(JSON.parse(requests[2]!.init.body as string), render(BASE, "short"))
      await assert.rejects(Promise.resolve(webhook("https://hooks.example.com/fail")(BASE, ctx)), /responded 500/)
    } finally {
      globalThis.fetch = realFetch
    }

    const file = join(tmp, "sinks", "nested", "feedback.jsonl")
    await jsonl(file)(BASE, ctx)
    await jsonl(file)(FREE, ctx)
    assert.deepEqual(readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l).id), [BASE.id, FREE.id])
  })

  test("sink ctx.render = 내장 sink 와 같은 글", async () => {
    const dir = project("render-ctx")
    const seen: string[] = []
    const registry = await loadRegistry(join(dir, "commands"), { feedback: { sink: (r, ctx) => void seen.push(ctx.render(r, "short").body) } })
    await send(registry, AGENT_REPORT)
    assert.deepEqual(seen, ["[workaround] users.get — users.get has no email filter"])
  })
})

describe("개발 기본 · 사람 확인 (§1 true · §6)", () => {
  test("feedback: true = mext dev 에서만 (.mext/dev/feedback.jsonl + stderr 1줄). build · run 경로 = FEEDBACK_DEV_ONLY", async () => {
    const dir = project("dev-true", "export default { feedback: true }\n")
    const config = await loadConfig(dir)
    assert.equal(config.feedback, true)
    await assert.rejects(loadRegistry(join(dir, "commands"), config), (e: unknown) => e instanceof MextBuildError && e.issues[0]!.code === "FEEDBACK_DEV_ONLY")
    await assert.rejects(buildProject({ cwd: dir }), (e: unknown) => e instanceof MextBuildError && e.issues.some((i) => i.code === "FEEDBACK_DEV_ONLY"))
    const lines: string[] = []
    const registry = await loadRegistry(join(dir, "commands"), devFeedback(config, dir, (line) => void lines.push(line)))
    const result = await send(registry, AGENT_REPORT)
    assert.equal((result.value as { status: string }).status, "recorded")
    assert.deepEqual(lines, ["feedback: missing users.get has no email filter\n"])
    const saved = JSON.parse(readFileSync(join(dir, ".mext", "dev", "feedback.jsonl"), "utf8"))
    assert.equal(saved.report.summary, "users.get has no email filter")
    const { mcpDeclarations } = await import("../packages/mext/src/config.ts")
    assert.match(mcpDeclarations(config).instructions!, /"feedback\.send" command/)
  })

  test("approval: true = 보내기 전 확인 (ask confirm). 거절 = INPUT_DECLINED + sink 호출 없음 + 영수증 없음. 조건식", async () => {
    const dir = project("approval")
    const { reports, sink } = collector()
    const registry = await loadRegistry(join(dir, "commands"), { feedback: { sink, approval: true } })
    assert.equal(buildManifest(registry).commands.find((c) => c.id === "feedback.send")!.requiresConfirmation, true)
    const asked: { kind: string; message: string }[] = []
    const ok = await invoke(registry, "feedback.send", AGENT_REPORT, { principal: USER, transport: "http", ask: async (request) => (asked.push(request as never), true) })
    assert.equal((ok.value as { status: string }).status, "recorded")
    assert.equal(asked[0]!.kind, "confirm")
    assert.match(asked[0]!.message, /^Run feedback\.send with \{"summary":"users\.get has no email filter"/)
    const declined = await invoke(registry, "feedback.send", AGENT_REPORT, { principal: USER, transport: "http", ask: async () => false }).catch((e: unknown) => e)
    assert.equal((declined as { code: string }).code, "INPUT_DECLINED")
    assert.equal(JSON.stringify(declined).includes('"ref"'), false)
    assert.equal(reports.length, 1)

    const conditional = await loadRegistry(join(dir, "commands"), {
      feedback: { sink, approval: (input, ctx) => input.severity === "blocker" || ctx.principal.kind === "anonymous" },
    })
    await invoke(conditional, "feedback.send", AGENT_REPORT, { principal: USER, transport: "http" })
    const blocker = await invoke(conditional, "feedback.send", { ...AGENT_REPORT, severity: "blocker" }, { principal: USER, transport: "http" }).catch((e: unknown) => e)
    assert.equal((blocker as { code: string }).code, "INPUT_UNAVAILABLE")
    assert.equal(reports.length, 2)
  })
})

describe("중복 · 제한 (§7)", () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

  test("dedupe: 창 안 같은 fingerprint = duplicate (sink 호출 없음, 첫 응답 id · url) · 창 뒤 occurrences = 합친 수 + 1", async () => {
    const dir = project("dedupe")
    const occurrences: number[] = []
    const counts: number[] = []
    let n = 0
    const sink: FeedbackConfig["sink"] = (_r, ctx) => (occurrences.push(ctx.occurrences), { status: "recorded", id: `R${++n}`, url: `https://t.example/${n}` })
    const registry = await loadRegistry(join(dir, "commands"), {
      feedback: { sink, dedupe: { windowMs: 150, onDuplicate: (_f, count) => void counts.push(count) } },
      state: memoryState(),
    })
    const first = (await send(registry, AGENT_REPORT)).value
    assert.deepEqual(first, { status: "recorded", id: "R1", url: "https://t.example/1", message: "Feedback recorded. Thank you." })
    const again = (await send(registry, { ...AGENT_REPORT, summary: "worded differently" })).value
    assert.deepEqual(again, { status: "duplicate", id: "R1", url: "https://t.example/1", message: "This problem was already reported. The report was counted." })
    await send(registry, AGENT_REPORT)
    // 다른 category = 다른 fingerprint
    assert.equal(((await send(registry, { ...AGENT_REPORT, category: "bug" })).value as { id: string }).id, "R2")
    assert.deepEqual(counts, [1, 2])
    await wait(200)
    assert.equal(((await send(registry, AGENT_REPORT)).value as { id: string }).id, "R3")
    assert.deepEqual(occurrences, [1, 1, 3])
    // 창 다시 시작 = 합친 수 초기화
    assert.equal(((await send(registry, AGENT_REPORT)).value as { status: string }).status, "duplicate")
  })

  test("dedupe 는 state 필요 (설정 오류) · sink 실패 = 기록 안 함", async () => {
    const dir = project("dedupe-state", "export default { feedback: { sink: () => {}, dedupe: { windowMs: 1000 } } }\n")
    await assert.rejects(loadConfig(dir), /feedback\.dedupe needs state/)
    await assert.rejects(loadRegistry(join(dir, "commands"), { feedback: { sink: () => {}, dedupe: { windowMs: 1000 } } }), /needs mext\.config\.ts state/)
    let fail = true
    const registry = await loadRegistry(join(dir, "commands"), {
      feedback: { sink: () => { if (fail) throw new Error("down") }, dedupe: { windowMs: 60_000 }, onerror: () => {} },
      state: memoryState(),
    })
    await assert.rejects(send(registry, AGENT_REPORT), /could not be delivered/)
    fail = false
    assert.equal(((await send(registry, AGENT_REPORT)).value as { status: string }).status, "recorded")
  })

  test("rateLimit: principal 별 창 안 perPrincipal 건 · 초과 = RATE_LIMITED (HTTP 429 + retry-after) · false = 끔 · 기본 20", async () => {
    const dir = project("rate")
    const { reports, sink } = collector()
    const registry = await loadRegistry(join(dir, "commands"), { feedback: { sink, rateLimit: { perPrincipal: 2, windowMs: 60_000 } } })
    await send(registry, AGENT_REPORT)
    await send(registry, AGENT_REPORT)
    const error = (await send(registry, AGENT_REPORT).catch((e: unknown) => e)) as MextError<"RATE_LIMITED">
    assert.equal(error.code, "RATE_LIMITED")
    assert.equal(error.details.command, "feedback.send")
    assert.ok(error.details.retry_after_ms > 59_000 && error.details.retry_after_ms <= 60_000)
    assert.equal(JSON.stringify(error.toJSON()).includes('"ref"'), false)
    // 다른 principal 은 따로
    await invoke(registry, "feedback.send", AGENT_REPORT, { principal: { id: "user_2", kind: "token", scopes: ["*"] }, transport: "http" })
    assert.equal(reports.length, 3)

    const shared = memoryState()
    const a = await loadRegistry(join(dir, "commands"), { feedback: { sink, rateLimit: { perPrincipal: 1, windowMs: 60_000 } }, state: shared })
    const b = await loadRegistry(join(dir, "commands"), { feedback: { sink, rateLimit: { perPrincipal: 1, windowMs: 60_000 } }, state: shared })
    await send(a, AGENT_REPORT)
    assert.equal(((await send(b, AGENT_REPORT).catch((e: unknown) => e)) as MextError).code, "RATE_LIMITED")

    // HTTP API = 429 + retry-after (초)
    const api = createMcpFetchHandler({ registry, auth: () => USER, api: { versions: { v1: { status: "current" } } } })
    const response = await api.fetch(
      new Request("http://127.0.0.1:3100/v1/actions/feedback.send", {
        method: "POST",
        headers: { "content-type": "application/json", "mext-request": "1" },
        body: JSON.stringify(AGENT_REPORT),
      }),
    )
    assert.equal(response.status, 429)
    assert.equal(response.headers.get("retry-after"), "60")
    assert.equal(((await response.json()) as { error: { code: string } }).error.code, "RATE_LIMITED")

    const off = await loadRegistry(join(dir, "commands"), { feedback: { sink, rateLimit: false } })
    for (let i = 0; i < 25; i++) await send(off, AGENT_REPORT)
    const defaults = await loadRegistry(join(dir, "commands"), { feedback: { sink } })
    for (let i = 0; i < 20; i++) await send(defaults, AGENT_REPORT)
    assert.equal(((await send(defaults, AGENT_REPORT).catch((e: unknown) => e)) as MextError).code, "RATE_LIMITED")
  })
})
