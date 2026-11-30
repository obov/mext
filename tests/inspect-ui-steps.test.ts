import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { z } from "zod"
import { createRegistry, defineCommand, runCli, startMcpHttpServer, withViews, type CliIo, type McpHttpServer } from "@obov/mext"
import {
  createInspector,
  parseProfiles,
  parseScenario,
  prepareApps,
  runScenario,
  ScenarioFileError,
  startUiServer,
  VIEW_FRAMES,
  VIEW_STATUS,
  type Inspector,
  type ScenarioResult,
  type UiDriver,
  type UiOutcome,
  type UiPage,
} from "@obov/mext/inspect"

// 화면 시나리오 단계 (specs/apps.md §10.9): 형식 검사 · 실행기 (여는 호출 · 페이지 URL · 동작 · 다시 읽기 · 화면발 호출 · 스크린샷) ·
// CLI --ui · 웹 UI = UI_UNAVAILABLE. 브라우저 = 가짜 드라이버 (실제 브라우저 = tests/ui-playwright.test.ts)

const repo = join(import.meta.dirname, "..")
const tmpRoots: string[] = []
after(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true })
})
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpRoots.push(dir)
  return dir
}

const profiles = parseProfiles({ profiles: { anonymous: {} } }, "inline")
const scenarioOf = (steps: unknown[], file = "/x/view-flow.json") => parseScenario({ name: "view flow", as: "anonymous", steps }, file, profiles)

describe("ui 단계 형식 (§10.9)", () => {
  const issues = (step: unknown): string[] => {
    try {
      scenarioOf([step])
    } catch (error) {
      assert.ok(error instanceof ScenarioFileError)
      return [...error.issues]
    }
    return []
  }

  test("정상: 여는 호출 필드 (call 단계와 같다) + actions · timeoutMs", () => {
    const scenario = scenarioOf([
      {
        ui: "sales.report",
        input: { q: 1 },
        confirmed: true,
        expect: { ok: true },
        save: { flag: "ok" },
        timeoutMs: 800,
        actions: [
          { click: "#go" },
          { fill: "input", text: "" },
          { press: "input", key: "Enter" },
          { expect: { selector: "li", text: "a", count: 2 } },
          { expect: { calls: [{ tool: "sales.refresh", ok: true }] } },
          { screenshot: "after-go.1", page: true },
        ],
      },
    ])
    assert.deepEqual(scenario.steps[0], {
      ui: "sales.report",
      input: { q: 1 },
      confirmed: true,
      expect: { ok: true },
      save: { flag: "ok" },
      timeoutMs: 800,
      actions: [
        { click: "#go" },
        { fill: "input", text: "" },
        { press: "input", key: "Enter" },
        { expect: { selector: "li", text: "a", count: 2 } },
        { expect: { calls: [{ tool: "sales.refresh", ok: true }] } },
        { screenshot: "after-go.1", page: true },
      ],
    })
  })

  test("오류: 다른 단계 키와 같이 씀 · 모르는 키 · 동작 키가 하나가 아님 · 인자 · screenshot 이름 · expect 모양", () => {
    assert.deepEqual(issues({ ui: "a", call: "b" }), ['steps[1]: "ui" cannot be combined with "call", "commands" or "agent"'])
    assert.deepEqual(issues({ ui: "" }), ["steps[1].ui: must be a view tool name"])
    assert.deepEqual(issues({ ui: "a", wait: 1 }), ["steps[1].wait: unknown key"])
    assert.deepEqual(issues({ ui: "a", timeoutMs: 0 }), ["steps[1].timeoutMs: must be a positive number"])
    assert.deepEqual(issues({ ui: "a", actions: {} }), ["steps[1].actions: must be an array of actions"])
    assert.deepEqual(issues({ ui: "a", actions: [{ click: "a", fill: "b" }, {}, "x"] }), [
      'steps[1].actions[1]: needs exactly one of "click", "fill", "press", "expect", "screenshot"',
      'steps[1].actions[2]: needs exactly one of "click", "fill", "press", "expect", "screenshot"',
      'steps[1].actions[3]: must be an object ({ "click": … } · { "fill": …, "text": … } · …)',
    ])
    assert.deepEqual(issues({ ui: "a", actions: [{ click: "" }, { fill: "x" }, { press: "x" }, { click: "x", text: "y" }] }), [
      "steps[1].actions[1].click: must be a non-empty string",
      "steps[1].actions[2].text: must be a string (the value to type)",
      "steps[1].actions[3].key: must be a non-empty string",
      'steps[1].actions[4].text: unknown key for "click"',
    ])
    assert.deepEqual(issues({ ui: "a", actions: [{ screenshot: "../x" }, { screenshot: "y", page: 1 }] }), [
      'steps[1].actions[1].screenshot: must be a file name of letters, digits, ".", "_" or "-" (no folders)',
      "steps[1].actions[2].page: must be true or false",
    ])
    assert.deepEqual(
      issues({
        ui: "a",
        actions: [{ expect: { text: "x" } }, { expect: { selector: "li", count: -1 } }, { expect: { calls: [] } }, { expect: { calls: [{ ok: true }], selector: "li" } }],
      }),
      [
        'steps[1].actions[1].expect.selector: must be a selector (or use "calls")',
        "steps[1].actions[2].expect.count: must be a whole number (0 or more)",
        'steps[1].actions[3].expect.calls: must be a non-empty array of { "tool": …, "ok"?, "value"?, "error"? }',
        'steps[1].actions[4].expect.selector: cannot be combined with "calls"',
        "steps[1].actions[4].expect.calls[1].tool: must be a tool name",
      ],
    )
  })
})

interface FakeOptions {
  /** #mext-view-status 를 읽을 때마다 앞에서 하나씩 (마지막 값 유지) */
  status?: string[]
  /** 선택자 → 읽을 때마다 앞에서 하나씩 (마지막 값 유지). 없음 = [] */
  texts?: Record<string, string[][]>
  onClick?: (selector: string, url: URL) => Promise<void> | void
  /** 이 선택자의 click · fill · press = throw */
  missing?: string
  openError?: string
}

function fakeDriver(options: FakeOptions = {}): UiDriver & { log: string[]; urls: URL[]; closed: number } {
  const log: string[] = []
  const urls: URL[] = []
  const queues = new Map(Object.entries(options.texts ?? {}).map(([k, v]) => [k, [...v]]))
  const status = [...(options.status ?? ["ready"])]
  const next = <T>(queue: T[], fallback: T): T => (queue.length > 1 ? queue.shift()! : (queue[0] ?? fallback))
  const driver = {
    name: "fake",
    log,
    urls,
    closed: 0,
    async open({ url, frames, timeoutMs }: { url: string; frames: readonly string[]; timeoutMs: number }): Promise<UiPage> {
      if (options.openError) throw new Error(options.openError)
      assert.deepEqual(frames, VIEW_FRAMES)
      assert.ok(timeoutMs >= 15_000)
      const parsed = new URL(url)
      urls.push(parsed)
      const act = (kind: string, selector: string) => {
        log.push(`${kind} ${selector}`)
        if (selector === options.missing) throw new Error(`no element matches ${selector}`)
      }
      return {
        async click(selector) {
          act("click", selector)
          await options.onClick?.(selector, parsed)
        },
        async fill(selector, text) {
          act("fill", `${selector}=${text}`)
          if (selector === options.missing) throw new Error(`no element matches ${selector}`)
        },
        async press(selector, key) {
          act("press", `${selector}:${key}`)
        },
        async texts(selector, o = {}) {
          if (o.page === true) {
            assert.equal(selector, VIEW_STATUS)
            return [next(status, "loading")]
          }
          return next(queues.get(selector) ?? [], [])
        },
        async screenshot(file, o = {}) {
          log.push(`screenshot ${o.page === true ? "page" : "view"}`)
          writeFileSync(file, "png")
        },
        async close() {
          driver.closed++
        },
      }
    },
  }
  return driver
}

describe("ui 단계 실행 (§10.9, 가짜 드라이버)", () => {
  let mext: McpHttpServer
  let inspector: Inspector
  let cwd: string
  const PAGE = "http://127.0.0.1:1/"

  before(async () => {
    const view = (description: string, ui: unknown, execute: () => unknown) => defineCommand({ description, readOnly: true, input: z.object({}), ui, execute } as never)
    mext = await startMcpHttpServer({
      registry: withViews(
        createRegistry({
          commands: [
            { id: "sales.report", file: "sales/report.ts", command: view("Sales report", { entry: "./v.html" }, () => ({ ok: true, rows: 2 })) },
            { id: "sales.refresh", file: "sales/refresh.ts", command: view("Refresh", { visibility: ["app"] }, () => ({ refreshed: true })) },
          ],
        }),
        { html: async () => "<!doctype html><p>sales</p>" },
      ),
      name: "shop",
      server: { port: 0 },
    })
    inspector = createInspector({ url: mext.url, profiles, env: {} })
    cwd = tmp("mext-ui-steps-")
  })
  after(async () => {
    inspector.close()
    await mext.close()
  })

  const run = (steps: unknown[], driver: UiDriver | undefined, more: { pageUrl?: string | null; appsUnavailable?: string } = {}): Promise<ScenarioResult> =>
    runScenario(inspector, scenarioOf(steps), {
      ...(driver
        ? {
            ui: {
              driver,
              screenshots: "shots",
              cwd,
              ...(more.pageUrl === null ? {} : { pageUrl: more.pageUrl ?? PAGE }),
              ...(more.appsUnavailable ? { appsUnavailable: more.appsUnavailable } : {}),
            },
          }
        : {}),
    })

  test("여는 호출 (MCP Apps 선언 · 기록) → 페이지 URL (view · as · record · confirmed) → ready → 동작 순서 · {{변수}} · 다시 읽기 · 스크린샷", async () => {
    const driver = fakeDriver({ status: ["loading", "loading", "ready"], texts: { li: [[], [], ["a", "Buy true"]] } })
    const result = await run(
      [
        {
          ui: "sales.report",
          confirmed: true,
          expect: { ok: true, value: { rows: 2 } },
          save: { flag: "ok" },
          actions: [
            { fill: "input[name=text]", text: "Buy {{flag}}" },
            { press: "input[name=text]", key: "Enter" },
            { click: "#add" },
            { expect: { selector: "li", text: "Buy true", count: 2 } },
            { screenshot: "added" },
            { screenshot: "whole", page: true },
          ],
        },
      ],
      driver,
    )
    const [step] = result.steps
    assert.deepEqual(step!.failures, [])
    assert.equal(step!.name, "sales.report view as anonymous")
    const record = inspector.history().find((r) => r.id === step!.record)!
    assert.deepEqual([record.command, record.ok, record.confirmed], ["sales.report", true, true])
    // 여는 호출 = 도구 직접 · MCP Apps 선언
    assert.ok(JSON.stringify(record.exchanges).includes("io.modelcontextprotocol/ui"))
    assert.equal(driver.urls.length, 1)
    assert.deepEqual(Object.fromEntries(driver.urls[0]!.searchParams), { view: "sales.report", as: "anonymous", record: String(record.id), confirmed: "1" })
    assert.equal(driver.urls[0]!.origin + driver.urls[0]!.pathname, PAGE)
    assert.deepEqual(driver.log, ["fill input[name=text]=Buy true", "press input[name=text]:Enter", "click #add", "screenshot view", "screenshot page"])
    const outcome = step!.outcome as UiOutcome
    assert.deepEqual(outcome, { ok: true, value: { ok: true, rows: 2 }, screenshots: [join("shots", "view-flow", "added.png"), join("shots", "view-flow", "whole.png")], calls: [] })
    assert.equal(readFileSync(join(cwd, "shots/view-flow/added.png"), "utf8"), "png")
    assert.equal(driver.closed, 1)
  })

  test("화면발 호출 기대 = via view · 부모 = 여는 호출, 앞 확인 뒤에 생긴 것만 순서대로. 다른 결과 = calls[n] 실패", async () => {
    const driver = fakeDriver({
      onClick: async (selector, url) => {
        const parent = Number(url.searchParams.get("record"))
        if (selector === "#refresh") await inspector.viewCall("sales.refresh", {}, { profile: "anonymous", parent })
      },
    })
    const result = await run(
      [
        {
          ui: "sales.report",
          actions: [
            { click: "#refresh" },
            { expect: { calls: [{ tool: "sales.refresh", ok: true, value: { refreshed: true } }] } },
            { click: "#refresh" },
            { expect: { calls: [{ tool: "sales.refresh", error: "PERMISSION_DENIED" }] } },
          ],
        },
      ],
      driver,
    )
    const [step] = result.steps
    assert.deepEqual(step!.failures.map((f) => [f.path, f.expected, f.actual]), [["actions[4].calls[1].ok", false, true]])
    assert.deepEqual((step!.outcome as UiOutcome).calls, [
      { tool: "sales.refresh", ok: true },
      { tool: "sales.refresh", ok: true },
    ])
    // 실패 = 페이지 스크린샷 step-<n>-failure.png
    assert.deepEqual((step!.outcome as UiOutcome).screenshots, [join("shots", "view-flow", "step-1-failure.png")])
    assert.ok(existsSync(join(cwd, "shots/view-flow/step-1-failure.png")))
  })

  test("동작 실패 = actions[n] (이유) + 나머지 건너뜀. 기대가 시간 안에 안 맞음 = 마지막 읽은 값. 수가 모자란 calls", async () => {
    const missing = fakeDriver({ missing: "#nope" })
    const [a] = (await run([{ ui: "sales.report", actions: [{ click: "#nope" }, { click: "#after" }] }], missing)).steps
    assert.deepEqual(a!.failures, [{ path: "actions[1]", expected: { click: "#nope" }, actual: "no element matches #nope" }])
    assert.deepEqual(missing.log, ["click #nope", "screenshot page"])

    const slow = fakeDriver({ texts: { li: [["x"]] } })
    const started = Date.now()
    const [b] = (await run([{ ui: "sales.report", timeoutMs: 300, actions: [{ expect: { selector: "li", text: "y" } }, { expect: { calls: [{ tool: "sales.refresh" }] } }] }], slow)).steps
    assert.ok(Date.now() - started >= 300)
    assert.deepEqual(b!.failures, [{ path: "actions[1].expect", expected: { selector: "li", text: "y" }, actual: { count: 1, texts: ["x"] } }])

    const [c] = (await run([{ ui: "sales.report", timeoutMs: 200, actions: [{ expect: { calls: [{ tool: "sales.refresh" }] } }] }], fakeDriver())).steps
    assert.deepEqual(c!.failures, [{ path: "actions[1].calls", expected: ["sales.refresh"], actual: [] }])

    const [d] = (await run([{ ui: "sales.report", actions: [{ fill: "x", text: "{{nothing}}" }] }], fakeDriver())).steps
    assert.deepEqual(d!.failures, [{ path: "actions[1]", expected: "{{nothing}}", actual: undefined }])
  })

  test("페이지 상태 failed · 열기 실패 · 드라이버 없음 (UI_UNAVAILABLE) · 페이지 없음 (APPS_UNAVAILABLE). 여는 호출 기대는 그대로 판정", async () => {
    const step = [{ ui: "sales.report", expect: { ok: false }, actions: [{ click: "#x" }] }]
    const failed = (await run(step, fakeDriver({ status: ["failed: sales.report is not a view tool"] }))).steps[0]!
    assert.deepEqual(failed.failures.map((f) => [f.path, f.actual]), [
      ["ok", true],
      ["ui", "failed: sales.report is not a view tool"],
    ])
    const open = (await run(step, fakeDriver({ openError: "cannot start a browser" }))).steps[0]!
    assert.deepEqual(open.failures.at(-1), { path: "ui", expected: "the inspect ui page opened", actual: "cannot start a browser" })
    const none = (await run(step, undefined)).steps[0]!
    assert.match(String(none.failures.at(-1)!.actual), /^UI_UNAVAILABLE: no UI driver \(run the scenario with mext inspect run --ui <module>/)
    assert.equal((none.outcome as UiOutcome).ok, true)
    const apps = (await run(step, fakeDriver(), { pageUrl: null, appsUnavailable: "ext-apps missing" })).steps[0]!
    assert.deepEqual(apps.failures.at(-1), { path: "ui", expected: "the Apps panel", actual: "APPS_UNAVAILABLE: ext-apps missing" })
  })
})

describe("CLI --ui · 웹 UI (§10.9)", () => {
  let mext: McpHttpServer
  let project: string

  before(async () => {
    mext = await startMcpHttpServer({
      registry: withViews(
        createRegistry({ commands: [{ id: "sales.report", file: "sales/report.ts", command: defineCommand({ description: "Sales", readOnly: true, input: z.object({}), ui: "./v.html", execute: () => ({ rows: 2 }) } as never) }] }),
        { html: async () => "<!doctype html><p>sales</p>" },
      ),
      name: "shop",
      server: { port: 0 },
    })
    project = tmp("mext-ui-cli-")
    mkdirSync(join(project, "node_modules"))
    for (const pkg of ["@modelcontextprotocol", "zod", "rolldown", "@rolldown"]) {
      if (existsSync(join(repo, "node_modules", pkg))) symlinkSync(join(repo, "node_modules", pkg), join(project, "node_modules", pkg), "dir")
    }
    mkdirSync(join(project, "inspect/ui"), { recursive: true })
    writeFileSync(join(project, "inspect/ui/view.json"), JSON.stringify({ name: "view", steps: [{ ui: "sales.report", actions: [{ screenshot: "first" }] }] }))
    // 가짜 드라이버 모듈: 실제 페이지를 받아 (Apps 패널 스크립트 · 자동 모드) 상태 ready 로 답한다
    writeFileSync(
      join(project, "driver.mjs"),
      [
        "import { writeFileSync } from 'node:fs'",
        "export default ({ env }) => ({",
        "  name: 'cli-fake',",
        "  async open({ url }) {",
        "    const page = await (await fetch(url)).text()",
        "    if (!page.includes('data-mext-apps')) throw new Error('no Apps panel on the page')",
        "    writeFileSync(env.OPENED_FILE, url)",
        "    return { click: async () => {}, fill: async () => {}, press: async () => {}, texts: async () => ['ready'], screenshot: async (file) => writeFileSync(file, 'png'), close: async () => {} }",
        "  },",
        "  close: async () => writeFileSync(env.CLOSED_FILE, 'closed'),",
        "})",
        "",
      ].join("\n"),
    )
  })
  after(() => mext.close())

  async function inspect(argv: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = ""
    let stderr = ""
    const io: Partial<CliIo> = { cwd: project, isTTY: false, env, stdin: Readable.from([]), stdout: { write: (s: string) => (stdout += s) }, stderr: { write: (s: string) => (stderr += s) } }
    const code = await runCli(["inspect", ...argv], io)
    return { code, stdout, stderr }
  }

  test("ui 단계 + --ui 없음 = exit 2. --ui = inspect ui 서버 (빈 포트 · Apps 패널) 를 띄워 드라이버가 열고, 끝나면 드라이버 close · 서버 닫기", async () => {
    const usage = await inspect(["run", "--url", mext.url, "inspect/ui/view.json"])
    assert.equal(usage.code, 2)
    assert.match(usage.stderr, /these scenarios have "ui" steps: pass --ui <module>/)
    assert.equal((await inspect(["run", "--url", mext.url, "--ui", "nope.mjs", "inspect/ui/view.json"])).code, 2)

    const opened = join(project, "opened.txt")
    const closed = join(project, "closed.txt")
    const r = await inspect(["run", "--url", mext.url, "--ui", "driver.mjs", "--screenshots", "out", "inspect/ui/view.json"], { OPENED_FILE: opened, CLOSED_FILE: closed })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /✓ 1\. sales\.report view as default/)
    assert.match(r.stdout, /screenshots: out\/view\/first\.png/)
    assert.ok(existsSync(join(project, "out/view/first.png")))
    const url = new URL(readFileSync(opened, "utf8"))
    assert.equal(url.hostname, "127.0.0.1")
    assert.equal(url.searchParams.get("view"), "sales.report")
    assert.equal(readFileSync(closed, "utf8"), "closed")
    // 끝나면 서버를 닫는다
    await assert.rejects(fetch(url))
  })

  test("웹 UI 의 시나리오 실행 = ui 단계 실패 (UI_UNAVAILABLE)", async () => {
    const inspector = createInspector({ url: mext.url, profiles, env: {} })
    mkdirSync(join(project, "inspect/scenarios"), { recursive: true })
    writeFileSync(join(project, "inspect/scenarios/view.json"), JSON.stringify({ name: "view", as: "anonymous", steps: [{ ui: "sales.report" }] }))
    const apps = await prepareApps({ inspector, cwd: project })
    const ui = await startUiServer({ inspector, target: { url: mext.url, source: "flag" }, cwd: project, port: 0, apps: apps! })
    try {
      const response = await fetch(new URL("/api/scenarios/run", ui.url), { method: "POST", headers: { "Content-Type": "application/json", "X-Mext-Inspect": ui.token }, body: JSON.stringify({ file: "view.json" }) })
      const lines = (await response.text()).trim().split("\n").map((l) => JSON.parse(l) as { type: string; result?: ScenarioResult })
      const result = lines.find((l) => l.type === "result")!.result!
      assert.equal(result.pass, false)
      assert.match(String(result.steps[0]!.failures[0]!.actual), /^UI_UNAVAILABLE/)
    } finally {
      await ui.close()
      inspector.close()
    }
  })
})
