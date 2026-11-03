import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, cpSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { buildProject, CommandError, loadRegistry, runCli, startMcpHttpServer, type McpHttpServer } from "@obov/mext"
import { emitError } from "../packages/mext/src/cli/output.ts"

// cli.errors (§5): 오류 출력 · exit code 커스텀. mext run (로컬) · 빌드된 고객 CLI (bin.js 번들) 가 같은 formatter

const root = join(import.meta.dirname, "..")
const FIXTURE = join(import.meta.dirname, "fixtures/cli-errors")

interface Run {
  code: number
  stdout: string
  stderr: string
}

async function mextRun(argv: string[], cwd = FIXTURE): Promise<Run> {
  let stdout = ""
  let stderr = ""
  const code = await runCli(["run", ...argv], {
    cwd,
    isTTY: false,
    env: {},
    stdin: Readable.from([]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  })
  return { code, stdout, stderr }
}

describe("mext run (로컬): cli.errors", () => {
  test("INVALID_ARGUMENT = exit 1 + { error, reasons }", async () => {
    const r = await mextRun(["greet", "--times", "0"])
    assert.equal(r.code, 1, r.stderr)
    const body = JSON.parse(r.stderr)
    assert.equal(body.code, "INVALID_ARGUMENT")
    assert.equal(typeof body.error, "string")
    assert.deepEqual(body.reasons.length, 2, r.stderr)
    assert.ok(body.reasons.some((x: string) => x.startsWith("name: ")), r.stderr)
    assert.ok(body.reasons.some((x: string) => x.startsWith("times: ")), r.stderr)
  })

  test("UNKNOWN_COMMAND · 핸들러 예외 · PERMISSION_DENIED · --json 도 같은 형식", async () => {
    for (const [argv, code] of [
      [["gret"], "UNKNOWN_COMMAND"],
      [["boom"], "EXECUTION_ERROR"],
      [["admin", "purge"], "PERMISSION_DENIED"],
      [["boom", "--json"], "EXECUTION_ERROR"],
    ] as const) {
      const r = await mextRun([...argv])
      assert.equal(r.code, 1, `${argv.join(" ")}: ${r.stderr}`)
      const body = JSON.parse(r.stderr)
      assert.equal(body.code, code)
      assert.deepEqual(body.reasons, [])
    }
    const boom = JSON.parse((await mextRun(["boom"])).stderr)
    assert.equal(boom.error, "kaboom")
  })

  test("formatter undefined = mext 기본 (네임스페이스만 지정: 텍스트 + help, exit 2)", async () => {
    const r = await mextRun(["admin"])
    assert.equal(r.code, 2)
    assert.match(r.stderr, /^error: "admin" is a namespace/)
  })

  test("성공 · help 는 영향 없음", async () => {
    const ok = await mextRun(["greet", "--name", "Ada"])
    assert.equal(ok.code, 0)
    assert.match(ok.stdout, /hi Ada/)
    assert.equal((await mextRun(["help"])).code, 0)
  })
})

describe("emitError", () => {
  const capture = () => {
    const out = { stdout: "", stderr: "" }
    return { out, io: { stdout: { write: (s: string) => (out.stdout += s) }, stderr: { write: (s: string) => (out.stderr += s) } } }
  }
  const base = { body: { code: "X", message: "m", extra: 1 }, text: "error: m\n", exitCode: 2, json: false }

  test("formatter 없음 = text (json 이면 body JSON)", () => {
    const a = capture()
    assert.equal(emitError(a.io, base, undefined), 2)
    assert.equal(a.out.stderr, "error: m\n")
    const b = capture()
    emitError(b.io, { ...base, json: true }, undefined)
    assert.deepEqual(JSON.parse(b.out.stderr), base.body)
  })

  test("입력 필드 · 지정한 필드만 대체 · stdout", () => {
    const a = capture()
    let seen: unknown
    const code = emitError(a.io, base, (e) => {
      seen = e
      return { stdout: "out\n" }
    })
    assert.equal(code, 2)
    assert.equal(a.out.stdout, "out\n")
    assert.equal(a.out.stderr, "error: m\n")
    assert.deepEqual(seen, { code: "X", message: "m", details: { extra: 1 }, reasons: [], body: base.body, text: base.text, exitCode: 2, json: false })
  })

  test("details = code · message 외 필드 그대로 (details 키가 객체여도 다른 키 유지)", () => {
    const err = new CommandError("SUBMIT_REJECTED", "rejected", { details: { a: 1 }, reasons: ["r"] })
    let seen: { details: Record<string, unknown> } | undefined
    emitError(capture().io, { ...base, body: err.toJSON() }, (e) => void (seen = e))
    assert.deepEqual(seen?.details, { details: { a: 1 }, reasons: ["r"] })
  })

  test("formatter 예외 · 잘못된 exitCode = 기본 + 경고", () => {
    const a = capture()
    assert.equal(emitError(a.io, base, () => { throw new Error("bad") }), 2)
    assert.match(a.out.stderr, /^error: m\nwarning: cli.errors formatter failed: bad\n$/)
    const b = capture()
    assert.equal(emitError(b.io, base, () => ({ exitCode: 1.5, stderr: "x\n" })), 2)
    assert.match(b.out.stderr, /^x\nwarning: cli.errors formatter returned an invalid exitCode/)
  })
})

describe("고객 CLI: cli.errors 번들", () => {
  let tmp: string
  let server: McpHttpServer
  let dir: string

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "mext-cli-errors-"))
    const result = await buildProject({ cwd: FIXTURE, outDir: join(tmp, ".mext") })
    dir = join(result.outDir, "cli")
    server = await startMcpHttpServer({ registry: await loadRegistry(join(FIXTURE, "commands")), server: { port: 0 } })
  })
  after(async () => {
    await server.close()
    rmSync(tmp, { recursive: true, force: true })
  })

  function customer(argv: string[], env: Record<string, string> = {}): Promise<Run> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [join(dir, "bin.js"), ...argv], {
        env: {
          PATH: process.env.PATH ?? "",
          HOME: tmp,
          ERRCLI_URL: server.url,
          ERRCLI_CREDENTIALS_FILE: join(tmp, "credentials.json"),
          ERRCLI_CACHE_DIR: join(tmp, "cache"),
          ...env,
        },
      })
      let stdout = ""
      let stderr = ""
      child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c))
      child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c))
      child.on("error", reject)
      child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }))
      child.stdin.end("")
    })
  }

  test("bin.js 단일 파일에 formatter 포함 (@obov/mext 값 import 없음)", () => {
    const code = readFileSync(join(dir, "bin.js"), "utf8")
    assert.ok(code.includes("reasons: e.reasons"))
  })

  test("원격 오류 (INVALID_ARGUMENT · UNKNOWN_COMMAND · PERMISSION_DENIED · 실행 오류) = exit 1 + { error, reasons }", async () => {
    const cases: [string[], string, (body: any) => void][] = [
      [["greet", "--times", "0"], "INVALID_ARGUMENT", (b) => assert.ok(b.reasons.length >= 1)],
      [["gret"], "UNKNOWN_COMMAND", () => {}],
      [["admin", "purge"], "PERMISSION_DENIED", () => {}],
      [["boom"], "EXECUTION_ERROR", (b) => assert.match(b.error, /kaboom/)],
    ]
    for (const [argv, code, check] of cases) {
      const r = await customer(argv)
      assert.equal(r.code, 1, `${argv.join(" ")}: ${r.stderr}`)
      const body = JSON.parse(r.stderr)
      assert.equal(body.code, code, r.stderr)
      check(body)
    }
  })

  test("내장 명령 오류 (login · logout · mcp · ERRCLI_URL) 도 formatter = exit 1 + { error, code }", async () => {
    const cases: [string[], Record<string, string>, string[]][] = [
      [["login", "--bogus"], {}, ["INVALID_ARGUMENT"]],
      [["logout", "--bogus"], {}, ["INVALID_ARGUMENT"]],
      [["mcp", "bogus"], {}, ["INVALID_ARGUMENT"]],
      [["greet", "--name", "x"], { ERRCLI_URL: "ftp://example" }, ["INVALID_ARGUMENT"]],
      [["login", "--no-browser"], {}, ["LOGIN_FAILED", "REMOTE_ERROR"]], // 서버에 OAuth 없음
    ]
    for (const [argv, env, codes] of cases) {
      const r = await customer(argv, env)
      const label = `${argv.join(" ")}: ${r.stderr}`
      assert.equal(r.code, 1, label)
      const body = JSON.parse(r.stderr)
      assert.ok(codes.includes(body.code), label)
      assert.equal(typeof body.error, "string", label)
    }
  })

  test("성공 = 영향 없음", async () => {
    const r = await customer(["greet", "--name", "Ada"])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /hi Ada/)
  })
})

describe("cli.errors 설정 오류", () => {
  let tmp: string
  before(() => {
    tmp = mkdtempSync(join(tmpdir(), "mext-cli-errors-cfg-"))
  })
  after(() => rmSync(tmp, { recursive: true, force: true }))

  test("파일 없음 = mext build INVALID_CONFIG · mext run 오류", async () => {
    const cwd = join(tmp, "missing")
    cpSync(FIXTURE, cwd, { recursive: true })
    symlinkSync(join(root, "node_modules"), join(cwd, "node_modules"), "dir")
    rmSync(join(cwd, "cli-errors.ts"))
    await assert.rejects(buildProject({ cwd, outDir: join(cwd, ".mext") }), (e: unknown) => {
      assert.match(String(e), /INVALID_CONFIG.*cli.errors file not found: \.\/cli-errors\.ts/s)
      return true
    })
    const r = await mextRun(["greet", "--name", "x"], cwd)
    assert.equal(r.code, 1)
    assert.match(r.stderr, /cli.errors file not found/)
  })

  test("cli.errors 형식", async () => {
    const cwd = join(tmp, "bad")
    mkdirSync(cwd)
    writeFileSync(join(cwd, "mext.config.ts"), `export default { cli: { bin: "x", url: "http://a/mcp", errors: 1 } }\n`)
    const r = await mextRun(["help"], cwd)
    assert.equal(r.code, 1)
    assert.match(r.stderr, /cli.errors must be a module path/)
  })
})

