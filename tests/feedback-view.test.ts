import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chromium } from "playwright-core"
import { buildProject, invoke, loadConfig, MextError, type FeedbackReport, type Principal, type Registry } from "@obov/mext"
import { loadBuild } from "@obov/mext/start"
import { resolveFrames, sanitizeStack, viewHashOf } from "../packages/mext/src/feedback-view.ts"
import { CLIENT_CAPABILITIES_KEY, errorOf, exec, rpc, result, withHttp } from "./support/boundary.ts"

// 화면 (MCP Apps) 오류 (specs/feedback.md §9): 조기 포착기 주입 · 결정적 번들 · 소스맵 보관 · feedback.view · 서버 해석 · 브라우저 포착

const root = join(import.meta.dirname, "..")
const USER: Principal = { id: "user_1", kind: "token", scopes: ["*"] }
const VIEW_HELPER = join(root, "packages/mext/src/view/index.ts")
const g = globalThis as { __viewReports?: FeedbackReport[] }

let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-feedback-view-"))
  symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
})
after(() => rmSync(tmp, { recursive: true, force: true }))

const SINK = "sink: (r) => void (globalThis.__viewReports ??= []).push(r)"

const VIEW_TS = [
  `import { installFeedback } from ${JSON.stringify(VIEW_HELPER)}`,
  'import { explode } from "./explode.ts"',
  "const calls: unknown[] = []",
  ";(window as unknown as { __calls: unknown[] }).__calls = calls",
  "const app = {",
  "  async callServerTool(p: { name: string; arguments?: Record<string, unknown> }) {",
  "    calls.push(p)",
  '    if (p.name === "board.fail") return { isError: true, structuredContent: { error: { code: "BAD", message: "bad input", feedback: { ref: "REF1" } } } }',
  "    return { content: [] }",
  "  },",
  "  getHostCapabilities: () => ({ serverTools: {}, logging: {} }),",
  '  getHostVersion: () => ({ name: "test-host", version: "1.0" }),',
  '  getHostContext: () => ({ theme: "dark", displayMode: "inline", locale: "ko-KR" }),',
  "  async updateModelContext(p: unknown) { calls.push({ model: p }) },",
  "  onteardown: undefined as ((a: unknown, b: unknown) => unknown) | undefined,",
  "}",
  "installFeedback(app)",
  'void app.callServerTool({ name: "board.fail", arguments: {} })',
  "setTimeout(() => explode(42), 0)",
  'void Promise.reject(new Error("nope"))',
  'setTimeout(() => void fetch("https://example.com/x?secret=1").catch(() => {}), 0)',
  "",
].join("\n")

const EXPLODE_TS = ["export function explode(n: number): never {", "  throw new Error(`boom ${n}`)", "}", ""].join("\n")

const HTML = [
  "<!doctype html>",
  "<html>",
  "  <head>",
  `    <meta http-equiv="Content-Security-Policy" content="connect-src 'none'" />`,
  "    <title>Board</title>",
  "  </head>",
  "  <body>",
  '    <script>throw new Error("early 7")</script>',
  '    <script type="module" src="./board.ts"></script>',
  "  </body>",
  "</html>",
  "",
].join("\n")

function project(name: string, feedback: string | undefined): string {
  const dir = join(tmp, name)
  const files: Record<string, string> = {
    "package.json": `${JSON.stringify({ name, private: true, type: "module", dependencies: { "@obov/mext": "*", zod: "*" } })}\n`,
    "mext.config.ts": `export default { mcp: { name: "acme" }${feedback === undefined ? "" : `, feedback: { ${feedback} }`} }\n`,
    "commands/board/show.ts": [
      'import { z } from "zod"',
      'import { defineCommand } from "@obov/mext"',
      'export default defineCommand({ description: "Show the board", input: z.object({}), readOnly: true, ui: "./_views/board.html", execute: () => ({ ok: true }) })',
      "",
    ].join("\n"),
    "commands/board/fail.ts": [
      'import { z } from "zod"',
      'import { defineCommand } from "@obov/mext"',
      'export default defineCommand({ description: "Fail", input: z.object({ n: z.number() }), execute: () => null })',
      "",
    ].join("\n"),
    "commands/board/_views/board.html": HTML,
    "commands/board/_views/board.ts": VIEW_TS,
    "commands/board/_views/explode.ts": EXPLODE_TS,
  }
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  return dir
}

const VIEW_FILE = join(".mext", "ui", "board", "show.html")

async function built(name: string, feedback: string | undefined): Promise<{ dir: string; html: string }> {
  const dir = project(name, feedback)
  await buildProject({ cwd: dir })
  return { dir, html: readFileSync(join(dir, VIEW_FILE), "utf8") }
}

/** 1-based (줄, 열) of the first match */
function positionOf(html: string, needle: string): { line: number; column: number } {
  const index = html.indexOf(needle)
  assert.ok(index >= 0, needle)
  const before = html.slice(0, index).split("\n")
  return { line: before.length, column: before.at(-1)!.length + 1 }
}

function viewInput(html: string, extra: Record<string, unknown> = {}) {
  return { kind: "error", message: "boom 42", count: 1, viewHash: viewHashOf(html)!, resourceUri: "ui://acme/board.show", ...extra }
}

describe("화면 번들 (§9.2)", () => {
  test("view 설정 없음 = 번들 바이트 불변 (feedback 있어도), 설정 = <head> 맨 앞 포착기 · 결정적 · .html.map", async () => {
    const plain = await built("plain", undefined)
    const sendOnly = await built("send-only", SINK)
    assert.equal(sendOnly.html, plain.html)
    assert.throws(() => readFileSync(join(plain.dir, `${VIEW_FILE}.map`)), /ENOENT/)
    assert.equal(viewHashOf(plain.html), undefined)

    const a = await built("view-a", `${SINK}, view: {}`)
    const b = await built("view-b", `${SINK}, view: {}`)
    assert.equal(a.html, b.html)
    assert.equal(readFileSync(join(a.dir, `${VIEW_FILE}.map`), "utf8"), readFileSync(join(b.dir, `${VIEW_FILE}.map`), "utf8"))
    assert.match(a.html, /^<!doctype html>\n<html>\n  <head><script>\(function\(\)\{if\(window\.__mextFeedback\)return;var f=window\.__mextFeedback=\{"v":"[0-9a-f]{16}","u":"ui:\/\/acme\/board\.show","t":"feedback\.view"/)
    // 포착기를 뺀 나머지 = 포착기 없는 번들과 같다 (코드 바이트 불변, sourceMappingURL 없음)
    assert.equal(a.html.replace(/<script>\(function\(\)\{if\(window\.__mextFeedback\)[^<]*<\/script>/, ""), plain.html)
    assert.doesNotMatch(a.html, /sourceMappingURL/)
    const map = JSON.parse(readFileSync(join(a.dir, `${VIEW_FILE}.map`), "utf8")) as { sections: { map: { sources: string[] } }[] }
    assert.deepEqual(map.sections.map((s) => s.map.sources.filter((f) => !f.includes("node_modules") && !f.includes("packages/mext"))), [
      ["commands/board/_views/explode.ts", "commands/board/_views/board.ts"],
    ])
    assert.ok(Buffer.byteLength(a.html) - Buffer.byteLength(plain.html) < 1500)
  })

  test("stack → 원본 위치 (소스맵 index), URL query · fragment 제거", async () => {
    const { dir, html } = await built("frames", `${SINK}, view: {}`)
    const map = readFileSync(join(dir, `${VIEW_FILE}.map`), "utf8")
    const at = positionOf(html, "throw new Error(`boom ${n}`)")
    const stack = `Error: boom 42\n    at explode (about:srcdoc:${at.line}:${at.column})\n    at x@about:srcdoc:1:1\n    at native`
    assert.deepEqual(resolveFrames(stack, map), [{ file: "commands/board/_views/explode.ts", line: 2, column: 3, function: "explode" }])
    assert.deepEqual(resolveFrames(`explode@about:srcdoc:${at.line}:${at.column}`, map), [{ file: "commands/board/_views/explode.ts", line: 2, column: 3, function: "explode" }])
    assert.deepEqual(resolveFrames(stack, undefined), [])
    // document.write · eval 로 평가된 스크립트 = "<anonymous>" 스크립트 기준 위치
    const script = html.slice(html.indexOf('<script type="module">') + '<script type="module">'.length)
    const rel = positionOf(script, "throw new Error(`boom ${n}`)")
    assert.deepEqual(resolveFrames(`at explode (<anonymous>:${rel.line}:${rel.column})`, map), [
      { file: "commands/board/_views/explode.ts", line: 2, column: 3, function: "explode" },
    ])
    assert.equal(
      sanitizeStack("at f (https://cdn.example.com/a.js?token=abc#x:10:5)\nat g (https://h.example/b.js:1:2)"),
      "at f (https://cdn.example.com/a.js:10:5)\nat g (https://h.example/b.js:1:2)",
    )
  })
})

describe("feedback.view (§9.2 · §9.3)", () => {
  let dir: string
  let html: string
  let registry: Registry
  before(async () => {
    ;({ dir, html } = await built("command", `${SINK}, view: {}, rateLimit: false`))
    registry = (await loadBuild(join(dir, ".mext"))).registry
  })

  test("화면 전용 도구 (visibility app) · 자원 검사 · frames 해석 · ref 검증 · stale · fingerprint 정규화", async () => {
    g.__viewReports = []
    const send = (input: unknown) => invoke(registry, "feedback.view", input, { principal: USER, transport: "http" })
    const at = positionOf(html, "throw new Error(`boom ${n}`)")
    const ok = await send(
      viewInput(html, {
        stack: `Error: boom 42\n    at explode (about:srcdoc?x=1:${at.line}:${at.column})`,
        host: { name: "test-host", version: "1.0", capabilities: ["serverTools"], theme: "dark", ignored: "x" },
      }),
    )
    assert.equal((ok.value as { status: string }).status, "recorded")
    const [first] = g.__viewReports
    assert.equal(first!.source, "view")
    assert.deepEqual(first!.report, {
      kind: "error",
      message: "boom 42",
      stack: `Error: boom 42\n    at explode (about:srcdoc?x=1:${at.line}:${at.column})`,
      count: 1,
      frames: [{ file: "commands/board/_views/explode.ts", line: 2, column: 3, function: "explode" }],
    })
    assert.deepEqual(first!.context.view, {
      resourceUri: "ui://acme/board.show",
      viewHash: viewHashOf(html),
      host: { name: "test-host", version: "1.0", capabilities: ["serverTools"], theme: "dark" },
    })

    // 숫자만 다른 message = 같은 fingerprint. 옛 화면 = stale, 해석 없음
    await send(viewInput(html, { message: "boom 43", stack: `at explode (about:srcdoc:${at.line}:${at.column})` }))
    assert.equal(g.__viewReports[1]!.fingerprint, first!.fingerprint)
    await send(viewInput(html, { viewHash: "0".repeat(16), stack: `at explode (about:srcdoc:${at.line}:${at.column})` }))
    assert.equal(g.__viewReports[2]!.context.view!.stale, true)
    assert.equal(g.__viewReports[2]!.report.frames, undefined)

    // 이 서버의 화면이 아님 = INVALID_ARGUMENT (영수증 없음)
    const foreign = (await send(viewInput(html, { resourceUri: "ui://other/board.show" })).catch((e: unknown) => e)) as MextError
    assert.equal(foreign.code, "INVALID_ARGUMENT")
    assert.equal((foreign.toJSON() as { feedback?: unknown }).feedback, undefined)

    // 화면발 도구 실패의 ref → failure
    const failed = (await invoke(registry, "board.fail", {}, { principal: USER, transport: "http" }).catch((e: unknown) => e)) as MextError
    const ref = (failed.toJSON() as unknown as { feedback: { ref: string } }).feedback.ref
    await send(viewInput(html, { kind: "tool", message: "board.fail: INVALID_ARGUMENT", ref }))
    assert.equal(g.__viewReports.at(-1)!.context.failure?.command, "board.fail")
  })

  test("envelope (§9.3): 서버 수신 · 내용별 fingerprint · relay 가 원래 바이트로 POST (+ tags)", async () => {
    g.__viewReports = []
    const send = (input: unknown) => invoke(registry, "feedback.view", input, { principal: USER, transport: "http" })
    const event = JSON.stringify({ event_id: "e1", message: "hi", tags: { a: "1" } })
    const envelope = `${JSON.stringify({ event_id: "e1" })}\n${JSON.stringify({ type: "event", length: Buffer.byteLength(event) })}\n${event}\n${JSON.stringify({ type: "attachment" })}\nraw-bytes\n`
    await send(viewInput(html, { kind: "envelope", message: "envelope", envelope, host: { name: "test-host", platform: "web" } }))
    await send(viewInput(html, { kind: "envelope", message: "envelope", envelope: Buffer.from("other\n").toString("base64"), encoding: "base64" }))
    const [first, second] = g.__viewReports
    assert.deepEqual(first!.report, { kind: "envelope", message: "envelope", count: 1, envelope })
    assert.equal(second!.report.encoding, "base64")
    assert.notEqual(first!.fingerprint, second!.fingerprint)
    // envelope 없는 envelope = INVALID_ARGUMENT, 64KB 초과 = INVALID_ARGUMENT
    for (const extra of [{ kind: "envelope" }, { kind: "envelope", envelope: "x".repeat(65_537) }]) {
      const error = (await send(viewInput(html, extra)).catch((e: unknown) => e)) as MextError
      assert.equal(error.code, "INVALID_ARGUMENT")
    }

    const { relay } = await import("@obov/mext/feedback")
    const received: { type?: string; body: Buffer }[] = []
    const { createServer } = await import("node:http")
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (c: Buffer) => chunks.push(c))
      req.on("end", () => {
        received.push({ type: req.headers["content-type"], body: Buffer.concat(chunks) })
        res.statusCode = req.url === "/fail" ? 500 : 200
        res.end()
      })
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const ctx = { signal: new AbortController().signal } as never
    try {
      await relay(`${base}/api/1/envelope/`)(first!, ctx)
      assert.equal(received[0]!.type, "application/x-sentry-envelope")
      assert.equal(received[0]!.body.toString(), envelope)
      await relay(`${base}/x`)(second!, ctx)
      assert.equal(received[1]!.body.toString(), "other\n")

      await relay(`${base}/x`, { tags: true })(first!, ctx)
      const lines = received[2]!.body.toString().split("\n")
      const tagged = JSON.parse(lines[2]!) as { tags: Record<string, string> }
      assert.equal(JSON.parse(lines[1]!).length, Buffer.byteLength(lines[2]!))
      assert.equal(tagged.tags.a, "1")
      assert.equal(tagged.tags["mext.view"], "ui://acme/board.show")
      assert.equal(tagged.tags["mext.host"], "test-host")
      assert.equal(tagged.tags["mext.principal"], "user_1")
      assert.equal(lines[4], "raw-bytes")
      // 해석 불가 = 원본 그대로
      await relay(`${base}/x`, { tags: true })(second!, ctx)
      assert.equal(received[3]!.body.toString(), "other\n")

      await assert.rejects(async () => relay(`${base}/fail`)(first!, ctx), /responded 500/)
      await assert.rejects(Promise.resolve().then(() => relay(`${base}/x`)({ ...first!, source: "agent" }, ctx)), TypeError)
    } finally {
      server.close()
    }
  })

  test("MCP: tools/list 의 _meta.ui.visibility = [\"app\"] (UI 지원 클라이언트만)", async () => {
    await withHttp({ registry, auth: () => USER }, async (server) => {
      const meta = { [CLIENT_CAPABILITIES_KEY]: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } } }
      type Tools = { tools: { name: string; description: string; _meta?: { ui?: { visibility?: string[] } } }[] }
      const { tools } = await result<Tools>(await rpc(server.url, "tools/list", {}, { meta }))
      assert.deepEqual(tools.find((t) => t.name === "feedback.view")?._meta?.ui, { visibility: ["app"] })
      // UI 미지원 클라이언트 = 화면 전용 도구 없음 (apps.md §7)
      const plain = await result<Tools>(await rpc(server.url, "tools/list"))
      assert.equal(plain.tools.some((t) => t.name === "feedback.view"), false)
      assert.equal(errorOf(await exec(server.url, "feedback.view", { kind: "nope" })).code, "INVALID_ARGUMENT")
    })
  })

  test("설정 검사: capture · maxPerLoad · 모르는 키", async () => {
    for (const [view, message] of [
      ['{ capture: ["error", "dom"] }', /feedback\.view\.capture must be a list/],
      ["{ maxPerLoad: 0 }", /maxPerLoad must be an integer from 1 to 100/],
      ["{ notify: true }", /unknown feedback\.view key: notify/],
    ] as const) {
      const bad = project(`config-${view.length}-${String(message).length}`, `sink: () => {}, view: ${view}`)
      await assert.rejects(loadConfig(bad), message)
    }
  })
})

/** 브라우저를 띄울 수 없는 이유 (없음 = 띄울 수 있다) */
async function browserProblem(): Promise<string | undefined> {
  if (process.versions.bun !== undefined) return "Playwright runs on Node.js only in this suite"
  try {
    const executablePath = process.env.MEXT_UI_BROWSER
    const browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" })
    await browser.close()
    return undefined
  } catch (error) {
    return `no browser (${(error instanceof Error ? error.message : String(error)).split("\n")[0]})`
  }
}

describe("브라우저: 포착기 · installFeedback → feedback.view → 서버 해석", () => {
  test("초기화 전 예외 · 예외 · rejection · tool 오류 (ref) · CSP · 호스트 맥락 · notifyModel", async (t) => {
    const skip = await browserProblem()
    if (skip) return t.skip(skip)
    const { dir, html } = await built("browser", `${SINK}, view: { notifyModel: true }, rateLimit: false`)
    const executablePath = process.env.MEXT_UI_BROWSER
    const browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" })
    let calls: { name?: string; arguments?: Record<string, unknown>; model?: unknown }[]
    try {
      // 호스트처럼 srcdoc iframe 에 띄운다 (위치 = 문서 기준 about:srcdoc)
      const page = await browser.newPage()
      await page.setContent(`<iframe sandbox="allow-scripts allow-same-origin" srcdoc="${html.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`)
      const frame = await (await page.waitForSelector("iframe")).contentFrame()
      await frame!.waitForFunction(() => {
        const c = (window as unknown as { __calls?: { name?: string }[] }).__calls ?? []
        return c.filter((x) => x.name === "feedback.view").length >= 5
      })
      calls = await frame!.evaluate(() => (window as unknown as { __calls: never[] }).__calls)
    } finally {
      await browser.close()
    }
    const reports = calls.filter((c) => c.name === "feedback.view").map((c) => c.arguments!)
    const byKind = Object.fromEntries(reports.map((r) => [`${String(r.kind)}:${String(r.message)}`, r]))
    assert.deepEqual(Object.keys(byKind).sort(), [
      "csp:connect-src https://example.com",
      "error:boom 42",
      "error:early 7",
      "rejection:nope",
      "tool:board.fail: BAD: bad input",
    ])
    assert.equal(byKind["tool:board.fail: BAD: bad input"]!.ref, "REF1")
    for (const r of reports) {
      assert.equal(r.viewHash, viewHashOf(html))
      assert.equal(r.resourceUri, "ui://acme/board.show")
      assert.deepEqual(r.host, { name: "test-host", version: "1.0", capabilities: ["serverTools", "logging"], displayMode: "inline", theme: "dark", locale: "ko-KR" })
    }
    assert.ok(calls.some((c) => JSON.stringify(c.model ?? "").includes("The view hit an error: error boom 42")))

    // 서버: 실제 브라우저 stack → 원본 위치
    const registry = (await loadBuild(join(dir, ".mext"))).registry
    g.__viewReports = []
    await invoke(registry, "feedback.view", byKind["error:boom 42"], { principal: USER, transport: "http" })
    const frames = g.__viewReports[0]!.report.frames as { file: string; line: number }[]
    assert.deepEqual(frames[0] && { file: frames[0].file, line: frames[0].line }, { file: "commands/board/_views/explode.ts", line: 2 })
  })
})

describe("installFeedback (포착기 큐 · 상한 · teardown · 전송 경로)", () => {
  /** 포착기를 vm 창에서 실행하고 window 로 노출 */
  async function sandbox(settings: { maxPerLoad?: number; capture?: string[]; stack?: boolean }) {
    const { captureView } = await import("../packages/mext/src/feedback-view.ts")
    const { html } = captureView("<head></head>", [], "ui://acme/board.show", { tool: "feedback.view", config: settings as never })
    const script = /<script>(.*)<\/script>/s.exec(html)![1]!
    const handlers: Record<string, ((ev: unknown) => void)[]> = {}
    const win: Record<string, unknown> = {
      addEventListener: (type: string, fn: (ev: unknown) => void) => void (handlers[type] ??= []).push(fn),
      document: { addEventListener: (type: string, fn: (ev: unknown) => void) => void (handlers[type] ??= []).push(fn) },
      URL,
    }
    win.window = win
    const { runInNewContext } = await import("node:vm")
    runInNewContext(script, win)
    ;(globalThis as { window?: unknown }).window = win
    const fire = (type: string, ev: unknown) => handlers[type]?.forEach((fn) => fn(ev))
    return { fire, win }
  }
  after(() => void delete (globalThis as { window?: unknown }).window)

  test("설치 전 큐 → 설치 때 전송, 같은 오류 반복 = teardown 에 추가 횟수, maxPerLoad, 해제", async () => {
    const { installFeedback, reportProblem, reportViewError } = await import("../packages/mext/src/view/index.ts")
    const { fire } = await sandbox({ maxPerLoad: 3 })
    const early = new Error("early")
    fire("error", { error: early })
    const sent: Record<string, unknown>[] = []
    let teardown = 0
    const app = {
      callServerTool: async (p: { name: string; arguments?: Record<string, unknown> }) => (sent.push(p.arguments!), { content: [] }),
      getHostCapabilities: () => ({ serverTools: {} }),
      onteardown: (() => (teardown++, {})) as ((a: unknown, b: unknown) => unknown) | undefined,
    }
    const off = installFeedback(app)
    assert.deepEqual(sent.map((s) => [s.kind, s.message, s.count]), [["error", "early", 1]])
    fire("error", { error: early })
    fire("error", { error: early })
    fire("unhandledrejection", { reason: "plain string" })
    reportProblem(app, { message: "The chart is unreadable" })
    reportViewError(app, new Error("shape mismatch"), { ref: "R" })
    assert.deepEqual(sent.map((s) => [s.kind, s.message, s.count]), [
      ["error", "early", 1],
      ["rejection", "plain string", 1],
      ["user", "The chart is unreadable", 1],
    ])
    await app.onteardown!({}, {})
    assert.equal(teardown, 1)
    // 상한 3 = teardown 의 추가 횟수도 더 보내지 않는다
    assert.equal(sent.length, 3)
    off()
    assert.equal(app.onteardown !== undefined && teardown === 1, true)
  })

  test("teardown = 보낸 오류의 추가 횟수만 1번 더 (count = 추가분), stack false = stack 없음", async () => {
    const { installFeedback } = await import("../packages/mext/src/view/index.ts")
    const { fire } = await sandbox({ stack: false })
    const sent: Record<string, unknown>[] = []
    const app = {
      callServerTool: async (p: { name: string; arguments?: Record<string, unknown> }) => (sent.push(p.arguments!), { content: [] }),
      getHostCapabilities: () => ({ serverTools: {} }),
      onteardown: undefined as ((a: unknown, b: unknown) => unknown) | undefined,
    }
    installFeedback(app)
    const error = new Error("again")
    for (let i = 0; i < 4; i++) fire("error", { error })
    await app.onteardown!({}, {})
    assert.deepEqual(sent.map((s) => [s.message, s.count, "stack" in s]), [
      ["again", 1, false],
      ["again", 3, false],
    ])
  })

  test("viewTransport: string · Uint8Array (base64) · 64KB 초과 413 · 도구 오류 500 · 설정 없음 = 보내지 않음", async () => {
    const { viewTransport } = await import("../packages/mext/src/view/index.ts")
    delete (globalThis as { window?: unknown }).window
    const none = await viewTransport({ callServerTool: async () => assert.fail("sent") })({ body: "x" })
    assert.deepEqual(none, {})
    await sandbox({})
    const sent: Record<string, unknown>[] = []
    let error = false
    const app = {
      callServerTool: async (p: { name: string; arguments?: Record<string, unknown> }) => {
        assert.equal(p.name, "feedback.view")
        sent.push(p.arguments!)
        return { isError: error, content: [] }
      },
      getHostVersion: () => ({ name: "h", version: "2" }),
    }
    const transport = viewTransport(app)
    assert.deepEqual(await transport({ body: "env\n" }), { statusCode: 200 })
    assert.deepEqual(await transport({ body: new Uint8Array([0, 255, 10]) }), { statusCode: 200 })
    assert.deepEqual(await transport({ body: "x".repeat(65_537) }), { statusCode: 413 })
    error = true
    assert.deepEqual(await transport({ body: "env" }), { statusCode: 500 })
    assert.equal(sent.length, 3)
    assert.deepEqual(sent[0], { kind: "envelope", message: "envelope", envelope: "env\n", count: 1, viewHash: sent[0]!.viewHash, resourceUri: "ui://acme/board.show", host: { name: "h", version: "2" } })
    assert.equal(sent[1]!.encoding, "base64")
    assert.deepEqual([...Buffer.from(sent[1]!.envelope as string, "base64")], [0, 255, 10])
  })

  test("serverTools 없음 = 호스트 logging 으로만, 둘 다 없음 = 버림. capture 에 tool 없음 = callServerTool 그대로", async () => {
    const { installFeedback } = await import("../packages/mext/src/view/index.ts")
    const { fire } = await sandbox({ capture: ["error"] })
    const logs: unknown[] = []
    const calls: unknown[] = []
    const callServerTool = async (p: unknown) => (calls.push(p), { isError: true, content: [{ type: "text", text: "x" }] })
    const app = { callServerTool, getHostCapabilities: () => ({ logging: {} }), sendLog: async (p: unknown) => void logs.push(p) }
    installFeedback(app)
    assert.equal(app.callServerTool, callServerTool)
    fire("error", { error: new Error("no relay") })
    fire("unhandledrejection", { reason: new Error("not captured") })
    assert.equal(calls.length, 0)
    assert.deepEqual((logs as { level: string; logger: string; data: { message: string } }[]).map((l) => [l.level, l.logger, l.data.message]), [["error", "mext.feedback", "no relay"]])
  })
})
