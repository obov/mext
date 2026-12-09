import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { cp, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { runCli, type CliIo } from "@obov/mext"
import { DEMO_TOKENS as TODO_TOKENS } from "../examples/11-todo-app/demo-tokens.ts"

// mext test --target openai · claude · all (specs/extensions.md §6 · §6.1). openai 단계 3: 산출물 · 서버 점검 · 모의 호스트 (실서버 경로 · 감사 trace) · codex (임시 CODEX_HOME) ·
// 수동 체크리스트 · exit code. 대상 = 프로젝트 임시 복사본의 mext dev (감사 출처 연결)

const root = join(import.meta.dirname, "..")
const bin = join(root, "packages/mext/src/cli/bin.ts")

let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-test-target-"))
})
after(() => rmSync(tmp, { recursive: true, force: true }))

interface Run {
  code: number
  stdout: string
  stderr: string
}

async function mextTest(cwd: string, argv: string[], env: Record<string, string> = {}): Promise<Run> {
  let stdout = ""
  let stderr = ""
  const io: Partial<CliIo> = {
    cwd,
    isTTY: false,
    env,
    stdin: Readable.from([]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  }
  const code = await runCli(["test", ...argv], io)
  return { code, stdout, stderr }
}

async function startDev(dir: string, env: Record<string, string> = {}): Promise<{ child: ChildProcessWithoutNullStreams; url: string }> {
  const child = spawn(process.execPath, [...process.execArgv.filter((a) => !a.startsWith("--test")), bin, "dev", "--port", "0"], { cwd: dir, env: { ...process.env, ...env } })
  let stderr = ""
  child.stderr.setEncoding("utf8")
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for mext dev\n${stderr}`)), 20_000)
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
      const m = /listening on (\S+)/.exec(stderr)
      if (m) {
        clearTimeout(timer)
        resolve(m[1]!)
      }
    })
  })
  return { child, url }
}

type Item = { status: string; message: string; tool?: string; code?: string; traceId?: string; audit?: string }
type Report = { target: string; url: string; profile: string; ok: boolean; steps: { name: string; target?: string; status: string; items: Item[] }[]; baseline?: { file: string; ok: boolean; differences: unknown[] } }
const stepOf = (report: Report, name: string) => report.steps.find((s) => s.name === name)!
// 실제 claude CLI 시험 = PATH 에 claude 가 있을 때만 (tests/target-claude.test.ts 와 같다)
const hasClaude = spawnSync("claude", ["--version"], { encoding: "utf8" }).status === 0

describe("examples/11-todo-app (mext dev)", () => {
  let child: ChildProcessWithoutNullStreams
  let dir: string
  before(async () => {
    dir = join(tmp, "11-todo-app")
    await cp(join(root, "examples/11-todo-app"), dir, { recursive: true, filter: (src) => !/[/\\](node_modules|\.mext|logs)$/.test(src) })
    await symlink(join(root, "node_modules"), join(dir, "node_modules"), "dir")
    ;({ child } = await startDev(dir, { TODO_LOG_DIR: join(tmp, "todo-logs") }))
  })
  after(() => child.kill())

  test("fail 없음 = exit 0: 산출물 · 서버 점검 · entrypoint 모의 호출 (감사 success) · deep link hostContext · 수동 체크리스트. --json 모양", async () => {
    const r = await mextTest(dir, ["--target", "openai", "--json", "--no-codex"], { TODO_HOST_TOKEN: TODO_TOKENS.host })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const report = JSON.parse(r.stdout) as Report
    assert.deepEqual(Object.keys(report), ["target", "url", "profile", "ok", "steps"])
    assert.deepEqual([report.target, report.profile, report.ok], ["openai", "host", true])
    assert.deepEqual(report.steps.map((s) => [s.name, s.status]), [["artifacts", "pass"], ["server", "pass"], ["mock-host", "pass"], ["codex", "skip"], ["events", "skip"], ["manual", "manual"]])
    assert.match(stepOf(report, "artifacts").items[0]!.message, /^todo@0\.1\.0: 5 files \(assets\/todo\.svg · mcp\.json · plugin\.json · skills\/todo-setup\/SKILL\.md · skills\/todo-triage\/SKILL\.md\)$/)
    const mock = stepOf(report, "mock-host").items
    assert.deepEqual(mock.map((i) => [i.status, i.tool, i.audit]), [
      ["pass", "todos.import", "success"],
      ["pass", "todos.list", "success"],
      ["info", "todos.list", undefined],
      ["pass", "todos.list", "success"],
      ["pass", "settings.read", undefined],
      ["pass", "settings.update", undefined],
    ])
    assert.match(mock[0]!.message, /open a sample\.txt file \(file entrypoint, FileInput; ChatGPT Desktop only\)/)
    // settings 왕복 (mext.config.ts settings): 첫 property hideCompleted 를 바꾸고 되돌린다
    assert.deepEqual(mock.slice(4).map((i) => i.message), [
      "com.openai/settings: read {}: 2 settings, 1 group",
      "com.openai/settings: update { set: { hideCompleted: true } }: saved and read back, restored",
    ])
    assert.match(mock[2]!.message, /hostContext \{"openai\/deepLink":\{"url":"\/"\}\}/)
    assert.deepEqual(stepOf(report, "codex").items, [{ status: "info", message: "--no-codex" }])
    const manual = stepOf(report, "manual").items.map((i) => i.message)
    for (const pattern of [/sidebar \(global entrypoint\)/, /Onboarding: Setup runs skills\/todo-setup/, /todos\.import: ChatGPT Desktop only/, /declared display mode/]) {
      assert.ok(manual.some((m) => pattern.test(m)), String(pattern))
    }
    // entrypoint 표시 = 실서버 값 (title · 인라인 svg 타일형 아이콘, theme 없음)
    assert.ok(manual.includes('todos.list: the sidebar · thread tab menu show "Todos" with image/svg+xml any'), manual.join("\n"))
    assert.ok(manual.includes('todos.import: the open-with menu shows "Import todos" with image/svg+xml any'))
    assert.ok(manual.includes("ChatGPT: plugin details page shows 2 settings (List); changing one persists after reopening"), manual.join("\n"))
    assert.ok(manual.includes("todos.list: the settings button opens the view in a modal"), manual.join("\n"))
    // 단계 2: title · icons 판정 통과 (fail · warn 없음, 타일형 = theme · 대비 info 없음)
    assert.deepEqual(stepOf(report, "server").items.filter((i) => i.status === "fail" || i.status === "warn"), [])
    assert.deepEqual(stepOf(report, "server").items.filter((i) => i.message.startsWith("com.openai/entrypoints")), [])
    // 로고 (interface.logo · composerIcon) 있음 = 로고 없음 경고 없음
    assert.ok(!stepOf(report, "artifacts").items.some((i) => i.message.includes("com.openai/interface")))
    // 텍스트 출력
    const text = await mextTest(dir, ["--target", "openai", "--no-codex"], { TODO_HOST_TOKEN: TODO_TOKENS.host })
    assert.match(text.stdout, /^mext test --target openai: http:\/\/127\.0\.0\.1:\d+\/mcp as host\n\n1\. artifacts {2}pass\n/)
    assert.match(text.stdout, /\nResult: 0 fail, 0 warn\n$/)
  })

  test("codex: PATH 에 없음 = skip. 있음 = 임시 CODEX_HOME 에 marketplace add · plugin add · list (사용자 설정 무관, 끝나면 지운다)", async () => {
    const env = { TODO_HOST_TOKEN: TODO_TOKENS.host }
    const none = JSON.parse((await mextTest(dir, ["--target", "openai", "--json"], { ...env, PATH: join(tmp, "empty") })).stdout) as Report
    assert.deepEqual(stepOf(none, "codex"), { name: "codex", status: "skip", items: [{ status: "info", message: "codex not found on PATH" }] })

    const fakeBin = join(tmp, "fake-codex")
    mkdirSync(fakeBin, { recursive: true })
    const log = join(tmp, "codex-calls.log")
    writeFileSync(
      join(fakeBin, "codex"),
      [
        "#!/bin/sh",
        `echo "$CODEX_HOME|$*" >> "${log}"`,
        'if [ "$2" = "list" ]; then printf "PLUGIN  STATUS  VERSION  SOURCE\\ntodo@mext-test  installed, enabled  0.1.0  /x/plugins/todo\\n"; fi',
        'if [ "$2" = "marketplace" ] && [ ! -f "$4/.agents/plugins/marketplace.json" ]; then echo "no marketplace" >&2; exit 3; fi',
        "exit 0",
        "",
      ].join("\n"),
    )
    chmodSync(join(fakeBin, "codex"), 0o755)
    const ok = JSON.parse((await mextTest(dir, ["--target", "openai", "--json"], { ...env, PATH: fakeBin, CODEX_HOME: "/user/codex" })).stdout) as Report
    assert.deepEqual(stepOf(ok, "codex"), {
      name: "codex",
      status: "pass",
      items: [
        { status: "pass", message: "codex marketplace add" },
        { status: "pass", message: "codex plugin add" },
        { status: "pass", message: "codex plugin list: todo@mext-test installed, enabled 0.1.0" },
      ],
    })
    const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => l.split("|"))
    assert.deepEqual(calls.map(([, args]) => args!.replace(/ \S+\/market$/, " <market>")), ["plugin marketplace add <market>", "plugin add todo@mext-test", "plugin list"])
    const home = calls[0]![0]!
    assert.notEqual(home, "/user/codex")
    assert.ok(calls.every(([h]) => h === home))
    assert.equal(existsSync(home), false, "temporary CODEX_HOME removed")

    // 실패 = fail (exit 1)
    writeFileSync(join(fakeBin, "codex"), "#!/bin/sh\necho 'WARNING: x' >&2\necho 'invalid plugin.json' >&2\nexit 4\n")
    const bad = await mextTest(dir, ["--target", "openai", "--json"], { ...env, PATH: fakeBin })
    assert.equal(bad.code, 1)
    assert.deepEqual(stepOf(JSON.parse(bad.stdout) as Report, "codex").items, [{ status: "fail", message: "codex marketplace add exited 4: invalid plugin.json" }])
  })

  test("프로필 값 없음 = 서버 점검 fail · 모의 호스트 skip (exit 1). 산출물은 그대로 검사", async () => {
    const r = await mextTest(dir, ["--target", "openai", "--json", "--no-codex"])
    assert.equal(r.code, 1)
    const report = JSON.parse(r.stdout) as Report
    assert.deepEqual(report.steps.map((s) => [s.name, s.status]), [["artifacts", "pass"], ["server", "fail"], ["mock-host", "skip"], ["codex", "skip"], ["events", "skip"], ["manual", "manual"]])
    assert.match(stepOf(report, "server").items[0]!.message, /TODO_HOST_TOKEN/)
  })

  test("--baseline: 같은 결과 = 차이 없음 exit 0 (url · traceId 가 달라도). 항목 변경 = - · +, 나아진 결과 · 프로필 = 차이 exit 1", async () => {
    const env = { TODO_HOST_TOKEN: TODO_TOKENS.host }
    const saved = await mextTest(dir, ["--target", "openai", "--json", "--no-codex"], env)
    assert.equal(saved.code, 0, saved.stdout + saved.stderr)
    const base = JSON.parse(saved.stdout) as Report
    assert.ok(stepOf(base, "mock-host").items.some((i) => i.traceId !== undefined))
    // 다른 포트 · trace ID 로 저장된 기준 = 같은 결과
    const moved = JSON.parse(saved.stdout.split(base.url).join("http://127.0.0.1:1/mcp").replace(/"traceId": "[^"]+"/g, '"traceId": "other"')) as Report
    writeFileSync(join(dir, "baseline.json"), JSON.stringify(moved))
    const same = await mextTest(dir, ["--target", "openai", "--json", "--no-codex", "--baseline", "baseline.json"], env)
    assert.equal(same.code, 0, same.stdout + same.stderr)
    const sameReport = JSON.parse(same.stdout) as Report
    assert.deepEqual(Object.keys(sameReport), ["target", "url", "profile", "ok", "steps", "baseline"])
    assert.deepEqual(sameReport.baseline, { file: "baseline.json", ok: true, differences: [] })
    const text = await mextTest(dir, ["--target", "openai", "--no-codex", "--baseline=baseline.json"], env)
    assert.equal(text.code, 0)
    assert.match(text.stdout, /\n\nBaseline: baseline\.json\n {2}no differences\n\nResult: 0 fail, 0 warn, 0 baseline differences\n$/)

    // 항목 변경 (message) · 기준에 없던 항목 = - · +. 나아진 결과 (기준 warn → 지금 pass) 도 차이. 프로필 다름 = field
    const changed = structuredClone(base)
    const server = stepOf(changed, "server")
    const first = server.items[0]!
    server.items[0] = { ...first, message: `${first.message} (old)` }
    server.status = "warn"
    server.items.push({ status: "warn", message: "old warning" })
    changed.profile = "viewer"
    writeFileSync(join(dir, "baseline.json"), JSON.stringify(changed))
    const diff = await mextTest(dir, ["--target", "openai", "--json", "--no-codex", "--baseline", "baseline.json"], env)
    assert.equal(diff.code, 1, diff.stdout + diff.stderr)
    const diffReport = JSON.parse(diff.stdout) as Report
    assert.equal(diffReport.ok, false)
    assert.deepEqual(diffReport.steps.map((s) => s.status), ["pass", "pass", "pass", "skip", "skip", "manual"])
    const { traceId: _t, ...firstItem } = first
    assert.deepEqual(diffReport.baseline, {
      file: "baseline.json",
      ok: false,
      differences: [
        { kind: "field", field: "profile", baseline: "viewer", current: "host" },
        { kind: "status", step: "server", baseline: "warn", current: "pass" },
        { kind: "added", step: "server", item: firstItem },
        { kind: "removed", step: "server", item: { ...firstItem, message: `${first.message} (old)` } },
        { kind: "removed", step: "server", item: { status: "warn", message: "old warning" } },
      ],
    })
    const diffText = await mextTest(dir, ["--target", "openai", "--no-codex", "--baseline", "baseline.json"], env)
    assert.equal(diffText.code, 1)
    assert.match(diffText.stdout, /\nBaseline: baseline\.json\n {5}profile {2}viewer → host\n {5}server {3}warn → pass\n {2}\+ {2}server {3}info {2}\d+ tools listed/)
    assert.match(diffText.stdout, /\n {2}- {2}server {3}warn {2}old warning\n/)
    assert.match(diffText.stdout, /\nResult: 0 fail, 0 warn, 5 baseline differences \(exit 1\)\n$/)
  })

  test("--baseline 파일 없음 · JSON 아님 · 모양 아님 · 값 없음 = 사용법 오류 exit 2 (시험 전)", async () => {
    writeFileSync(join(dir, "broken.json"), "{")
    writeFileSync(join(dir, "shape.json"), JSON.stringify({ target: "openai", steps: [{ name: "server" }] }))
    const cases: [string[], RegExp][] = [
      [["--baseline", "missing.json"], /--baseline missing\.json: cannot read the file/],
      [["--baseline", "broken.json"], /--baseline broken\.json: not JSON/],
      [["--baseline", "shape.json"], /--baseline shape\.json: not a "mext test --json" report \(target · steps\)/],
      [["--baseline"], /--baseline requires a value/],
    ]
    for (const [argv, message] of cases) {
      const r = await mextTest(dir, ["--target", "openai", "--no-codex", ...argv])
      assert.equal(r.code, 2, argv.join(" "))
      assert.match(r.stderr, message)
      assert.equal(r.stdout, "")
    }
  })

  test("--target claude: 산출물 (loopback warn) · 서버 점검 (모든 도구 디렉터리 요건 pass) · claude 없음 = skip · 수동 체크리스트. fail 없음 = exit 0", async () => {
    const r = await mextTest(dir, ["--target", "claude", "--json"], { TODO_HOST_TOKEN: TODO_TOKENS.host })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const report = JSON.parse(r.stdout) as Report
    assert.deepEqual([report.target, report.profile, report.ok], ["claude", "host", true])
    assert.deepEqual(report.steps.map((s) => [s.name, s.status, s.target]), [["artifacts", "warn", undefined], ["server", "pass", undefined], ["claude", "skip", undefined], ["install", "skip", undefined], ["manual", "manual", undefined]])
    const artifacts = stepOf(report, "artifacts").items
    assert.match(artifacts[0]!.message, /^todo@0\.1\.0: \d+ files \([^)]*\.claude-plugin\/plugin\.json · \.mcp\.json · [^)]*skills\/todo-setup\/SKILL\.md/)
    assert.ok(artifacts.some((i) => i.status === "warn" && /loopback/.test(i.message)), JSON.stringify(artifacts))
    // 디렉터리 요건: 모든 도구 title · hint 있음 = pass (위반 warn = 직접 구현 서버 시험)
    const server = stepOf(report, "server").items
    assert.deepEqual(server.filter((i) => i.status === "warn"), [])
    for (const tool of ["todos.list", "todos.import", "todos.add", "todos.clear-done", "todos.remove", "todos.toggle", "settings.read", "settings.update"]) {
      assert.ok(server.some((i) => i.status === "pass" && i.tool === tool && i.message === "claude: title · annotations"), tool)
    }
    assert.deepEqual(stepOf(report, "claude").items, [{ status: "info", message: "claude not found on PATH" }])
    const manual = stepOf(report, "manual").items.map((i) => i.message)
    assert.ok(manual.includes("Claude Code: claude --plugin-dir <bundle> loads /todo:todo-setup · /todo:todo-triage and /mcp shows plugin:todo:todo connected"), manual.join("\n"))
    assert.ok(manual.some((m) => m.startsWith(".mcp.json: http://127.0.0.1:3310/mcp is loopback")), manual.join("\n"))
    assert.ok(manual.some((m) => m.startsWith("Marketplace: ")), manual.join("\n"))
    assert.ok(manual.includes("todos.list: Claude shows the view (MCP App) when the tool is called"), manual.join("\n"))
    // 텍스트 출력: 단계 번호 · 제목 = claude
    const text = await mextTest(dir, ["--target", "claude", "--no-claude"], { TODO_HOST_TOKEN: TODO_TOKENS.host })
    assert.equal(text.code, 0)
    assert.match(text.stdout, /^mext test --target claude: http:\/\/127\.0\.0\.1:\d+\/mcp as host\n\n1\. artifacts {2}warn\n/)
    assert.match(text.stdout, /\n3\. claude plugin validate {2}skip\n {2}info {2}--no-claude\n/)
    assert.match(text.stdout, /\nResult: 0 fail, 1 warn\n$/)
  })

  test("--target claude: claude 있음 = 임시 폴더의 plugin.json · marketplace.json 을 validate --json (끝나면 지운다). errors = fail · provides 불일치 = fail · JSON 아님 = fail", async () => {
    const env = { TODO_HOST_TOKEN: TODO_TOKENS.host }
    const fakeBin = join(tmp, "fake-claude")
    mkdirSync(fakeBin, { recursive: true })
    const log = join(tmp, "claude-calls.log")
    const plugin = (provides: string, extra = "") =>
      `{"success":true,"manifest":{"errors":[${extra}],"warnings":[]},"provides":${provides},"directory":{"findings":[{"code":"README_MISSING","message":"no README.md","blocking":true},{"code":"ICON_MISSING","message":"no icon","blocking":false}]}}`
    const good = `{"mcpServers":[{"name":"todo","type":"http"}],"skills":["todo:todo-setup","todo:todo-triage"]}`
    writeFileSync(
      join(fakeBin, "claude"),
      [
        "#!/bin/sh",
        `echo "$*" >> "${log}"`,
        'if [ ! -f "$4" ]; then echo "missing $4" >&2; exit 5; fi',
        'case "$4" in */marketplace.json) echo \'{"success":true,"manifest":{"errors":[],"warnings":[]},"provides":null,"directory":{"findings":[]}}\'; exit 0;; esac',
        `if [ "$FAKE_MODE" = "errors" ]; then echo '${plugin(good, '{"path":"version","message":"Invalid semver"}')}'; exit 1; fi`,
        `if [ "$FAKE_MODE" = "provides" ]; then echo '${plugin('{"mcpServers":[],"skills":["todo:todo-setup"]}')}'; exit 0; fi`,
        'if [ "$FAKE_MODE" = "text" ]; then echo "Error: unknown option --json" >&2; exit 2; fi',
        `echo '${plugin(good)}'`,
        "",
      ].join("\n"),
    )
    chmodSync(join(fakeBin, "claude"), 0o755)
    const path = `${fakeBin}:/usr/bin:/bin`
    const ok = await mextTest(dir, ["--target", "claude", "--json", "--no-install"], { ...env, PATH: path })
    assert.equal(ok.code, 0, ok.stdout + ok.stderr)
    assert.deepEqual(stepOf(JSON.parse(ok.stdout) as Report, "claude"), {
      name: "claude",
      status: "warn",
      items: [
        { status: "pass", message: "claude plugin validate .claude-plugin/plugin.json: provides mcp todo http · todo:todo-setup · todo:todo-triage" },
        { status: "warn", message: "directory: README_MISSING: no README.md" },
        { status: "info", message: "directory: ICON_MISSING: no icon" },
        { status: "pass", message: "claude plugin validate .claude-plugin/marketplace.json: passed" },
      ],
    })
    const calls = readFileSync(log, "utf8").trim().split("\n")
    assert.deepEqual(calls.map((c) => c.replace(/ \S+(\/\.claude-plugin\/\S+)$/, " <tmp>$1")), [
      "plugin validate --json <tmp>/.claude-plugin/plugin.json",
      "plugin validate --json <tmp>/.claude-plugin/marketplace.json",
    ])
    const root = calls[0]!.split(" ").at(-1)!.replace(/\/\.claude-plugin\/plugin\.json$/, "")
    assert.equal(existsSync(root), false, "temporary bundle removed")

    const run = async (mode: string) => {
      const r = await mextTest(dir, ["--target", "claude", "--json", "--no-install"], { ...env, PATH: path, FAKE_MODE: mode })
      assert.equal(r.code, 1, mode)
      return stepOf(JSON.parse(r.stdout) as Report, "claude").items.filter((i) => i.status === "fail").map((i) => i.message)
    }
    assert.deepEqual(await run("errors"), ["claude plugin validate .claude-plugin/plugin.json: version: Invalid semver"])
    assert.deepEqual(await run("provides"), ["claude plugin validate .claude-plugin/plugin.json: MCP servers none (bundle: todo http)"])
    assert.deepEqual(await run("text"), ["claude plugin validate .claude-plugin/plugin.json: exit 2, no JSON report: Error: unknown option --json"])
  })

  test("--target claude 단계 4 (CI 설치): claude-code-action 순서 · gh skill install --from-local · 임시 HOME · 판정. gh < 2.90 = info", async () => {
    const env = { TODO_HOST_TOKEN: TODO_TOKENS.host }
    const fakeBin = join(tmp, "fake-install")
    mkdirSync(fakeBin, { recursive: true })
    const log = join(tmp, "install-calls.log")
    const installed = join(tmp, "fake-installed")
    writeFileSync(
      join(fakeBin, "claude"),
      [
        "#!/bin/sh",
        `echo "claude $* HOME=$HOME CFG=$CLAUDE_CONFIG_DIR" >> "${log}"`,
        'case "$1 $2" in',
        '  "plugin validate") echo \'{"success":true,"manifest":{"errors":[],"warnings":[]},"provides":null,"directory":{"findings":[]}}\'; exit 0;;',
        '  "plugin marketplace") [ -f "$4/.claude-plugin/marketplace.json" ] || exit 3; exit 0;;',
        `  "plugin install") [ "$FAKE_MODE" = "install" ] && { echo "Plugin not found" >&2; exit 1; }; rm -rf "${installed}"; mkdir -p "${installed}/skills/todo-setup" "${installed}/skills/todo-triage"; touch "${installed}/skills/todo-setup/SKILL.md"; [ "$FAKE_MODE" = "skills" ] || touch "${installed}/skills/todo-triage/SKILL.md"; exit 0;;`,
        `  "plugin list") v=0.1.0; [ "$FAKE_MODE" = "version" ] && v=9.9.9; echo "[{\\"id\\":\\"todo@mext-todo\\",\\"version\\":\\"$v\\",\\"installPath\\":\\"${installed}\\"}]"; exit 0;;`,
        "esac",
        "exit 9",
        "",
      ].join("\n"),
    )
    writeFileSync(
      join(fakeBin, "gh"),
      [
        "#!/bin/sh",
        `echo "gh $* HOME=$HOME CFG=$GH_CONFIG_DIR" >> "${log}"`,
        'if [ "$1" = "--version" ]; then echo "gh version ${FAKE_GH:-2.90.0} (2026-11-01)"; exit 0; fi',
        'if [ "$1 $2" = "skill install" ]; then mkdir -p "$7/$4" && cp "$3/SKILL.md" "$7/$4/SKILL.md"; exit 0; fi',
        "exit 9",
        "",
      ].join("\n"),
    )
    chmodSync(join(fakeBin, "claude"), 0o755)
    chmodSync(join(fakeBin, "gh"), 0o755)
    const path = `${fakeBin}:/usr/bin:/bin`
    const ok = await mextTest(dir, ["--target", "claude", "--json"], { ...env, PATH: path, HOME: "/nonexistent-user-home" })
    assert.equal(ok.code, 0, ok.stdout + ok.stderr)
    const id = "todo@mext-todo"
    assert.deepEqual(stepOf(JSON.parse(ok.stdout) as Report, "install"), {
      name: "install",
      status: "pass",
      items: [
        { status: "pass", message: "claude plugin marketplace add" },
        { status: "pass", message: `claude plugin install ${id}` },
        { status: "pass", message: `claude plugin list: ${id} 0.1.0 (2 skills)` },
        { status: "pass", message: "gh skill install todo-setup --from-local (gh 2.90.0)" },
        { status: "pass", message: "gh skill install todo-triage --from-local (gh 2.90.0)" },
      ],
    })
    const calls = readFileSync(log, "utf8").trim().split("\n").filter((c) => !c.includes(" validate "))
    const tmpRoot = /HOME=(\S+)\/claude-home /.exec(calls[0]!)![1]!
    const norm = (c: string) => c.replaceAll(tmpRoot, "<tmp>")
    assert.deepEqual(calls.map(norm), [
      "claude plugin marketplace add <tmp>/bundle HOME=<tmp>/claude-home CFG=<tmp>/claude-home/.claude",
      `claude plugin install ${id} HOME=<tmp>/claude-home CFG=<tmp>/claude-home/.claude`,
      "claude plugin list --json HOME=<tmp>/claude-home CFG=<tmp>/claude-home/.claude",
      "gh --version HOME=<tmp>/gh-home CFG=<tmp>/gh-home/.config/gh",
      "gh skill install <tmp>/bundle/skills/todo-setup todo-setup --from-local --dir <tmp>/gh-skills --force HOME=<tmp>/gh-home CFG=<tmp>/gh-home/.config/gh",
      "gh skill install <tmp>/bundle/skills/todo-triage todo-triage --from-local --dir <tmp>/gh-skills --force HOME=<tmp>/gh-home CFG=<tmp>/gh-home/.config/gh",
    ])
    assert.equal(existsSync(tmpRoot), false, "temporary folder removed")

    const fails = async (extra: Record<string, string>) => {
      rmSync(log, { force: true })
      const argv = ["--target", "claude", "--json", ...(extra.NO_CLAUDE === "1" ? ["--no-claude"] : [])]
      const r = await mextTest(dir, argv, { ...env, PATH: path, ...extra })
      return stepOf(JSON.parse(r.stdout) as Report, "install")
    }
    assert.deepEqual((await fails({ FAKE_MODE: "install" })).items.filter((i) => i.status === "fail").map((i) => i.message), ["claude plugin install exited 1: Plugin not found"])
    assert.deepEqual((await fails({ FAKE_MODE: "version" })).items.filter((i) => i.status === "fail").map((i) => i.message), ["claude plugin list shows version 9.9.9, bundle has 0.1.0"])
    assert.deepEqual((await fails({ FAKE_MODE: "skills" })).items.filter((i) => i.status === "fail").map((i) => i.message), ["claude plugin install has no skills: todo-triage"])
    // gh < 2.90 · --no-claude = 모두 info → skip
    const old = await fails({ FAKE_GH: "2.87.0", NO_CLAUDE: "1" })
    assert.deepEqual(old, {
      name: "install",
      status: "skip",
      items: [
        { status: "info", message: "claude plugin install: --no-claude" },
        { status: "info", message: "gh skill install: gh 2.87.0 is older than 2.90.0 (gh-aw skills)" },
      ],
    })
    const skipped = await mextTest(dir, ["--target", "claude", "--json", "--no-install"], { ...env, PATH: path })
    assert.deepEqual(stepOf(JSON.parse(skipped.stdout) as Report, "install").items, [{ status: "info", message: "--no-install" }])
  })

  test("--target all: openai 단계 → claude 단계 (단계마다 target, 제목 [target]). --baseline 키 = target/name", async () => {
    const env = { TODO_HOST_TOKEN: TODO_TOKENS.host }
    const r = await mextTest(dir, ["--target", "all", "--json", "--no-codex", "--no-claude"], env)
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const report = JSON.parse(r.stdout) as Report
    assert.equal(report.target, "all")
    assert.deepEqual(report.steps.map((s) => `${s.target}/${s.name}`), [
      "openai/artifacts",
      "openai/server",
      "openai/mock-host",
      "openai/codex",
      "openai/events",
      "openai/manual",
      "claude/artifacts",
      "claude/server",
      "claude/claude",
      "claude/install",
      "claude/manual",
    ])
    writeFileSync(join(dir, "baseline-all.json"), r.stdout)
    const same = await mextTest(dir, ["--target", "all", "--no-codex", "--no-claude", "--baseline", "baseline-all.json"], env)
    assert.equal(same.code, 0, same.stdout + same.stderr)
    assert.match(same.stdout, /^mext test --target all: /)
    assert.match(same.stdout, /\n\[openai\] 1\. artifacts {2}pass\n/)
    assert.match(same.stdout, /\n\[claude\] 3\. claude plugin validate {2}skip\n/)
    assert.match(same.stdout, /\n {2}no differences\n/)
    // 같은 단계 이름 (artifacts) 이 target 마다 따로 비교된다
    const changed = structuredClone(report)
    changed.steps.find((s) => s.target === "claude" && s.name === "artifacts")!.status = "pass"
    writeFileSync(join(dir, "baseline-all.json"), JSON.stringify(changed))
    const diff = JSON.parse((await mextTest(dir, ["--target", "all", "--json", "--no-codex", "--no-claude", "--baseline", "baseline-all.json"], env)).stdout) as Report
    assert.deepEqual(diff.baseline?.differences, [{ kind: "status", step: "claude/artifacts", baseline: "pass", current: "warn" }])
  })

  test("--target claude: 실제 claude CLI (PATH 에 없으면 skip). validate 만, 사용자 설정 무관", { skip: hasClaude ? false : "claude not on PATH" }, async () => {
    const r = await mextTest(dir, ["--target", "claude", "--json"], { TODO_HOST_TOKEN: TODO_TOKENS.host, PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const items = stepOf(JSON.parse(r.stdout) as Report, "claude").items
    assert.deepEqual(items.filter((i) => i.status === "fail"), [])
    assert.ok(items.some((i) => i.status === "pass" && i.message.endsWith("provides mcp todo http · todo:todo-setup · todo:todo-triage")), JSON.stringify(items))
  })

  test("사용법 오류 = exit 2 (--target 없음 · 모르는 target · --as 여러 개 · 모르는 인자). --help = exit 0 · mext help 에 test", async () => {
    const cases: [string[], RegExp][] = [
      [[], /--target is required \(openai, claude, registry, all\)/],
      [["--target", "foo"], /unknown target "foo" \(available: openai, claude, registry, all\)/],
      [["--target", "openai", "--as", "host,viewer"], /--as takes one profile/],
      [["--target", "openai", "--watch"], /unexpected argument "--watch"/],
      [["--target"], /--target requires a value/],
    ]
    for (const [argv, message] of cases) {
      const r = await mextTest(dir, argv)
      assert.equal(r.code, 2, argv.join(" "))
      assert.match(r.stderr, message)
    }
    assert.match((await mextTest(dir, ["--help"])).stdout, /--target openai \[--url <MCP URL>\]/)
    assert.match((await mextTest(dir, ["--help"])).stdout, /\[--baseline <file>\][\s\S]*Any difference fails, improvements included/)
    assert.match((await mextTest(dir, ["--help"])).stdout, /--target claude \| all [^\n]*\[--no-claude\][\s\S]*Steps \(claude\):[\s\S]*3\. claude plugin validate/)
    const help = await mextTest(dir, ["--help"])
    assert.equal(help.code, 0)
    let out = ""
    await runCli(["help"], { cwd: dir, env: {}, stdout: { write: (s: string) => (out += s) }, stderr: { write: () => {} } })
    assert.match(out, /\btest\b.*mext test --target openai/)
  })
})

describe("file entrypoint · 거부 · 실행 실패 · 산출물 실패 (프로젝트 cad)", () => {
  let child: ChildProcessWithoutNullStreams
  let dir: string
  const command = (body: string) => `import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand(${body})\n`
  before(async () => {
    dir = join(tmp, "cad")
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "cad", type: "module", dependencies: { "@obov/mext": "*", zod: "*" } }),
      "mext.config.ts": `export default { mcp: { name: "cad" }, plugin: { name: "cad", version: "1.0.0", extensions: { "com.openai": { onboardingSkill: "cad-setup" } } } }\n`,
      "skills/cad-setup/SKILL.md": "---\nname: cad-setup\ndescription: Set up CAD\n---\nRun `cad.open`.\n",
      "commands/cad/_v.html": "<!doctype html><p>cad</p>\n",
      "commands/cad/tray.svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>',
      // entrypoint 표시: open = title · icons (light · dark = theme 의존 info), secret = theme 없음 · 색 없음 (판정 없음), broken = 없음 (fail). mcp.icons 없음 = warn
      "commands/cad/open.ts": command(
        `{ description: "Open a CAD file", title: "CAD viewer",
          icons: [{ src: "https://cad.example/icon.png", sizes: ["48x48"], theme: "light" }, { src: "https://cad.example/icon-dark.png", sizes: ["48x48"], theme: "dark" }], input: z.object({ file: z.object({ name: z.string(), resourceUri: z.string() }) }), readOnly: true, ui: "./_v.html",
          extensions: { "com.openai": { entrypoints: [{ type: "file", extensions: [".stl", ".step"] }], displayModes: { preferredDisplayMode: "fullscreen" } } },
          execute: ({ file }) => ({ opened: file.name, uri: file.resourceUri }) }`,
      ),
      "commands/cad/secret.ts": command(
        `{ description: "Secret tray", title: "Tray", icons: [{ src: "./tray.svg", sizes: ["any"] }], input: z.object({}), readOnly: true, ui: "./_v.html", extensions: { "com.openai": { entrypoints: ["thread"] } }, authorize: () => false, execute: () => 1 }`,
      ),
      "commands/cad/broken.ts": command(
        `{ description: "Broken library", input: z.object({}), readOnly: true, ui: "./_v.html", extensions: { "com.openai": { entrypoints: ["global"] } }, execute: () => { throw new Error("boom") } }`,
      ),
    }
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true })
      writeFileSync(join(dir, file), content)
    }
    await symlink(join(root, "node_modules"), join(dir, "node_modules"), "dir")
    ;({ child } = await startDev(dir))
  })
  after(() => child.kill())

  test("file = FileInput 호출 · 거부 = info (fail 아님) · 실행 실패 = fail (exit 1). 감사 outcome · 수동 체크리스트 (Desktop 전용 · onboarding · 표시 방식)", async () => {
    const r = await mextTest(dir, ["--target", "openai", "--json", "--no-codex"])
    assert.equal(r.code, 1, r.stdout + r.stderr)
    const report = JSON.parse(r.stdout) as Report
    assert.deepEqual(report.steps.map((s) => [s.name, s.status]), [["artifacts", "fail"], ["server", "fail"], ["mock-host", "fail"], ["codex", "skip"], ["events", "skip"], ["manual", "manual"]])
    const byTool = (tool: string) => stepOf(report, "mock-host").items.filter((i) => i.tool === tool)
    const [open] = byTool("cad.open")
    assert.equal(open!.status, "pass")
    assert.match(open!.message, /^open a sample\.stl file \(file entrypoint, FileInput; ChatGPT Desktop only\): ok, view text\/html;profile=mcp-app, audit success$/)
    const [secret] = byTool("cad.secret")
    assert.deepEqual([secret!.status, secret!.code, secret!.audit], ["info", "PERMISSION_DENIED", "denied"])
    assert.match(secret!.message, /PERMISSION_DENIED \(authorize\) \(rejected by the server\)/)
    const broken = byTool("cad.broken")
    assert.deepEqual([broken[0]!.status, broken[0]!.code, broken[0]!.audit], ["fail", "EXECUTION_ERROR", "error"])
    assert.equal(broken[1]!.status, "info")
    assert.ok(stepOf(report, "server").items.some((i) => i.tool === "cad.open" && i.message === 'checked tool _meta["openai/ui"] · resource _meta["openai/ui"]'))
    const manual = stepOf(report, "manual").items.map((i) => i.message)
    // entrypoint 표시 (specs/extensions.md §3.3): 단계 1 = 빌드 판정, 단계 2 = 실서버 tools/list · server/discover 같은 판정
    assert.deepEqual(stepOf(report, "artifacts").items.filter((i) => i.message.includes("com.openai/entrypoints")).map((i) => [i.status, i.message]), [
      ["fail", 'INVALID_EXTENSION: com.openai/entrypoints: cad.broken: title missing: ChatGPT shows "cad.broken" for the entrypoint (set defineCommand title)'],
      ["fail", "INVALID_EXTENSION: com.openai/entrypoints: cad.broken: icons missing: ChatGPT falls back to the server icon or a generic icon (set defineCommand icons)"],
      ["warn", "PLUGIN_TARGET: com.openai/entrypoints: mcp.icons missing: no server icon for the app (serverInfo.icons)"],
    ])
    assert.deepEqual(stepOf(report, "server").items.filter((i) => i.message.startsWith("com.openai/entrypoints")).map((i) => [i.status, i.tool, i.message.replace("com.openai/entrypoints: ", "")]), [
      ["fail", "cad.broken", 'title missing: ChatGPT shows "cad.broken" for the entrypoint (set defineCommand title)'],
      ["fail", "cad.broken", "icons missing: ChatGPT falls back to the server icon or a generic icon (set defineCommand icons)"],
      ["info", "cad.open", "icons: every icon declares a theme; hosts may ignore theme (add one theme-less icon readable on light and dark, e.g. a filled tile)"],
      ["warn", undefined, "serverInfo.icons missing: no server icon for the app (serverInfo.icons)"],
    ])
    // 실제 표시값 (title · 아이콘 형식 · 크기 · 테마)
    assert.ok(manual.includes('cad.open: the open-with menu shows "CAD viewer" with image/png 48x48 light · image/png 48x48 dark'), manual.join("\n"))
    assert.ok(manual.includes('cad.secret: the thread tab menu shows "Tray" with image/svg+xml any'))
    assert.ok(manual.includes('cad.broken: the sidebar shows "cad.broken" with a generic icon'))
    assert.ok(manual.includes("cad.open: ChatGPT Desktop only (not Web · iOS · Android): opening a .stl · .step file uses this view"), manual.join("\n"))
    assert.ok(manual.includes("Onboarding: Setup runs skills/cad-setup after install"))
    assert.ok(manual.includes('cad.open: the view opens with the declared display mode {"preferredDisplayMode":"fullscreen"} (entrypoints always open fullscreen)'))
  })

  test("산출물 실패 (INVALID_PLUGIN · INVALID_SKILL) = 단계 1 fail · codex skip (artifacts failed). .mext/targets 를 쓰지 않는다", async () => {
    writeFileSync(join(dir, "skills/cad-setup/SKILL.md"), "---\nname: Cad\ndescription: x\n---\n")
    try {
      const r = await mextTest(dir, ["--target", "openai", "--json"], { PATH: "" })
      assert.equal(r.code, 1)
      const report = JSON.parse(r.stdout) as Report
      assert.deepEqual(stepOf(report, "artifacts").items.map((i) => [i.status, i.message.split(":")[0]]), [
        ["fail", "INVALID_PLUGIN"],
        ["fail", "INVALID_SKILL"],
        ["fail", "INVALID_SKILL"],
        ["fail", "INVALID_EXTENSION"],
        ["fail", "INVALID_EXTENSION"],
        ["warn", "PLUGIN_TARGET"],
        ["warn", "PLUGIN_TARGET"],
      ])
      assert.deepEqual(stepOf(report, "codex"), { name: "codex", status: "skip", items: [{ status: "info", message: "artifacts failed" }] })
      assert.equal(existsSync(join(dir, ".mext/targets")), false)
    } finally {
      writeFileSync(join(dir, "skills/cad-setup/SKILL.md"), "---\nname: cad-setup\ndescription: Set up CAD\n---\nRun `cad.open`.\n")
    }
  })
})

describe("settings (com.openai/settings, specs/extensions.md §6)", () => {
  const children: ChildProcessWithoutNullStreams[] = []
  after(() => {
    for (const child of children) child.kill()
  })
  const command = (body: string) => `import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand(${body})\n`
  const SETTINGS = `{ schema: { properties: { units: { type: "string", title: "Units", enum: ["mm", "in"] }, grid: { type: "boolean", title: "Show grid" } } },
    values: { units: "mm", grid: false }, layout: [{ kind: "group", title: "Display", items: [{ kind: "property", property: "units" }, { kind: "tool", tool: "prefs.show" }] }] }`
  async function project(name: string, files: Record<string, string>): Promise<{ dir: string; url: string }> {
    const dir = join(tmp, name)
    for (const [file, content] of Object.entries({ "package.json": JSON.stringify({ name, type: "module", dependencies: { "@obov/mext": "*", zod: "*" } }), ...files })) {
      mkdirSync(dirname(join(dir, file)), { recursive: true })
      writeFileSync(join(dir, file), content)
    }
    await symlink(join(root, "node_modules"), join(dir, "node_modules"), "dir")
    const { child, url } = await startDev(dir)
    children.push(child)
    return { dir, url }
  }

  test("mext 선언 = 단계 3 왕복 pass (read · update · read · 복원) · 수동 체크리스트 (그룹 · Other settings · tool 버튼)", async () => {
    const { dir } = await project("prefs", {
      "mext.config.ts": `import { defineConfig, memoryState } from "@obov/mext"
export default defineConfig({ tools: "command", state: memoryState(), auth: () => ({ id: "u", kind: "token", scopes: [] }),
  mcp: { name: "prefs", extensions: { "com.openai": { settings: ${SETTINGS} } } }, plugin: { name: "prefs", version: "1.0.0" } })\n`,
      "commands/prefs/show.ts": command(`{ description: "Show settings", input: z.object({}), readOnly: true, execute: (_i, ctx) => ctx.settings() }`),
    })
    const r = await mextTest(dir, ["--target", "openai", "--json", "--no-codex"])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const report = JSON.parse(r.stdout) as Report
    assert.deepEqual(stepOf(report, "mock-host").items.map((i) => [i.status, i.tool, i.message]), [
      ["pass", "settings.read", "com.openai/settings: read {}: 2 settings, 1 group"],
      ["pass", "settings.update", 'com.openai/settings: update { set: { units: "in" } }: saved and read back, restored'],
    ])
    assert.equal(stepOf(report, "server").items.filter((i) => i.message.includes("settings")).length, 0)
    const manual = stepOf(report, "manual").items.map((i) => i.message)
    assert.ok(manual.includes("ChatGPT: plugin details page shows 2 settings (Display · Other settings); changing one persists after reopening"), manual.join("\n"))
    assert.ok(manual.includes("prefs.show: the settings button shows a spinner, then a tooltip with the result text"), manual.join("\n"))
  })

  test("직접 구현한 서버 (experimental 광고): 저장하지 않음 = fail · 도구 모양 warn", async () => {
    const { dir } = await project("fake", {
      "mext.config.ts": `export default { tools: "command", auth: () => ({ id: "u", kind: "token", scopes: [] }),
  mcp: { name: "fake", capabilities: { experimental: { "openai/settings": { readTool: "fake.read", updateTool: "fake.update" } } } }, plugin: { name: "fake", version: "1.0.0" } }\n`,
      // read = readOnly 아님 · outputSchema 없음 (warn), update = 저장하지 않고 기본값을 돌려준다 (fail)
      "commands/fake/read.ts": command(`{ description: "Read", input: z.object({}), execute: () => ({ schema: { type: "object", properties: { grid: { type: "boolean", title: "Grid" } } }, values: { grid: false } }) }`),
      "commands/fake/update.ts": command(`{ description: "Update", input: z.object({ set: z.record(z.string(), z.unknown()) }), execute: () => ({ values: { grid: false } }) }`),
    })
    const r = await mextTest(dir, ["--target", "openai", "--json", "--no-codex"])
    assert.equal(r.code, 1, r.stdout + r.stderr)
    const report = JSON.parse(r.stdout) as Report
    assert.deepEqual(
      stepOf(report, "server").items.filter((i) => i.message.startsWith("com.openai/settings")).map((i) => [i.status, i.tool, i.message]),
      [
        ["warn", "fake.read", "com.openai/settings: the read tool should be read-only (annotations.readOnlyHint is not true)"],
        ["warn", "fake.read", "com.openai/settings: the read tool must declare an outputSchema (SettingsReadResult)"],
      ],
    )
    assert.deepEqual(stepOf(report, "mock-host").items.map((i) => [i.status, i.message]), [
      ["pass", "com.openai/settings: read {}: 1 setting, 0 groups"],
      ["fail", "com.openai/settings: update { set: { grid: true } }: response values.grid = false"],
    ])
    // claude 단계 2: title 없는 도구 = warn (디렉터리 요건, specs/extensions.md §6.1). mext 서버 = hint 항상 명시. 모의 호스트 없음 = update 실패 무관
    const claude = await mextTest(dir, ["--target", "claude", "--json", "--no-claude"])
    assert.equal(claude.code, 0, claude.stdout + claude.stderr)
    assert.deepEqual(stepOf(JSON.parse(claude.stdout) as Report, "server").items.map((i) => [i.status, i.tool]), [["info", undefined], ["warn", "fake.read"], ["warn", "fake.update"]])
  })
})
