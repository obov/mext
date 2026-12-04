import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import {
  buildManifest,
  buildProject,
  invoke,
  loadConfig,
  loadRegistry,
  MextBuildError,
  type FeedbackConfig,
  type FeedbackReport,
  type Principal,
  type Registry,
} from "@obov/mext"
import { loadBuild } from "@obov/mext/start"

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
    const registry = await loadRegistry(join(dir, "commands"), { feedback: collector() })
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
    assert.equal(typeof (await loadConfig(ok)).feedback?.sink, "function")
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
