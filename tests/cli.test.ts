import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { promisify } from "node:util"
import { help, loadRegistry, runCli, type CliIo } from "@obov/mext"

const fixture = (name: string) => join(import.meta.dirname, "fixtures/cli", name)

interface Run {
  code: number
  stdout: string
  stderr: string
}

async function mext(argv: string[], io: Partial<CliIo> & { input?: string } = {}): Promise<Run> {
  let stdout = ""
  let stderr = ""
  const { input, ...rest } = io
  const code = await runCli(argv, {
    cwd: fixture("basic"),
    isTTY: false,
    env: {},
    stdin: Readable.from(input === undefined ? [] : [input]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
    ...rest,
  })
  return { code, stdout, stderr }
}

const json = (s: string): unknown => JSON.parse(s)

// ---------------------------------------------------------------- 실행 · 출력

test("mext run <ns> <cmd> --json = 핸들러 반환값 JSON (stdout)", async () => {
  const r = await mext(["run", "users", "get", "usr_1", "--json"])
  assert.equal(r.code, 0)
  assert.deepEqual(json(r.stdout), { id: "usr_1", name: "Ada" })
  assert.equal(r.stderr, "")
})

test("사람용 출력: 객체 = 키 값 정렬 · 객체 배열 = 표", async () => {
  const one = await mext(["run", "users", "get", "usr_1"])
  assert.equal(one.stdout, "id    usr_1\nname  Ada\n")
  const list = await mext(["run", "users", "list", "--tag", "x", "--filter.min-age", "3"])
  assert.equal(
    list.stdout,
    ["id     name          status  tags   minAge", 'usr_1  Ada           active  ["x"]', "usr_2  Grace Hopper  active  []     3", ""].join(
      "\n",
    ),
  )
})

test("별칭 · --input-json · stdin (-)", async () => {
  assert.deepEqual(json((await mext(["run", "users", "fetch", "usr_2", "--json"])).stdout), { id: "usr_2", name: "Ada" })
  const viaJson = await mext(["run", "users", "get", "--input-json", '{"id":"j"}', "--json"])
  assert.deepEqual(json(viaJson.stdout), { id: "j", name: "Ada" })
  const viaStdin = await mext(["run", "--json", "users", "get", "-"], { input: '{"id":"s","verbose":true}' })
  assert.deepEqual(json(viaStdin.stdout), { id: "s", name: "Ada", email: "ada@example.com" })
})

test("ctx.principal = local · ctx.app = mext.config.ts 의 app()", async () => {
  const r = await mext(["run", "ping", "--json"])
  const out = json(r.stdout) as { principal: string; app: unknown }
  assert.match(out.principal, /^local:/)
  assert.deepEqual(out.app, { greeting: "hi" })
})

test("ctx.progress → stderr", async () => {
  const r = await mext(["run", "jobs", "run", "ok", "--json"])
  assert.equal(r.code, 0)
  assert.equal(r.stdout, '"done"\n')
  assert.equal(r.stderr, "[1/2] started\n[2/2]\n")
})

// ---------------------------------------------------------------- exit code

test("exit 2: UNKNOWN_COMMAND (suggested · usage)", async () => {
  const r = await mext(["run", "users", "gett", "--json"])
  assert.equal(r.code, 2)
  assert.equal(r.stdout, "")
  const e = json(r.stderr) as { code: string; suggested: string[]; usage: string }
  assert.equal(e.code, "UNKNOWN_COMMAND")
  assert.equal(e.suggested[0], "users.get")
  assert.equal(e.usage, "help users")
  const text = await mext(["run", "usres", "get"])
  assert.equal(text.code, 2)
  assert.match(text.stderr, /Did you mean: mext run users get\?/)
})

test("exit 2: INVALID_ARGUMENT (missing_fields · 모르는 플래그)", async () => {
  const missing = await mext(["run", "users", "get", "--json"])
  assert.equal(missing.code, 2)
  const e = json(missing.stderr) as { code: string; missing_fields: string[]; expected_schema: unknown }
  assert.equal(e.code, "INVALID_ARGUMENT")
  assert.deepEqual(e.missing_fields, ["id"])
  assert.ok(e.expected_schema)
  const text = await mext(["run", "users", "get"])
  assert.match(text.stderr, /--id {2}required/)
  const unknown = await mext(["run", "users", "get", "x", "--verbos"])
  assert.equal(unknown.code, 2)
  assert.match(unknown.stderr, /unknown flag --verbos\. Did you mean --verbose\?/)
})

test("exit 77: PERMISSION_DENIED (config 의 localPrincipal) · UNAUTHENTICATED", async () => {
  const denied = await mext(["run", "purge", "--id", "x", "--json"], { cwd: fixture("limited") })
  assert.equal(denied.code, 77)
  const e = json(denied.stderr) as { code: string; required_scopes: string[]; held_scopes: string[] }
  assert.deepEqual([e.code, e.required_scopes, e.held_scopes], ["PERMISSION_DENIED", ["admin"], ["reports:read"]])
  // 권한 검사가 입력 검증보다 먼저
  assert.equal((await mext(["run", "purge", "--bogus"], { cwd: fixture("limited") })).code, 77)
  const auth = await mext(["run", "jobs", "run", "auth", "--json"])
  assert.equal(auth.code, 77)
  assert.match(auth.stderr, /"code": "UNAUTHENTICATED"/)
})

test("exit 1: 핸들러 예외 (EXECUTION_ERROR) · 빌드 오류 (변환 불가 타입)", async () => {
  const fail = await mext(["run", "jobs", "run", "fail", "--json"])
  assert.equal(fail.code, 1)
  assert.match(fail.stderr, /"code": "EXECUTION_ERROR",\n {2}"message": "job failed"/)
  assert.equal((await mext(["run", "jobs", "run", "fail"])).stderr, "[1/2] started\nerror: job failed\n")
  const build = await mext(["run", "store", "--json"], { cwd: fixture("bad") })
  assert.equal(build.code, 1)
  const b = json(build.stderr) as { code: string; issues: { code: string; id: string }[] }
  assert.equal(b.code, "BUILD_ERROR")
  assert.deepEqual(b.issues.map((i) => [i.code, i.id]), [["CLI_UNCONVERTIBLE", "store"]])
})

test("exit 130: SIGINT = ctx.signal abort", async () => {
  const controller = new AbortController()
  const pending = mext(["run", "jobs", "run", "wait", "--json"], { signal: controller.signal })
  setTimeout(() => controller.abort(), 20)
  const r = await pending
  assert.equal(r.code, 130)
  assert.match(r.stderr, /"code": "INTERRUPTED"/)
  // 핸들러가 보는 reason = cancelled (io.signal 이 reason 없이 abort 돼도)
  const reason = (globalThis as Record<string, unknown>).__mextCliAbortReason as { kind?: string; name?: string } | undefined
  assert.equal(reason?.kind, "cancelled")
  assert.equal(reason?.name, "AbortError")
})

// ---------------------------------------------------------------- ask · --yes

test("TTY 없는 ctx.ask = 즉시 오류 (exit 2, INPUT_UNAVAILABLE)", async () => {
  const r = await mext(["run", "users", "delete", "u1", "--json"])
  assert.equal(r.code, 2)
  const e = json(r.stderr) as { code: string; command: string }
  assert.deepEqual([e.code, e.command], ["INPUT_UNAVAILABLE", "users.delete"])
  assert.match((await mext(["run", "users", "delete", "u1"])).stderr, /Pass --yes to approve/)
  assert.equal((await mext(["run", "jobs", "run", "ask", "--yes"])).code, 2) // --yes 는 confirm 만
})

test("--yes = 확인 요청 승인 (명령어 앞 · 뒤 모두)", async () => {
  assert.deepEqual(json((await mext(["run", "users", "delete", "u1", "--yes", "--json"])).stdout), { deleted: "u1" })
  assert.deepEqual(json((await mext(["run", "--yes", "--json", "users", "delete", "u1"])).stdout), { deleted: "u1" })
})

test("TTY: confirm 프롬프트 (stderr) · 입력 요청은 스키마 모양으로 변환", async () => {
  const yes = await mext(["run", "users", "delete", "u1", "--json"], { isTTY: true, input: "y\n" })
  assert.deepEqual(json(yes.stdout), { deleted: "u1" })
  assert.equal(yes.stderr, 'Run users.delete with {"id":"u1"}? This command is destructive. [y/N] ')
  const no = await mext(["run", "users", "delete", "u1", "--json"], { isTTY: true, input: "\n" })
  assert.equal(no.code, 1)
  assert.equal(no.stdout, "")
  assert.match(no.stderr, /"code": ?"INPUT_DECLINED"/)
  const ask = await mext(["run", "jobs", "run", "ask", "--json"], { isTTY: true, input: "Ada\n36\n" })
  assert.equal(ask.code, 0)
  assert.deepEqual(json(ask.stdout), { name: "Ada", age: 36 })
})

test("ctx.ask url: TTY 없음 · --json = INPUT_UNAVAILABLE (exit 2, details.url) · --yes 미적용", async () => {
  const URL = "https://example.test/connect/github"
  for (const [argv, io] of [
    [["run", "jobs", "run", "url", "--json"], {}],
    [["run", "jobs", "run", "url", "--yes", "--json"], {}],
    [["run", "--json", "jobs", "run", "url"], { isTTY: true, input: "\n\n" }],
  ] as const) {
    const r = await mext([...argv], io)
    assert.equal(r.code, 2, argv.join(" "))
    assert.equal(r.stdout, "")
    const e = json(r.stderr.slice(r.stderr.indexOf("{"))) as { code: string; command: string; url: string }
    assert.deepEqual([e.code, e.command, e.url], ["INPUT_UNAVAILABLE", "jobs.run", URL], argv.join(" "))
  }
  assert.match((await mext(["run", "jobs", "run", "url"])).stderr, /error: .*https:\/\/example\.test\/connect\/github/)
})

test("ctx.ask url: TTY = message · URL → [Y/n] → 브라우저 (BROWSER · SSH 판정) → Enter → true, n = false", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mext-ask-url-"))
  try {
    const out = join(dir, "opened.txt")
    const script = join(dir, "browser.mjs")
    await writeFile(script, `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(out)}, process.argv[2])\n`)
    const env = { BROWSER: `${process.execPath} ${script} %s`, DISPLAY: ":0" }
    const yes = await mext(["run", "jobs", "run", "url"], { isTTY: true, env, input: "\n\n" })
    assert.equal(yes.code, 0, yes.stderr)
    assert.match(yes.stdout, /accepted\s+true/)
    assert.match(yes.stderr, /Connect GitHub\n {2}https:\/\/example\.test\/connect\/github\nOpen this URL\? \[Y\/n\] Press Enter when done\. $/)
    let opened: string | undefined
    for (let i = 0; i < 100 && opened === undefined; i++) {
      opened = await readFile(out, "utf8").catch(() => undefined)
      if (opened === undefined) await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(opened, "https://example.test/connect/github")

    const no = await mext(["run", "jobs", "run", "url"], { isTTY: true, env, input: "n\n" })
    assert.equal(no.code, 0, no.stderr)
    assert.match(no.stdout, /accepted\s+false/)
    assert.doesNotMatch(no.stderr, /Press Enter/)

    const ssh = await mext(["run", "jobs", "run", "url"], { isTTY: true, env: { SSH_CONNECTION: "10.0.0.1 5000 10.0.0.2 22" }, input: "y\n\n" })
    assert.match(ssh.stdout, /accepted\s+true/)
    assert.match(ssh.stderr, /Open the URL above in a browser\.\nPress Enter when done\. $/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("ctx.ask url: http(s) 절대 URL 아님 = EXECUTION_ERROR (TTY 무관, exit 1)", async () => {
  for (const isTTY of [false, true]) {
    const r = await mext(["run", "jobs", "run", "badurl", "--json"], { isTTY })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /"code": ?"EXECUTION_ERROR"/)
  }
})

// ---------------------------------------------------------------- help

test("help 1단계: mext run help · mext run --help = 네임스페이스 · 루트 명령어 목록", async () => {
  const a = await mext(["run", "help"])
  const b = await mext(["run", "--help"])
  assert.equal(a.code, 0)
  assert.equal(a.stdout, b.stdout)
  assert.match(a.stdout, /Namespaces:\n {2}jobs\n {2}users {2}User management\n/)
  assert.match(a.stdout, /Commands:\n {2}ping {2}Health check\n/)
})

test("help 2단계: mext run <ns> --help = _index.md + 명령어 목록", async () => {
  const r = await mext(["run", "users", "--help"])
  assert.equal(r.code, 0)
  assert.match(r.stdout, /^Namespace: users\n\n# User management\n\nLook up, list and delete users\.\n/)
  assert.match(r.stdout, /Commands:\n {2}delete {2}Delete a user\n {2}get {5}Get a user by ID\n {2}list {4}List users\n/)
  assert.equal((await mext(["run", "help", "users"])).stdout, r.stdout)
})

test("help 3단계: mext run <ns> <cmd> --help = 스키마 · 메타데이터 · 예시", async () => {
  const r = await mext(["run", "users", "list", "--help"])
  assert.equal(r.code, 0)
  assert.match(r.stdout, /^List users\n\nUsage:\n {2}mext run users list \[flags\]\n/)
  assert.match(r.stdout, /--status <active\|disabled> {2}\(default: "active"\)\n/)
  assert.match(r.stdout, /--limit <number> {12}Max rows \(default: 10\)\n/)
  assert.match(r.stdout, /--tag <string> {14}\(repeatable\)\n/)
  assert.match(r.stdout, /--filter\.min-age <number>\n/)
  assert.match(r.stdout, /--\[no-\]filter\.admin\n/)
  assert.match(r.stdout, /Safety: read-only\n/)
  assert.match(r.stdout, /mext run users list --status disabled --tag a --tag b --filter\.min-age 30\n/)
  const get = await mext(["run", "users", "get", "--help"])
  assert.match(get.stdout, /mext run users get <id> \[flags\]/)
  assert.match(get.stdout, /<id> {2}User ID \(required, or --id\)/)
  assert.match(get.stdout, /Aliases: users fetch\n/)
  const del = await mext(["run", "help", "users", "delete"])
  assert.match(del.stdout, /Safety: writes, destructive, requires confirmation \(--yes to approve\), scopes: users:write\n/)
})

test("help --json = MCP help 의 structuredContent (manifest 메타데이터 · errors)", async () => {
  const registry = await loadRegistry(join(fixture("basic"), "commands"))
  for (const [argv, target] of [
    [["run", "users", "get", "--help", "--json"], "users.get"],
    [["run", "help", "users", "--json"], "users"],
    [["run", "--help", "--json"], undefined],
  ] as const) {
    assert.deepEqual(json((await mext([...argv])).stdout), help(registry, target), argv.join(" "))
  }
  const d = json((await mext(["run", "users", "get", "--help", "--json"])).stdout) as { kind: string; id: string; positional: string[]; aliases: string[] }
  assert.deepEqual([d.kind, d.id, d.positional, d.aliases], ["command", "users.get", ["id"], ["users.fetch"]])
  const ns = json((await mext(["run", "help", "users", "--json"])).stdout) as { kind: string; commands: { id: string }[] }
  assert.deepEqual([ns.kind, ns.commands.map((c) => c.id)], ["namespace", ["users.delete", "users.get", "users.list"]])
})

test("help 보다 모르는 명령어가 먼저 · 네임스페이스만 지정 = exit 2 + help (stderr)", async () => {
  assert.equal((await mext(["run", "users", "gett", "--help"])).code, 2)
  const ns = await mext(["run", "users"])
  assert.equal(ns.code, 2)
  assert.match(ns.stderr, /^error: "users" is a namespace\. Specify a command\.\n/)
  assert.match(ns.stderr, /Commands:\n {2}delete/)
  assert.equal((await mext(["run"])).code, 2)
})

// ---------------------------------------------------------------- mext 하위 명령

test("mext: help · 모르는 하위 명령 exit 2", async () => {
  const help = await mext(["--help"])
  assert.equal(help.code, 0)
  assert.match(help.stdout, /Commands:\n {2}run +Run a command locally/)
  const unknown = await mext(["runn"])
  assert.equal(unknown.code, 2)
  assert.match(unknown.stderr, /Did you mean "mext run"\?/)
})

test("bin: node 로 실행 (shebang · 타입 제거)", async () => {
  const bin = join(import.meta.dirname, "../packages/mext/src/cli/bin.ts")
  const { stdout } = await promisify(execFile)(process.execPath, [bin, "run", "users", "get", "usr_9", "--json"], {
    cwd: fixture("basic"),
  })
  assert.deepEqual(json(stdout), { id: "usr_9", name: "Ada" })
  const failed = await promisify(execFile)(process.execPath, [bin, "run", "users", "gett"], { cwd: fixture("basic") }).catch(
    (e: { code: number }) => e,
  )
  assert.equal((failed as { code: number }).code, 2)
})
