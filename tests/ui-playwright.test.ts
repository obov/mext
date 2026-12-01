import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { cp, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { chromium } from "playwright-core"
import { runCli, type CliIo } from "@obov/mext"
import { DEMO_TOKENS } from "../examples/11-todo-app/demo-tokens.ts"

// Playwright UI 드라이버 (specs/apps.md §10.9): examples/11-todo-app (mext dev, 임시 복사본) 의 todos.list 화면을 실제 브라우저로 연다.
// 브라우저 = MEXT_UI_BROWSER 또는 설치된 Google Chrome. 없음 · Bun = skip (사유 출력)

const root = join(import.meta.dirname, "..")
const bin = join(root, "packages/mext/src/cli/bin.ts")
const DRIVER = join(root, "packages/mext-ui-playwright/src/index.ts")
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47])

/** 브라우저를 띄울 수 없는 이유 (없음 = 띄울 수 있다) */
async function browserProblem(): Promise<string | undefined> {
  if (process.versions.bun !== undefined) return "Playwright driver runs on Node.js only in this suite"
  const executablePath = process.env.MEXT_UI_BROWSER
  try {
    const browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" })
    await browser.close()
    return undefined
  } catch (error) {
    return `no browser (${(error instanceof Error ? error.message : String(error)).split("\n")[0]}): install Google Chrome or set MEXT_UI_BROWSER`
  }
}

describe("Playwright 드라이버 · examples/11-todo-app 화면", () => {
  let skip: string | undefined
  let tmp: string
  let dir: string
  let child: ChildProcessWithoutNullStreams | undefined
  let url: string

  before(async () => {
    skip = await browserProblem()
    if (skip) {
      console.log(`# skip: ${skip}`)
      return
    }
    tmp = mkdtempSync(join(tmpdir(), "mext-ui-playwright-"))
    dir = join(tmp, "11-todo-app")
    await cp(join(root, "examples/11-todo-app"), dir, { recursive: true, filter: (src) => !/[/\\](node_modules|\.mext|logs)$/.test(src) })
    await symlink(join(root, "node_modules"), join(dir, "node_modules"), "dir")
    const started = spawn(process.execPath, [...process.execArgv.filter((a) => !a.startsWith("--test")), bin, "dev", "--port", "0"], {
      cwd: dir,
      env: { ...process.env, TODO_LOG_DIR: join(tmp, "logs") },
    })
    child = started
    let stderr = ""
    started.stderr.setEncoding("utf8")
    url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for mext dev\n${stderr}`)), 20_000)
      started.stderr.on("data", (chunk: string) => {
        stderr += chunk
        const m = /listening on (\S+)/.exec(stderr)
        if (m) {
          clearTimeout(timer)
          resolve(m[1]!)
        }
      })
    })
  })
  after(() => {
    child?.kill()
    if (tmp) rmSync(tmp, { recursive: true, force: true })
  })

  async function run(file: string, steps: unknown[], extra: string[] = []): Promise<{ code: number; stdout: string; stderr: string }> {
    mkdirSync(join(dir, "inspect/ui"), { recursive: true })
    writeFileSync(join(dir, "inspect/ui", file), JSON.stringify({ name: file, as: "host", steps }))
    let stdout = ""
    let stderr = ""
    const io: Partial<CliIo> = {
      cwd: dir,
      isTTY: false,
      env: { TODO_HOST_TOKEN: DEMO_TOKENS.host, ...(process.env.MEXT_UI_BROWSER ? { MEXT_UI_BROWSER: process.env.MEXT_UI_BROWSER } : {}) },
      stdin: Readable.from([]),
      stdout: { write: (s: string) => (stdout += s) },
      stderr: { write: (s: string) => (stderr += s) },
    }
    const code = await runCli(["inspect", "run", "--url", url, "--ui", DRIVER, ...extra, `inspect/ui/${file}`], io)
    return { code, stdout, stderr }
  }

  test("추가 (입력 · 클릭) → 화면발 todos.add → 목록 글자 → 체크 → 스크린샷 PNG. 확인 필요한 정리 = confirmed 단계면 ok", async (t) => {
    if (skip) return t.skip(skip)
    const r = await run(
      "add.json",
      [
        {
          ui: "todos.list",
          confirmed: true,
          expect: { ok: true },
          actions: [
            { fill: "input[name=text]", text: "Buy milk" },
            { click: "#add button[type=submit]" },
            { expect: { calls: [{ tool: "todos.add", ok: true }] } },
            { expect: { selector: "#items li", text: "Buy milk", count: 3 } },
            { click: "#items li:last-child input[type=checkbox]" },
            { expect: { calls: [{ tool: "todos.toggle", ok: true }] } },
            { screenshot: "checked" },
            { click: "#clear" },
            { expect: { calls: [{ tool: "todos.clear-done", ok: true }] } },
            { expect: { selector: "#items li", count: 1 } },
          ],
        },
      ],
      ["--json"],
    )
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const step = (JSON.parse(r.stdout) as { scenarios: { steps: { outcome: { screenshots: string[]; calls: { tool: string; ok: boolean }[] } }[] }[] }).scenarios[0]!.steps[0]!
    assert.deepEqual(step.outcome.calls, [
      { tool: "todos.add", ok: true },
      { tool: "todos.toggle", ok: true },
      { tool: "todos.clear-done", ok: true },
    ])
    assert.deepEqual(step.outcome.screenshots, [join(".mext/inspect/screenshots/add/checked.png")])
    assert.deepEqual(readFileSync(join(dir, ".mext/inspect/screenshots/add/checked.png")).subarray(0, 4), PNG)
  })

  test("확인 표시 없는 단계 = 자동 모드가 확인 요청을 거절 (INPUT_DECLINED). 없는 선택자 = 실패 + 실패 스크린샷 (exit 1)", async (t) => {
    if (skip) return t.skip(skip)
    const declined = await run("declined.json", [
      { ui: "todos.list", actions: [{ click: "#items li:first-child input[type=checkbox]" }, { click: "#clear" }, { expect: { calls: [{ tool: "todos.toggle" }, { tool: "todos.clear-done", error: "INPUT_DECLINED" }] } }] },
    ])
    assert.equal(declined.code, 0, declined.stdout + declined.stderr)

    const missing = await run("missing.json", [{ ui: "todos.list", timeoutMs: 500, actions: [{ click: "#nope" }, { screenshot: "never" }] }], ["--screenshots", "shots"])
    assert.equal(missing.code, 1)
    assert.match(missing.stdout, /✗ 1\. todos\.list view as host/)
    assert.match(missing.stdout, /actions\[1\]: expected \{"click":"#nope"\}, got ".*Timeout 500ms exceeded/)
    assert.match(missing.stdout, /screenshots: shots\/missing\/step-1-failure\.png/)
    assert.deepEqual(readFileSync(join(dir, "shots/missing/step-1-failure.png")).subarray(0, 4), PNG)
    assert.equal(existsSync(join(dir, "shots/missing/never.png")), false)
  })
})
