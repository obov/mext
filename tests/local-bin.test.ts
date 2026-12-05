import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { cpSync, existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildProject, loadConfig, type BuildResult } from "@obov/mext"

// 로컬 bin (cli.local, §5): mext build → .mext/bin.js 가 핸들러를 로컬에서 실행. 소스 · TypeScript 없이 .mext/ 만 사용

const root = join(import.meta.dirname, "..")
const FIXTURE = join(import.meta.dirname, "fixtures/local-bin")
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} }

interface Run {
  code: number
  stdout: string
  stderr: string
}

let tmp: string
let project: string
let result: BuildResult

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), "mext-local-bin-"))
  project = join(tmp, "lb")
  cpSync(FIXTURE, project, { recursive: true })
  symlinkSync(join(root, "node_modules"), join(project, "node_modules"), "dir")
  writeFileSync(join(project, "a.txt"), "one\ntwo\nthree\n")
  writeFileSync(join(project, "b.txt"), "x\n")
  result = await buildProject({ cwd: project })
  // 런타임은 .mext/ 만 읽는다: 소스 삭제
  for (const f of ["commands", "mext.config.ts", "cli-errors.ts"]) rmSync(join(project, f), { recursive: true, force: true })
})
after(() => rmSync(tmp, { recursive: true, force: true }))

function lb(argv: string[], input = ""): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(project, ".mext/bin.js"), ...argv], { cwd: project })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c))
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c))
    child.on("error", reject)
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }))
    child.stdin.end(input)
  })
}

describe("mext build (cli.local)", () => {
  test(".mext/bin.js (실행 권한) · cli-errors.js, .mext/cli/ 없음, package.json bin 선언 = 경고 없음", () => {
    assert.deepEqual(result.localBin, { bin: "lb", version: "1.2.3" })
    assert.equal(result.cli, undefined)
    assert.ok(result.files.includes("bin.js") && result.files.includes("cli-errors.js"), result.files.join(" "))
    assert.ok(!existsSync(join(project, ".mext/cli")))
    assert.ok((statSync(join(project, ".mext/bin.js")).mode & 0o111) !== 0)
    assert.deepEqual(result.warnings.filter((w) => w.code === "LOCAL_BIN_UNDECLARED"), [])
  })

  test("package.json bin 미선언 = LOCAL_BIN_UNDECLARED 경고", async () => {
    const other = join(tmp, "nobin")
    cpSync(FIXTURE, other, { recursive: true })
    symlinkSync(join(root, "node_modules"), join(other, "node_modules"), "dir")
    writeFileSync(join(other, "package.json"), JSON.stringify({ name: "nobin", version: "0.1.0", type: "module" }))
    const r = await buildProject({ cwd: other })
    const w = r.warnings.find((x) => x.code === "LOCAL_BIN_UNDECLARED")
    assert.match(w?.message ?? "", /"bin": \{ "lb": ".mext\/bin.js" \}/)
  })

  test("설정: local 과 url · packageName · manifest 동시 사용 = 오류, local 이면 url 불필요", async () => {
    const dir = join(tmp, "cfg")
    cpSync(FIXTURE, dir, { recursive: true })
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir")
    let n = 0
    const config = (cli: string) => {
      const file = join(dir, `mext.config.${++n}.ts`)
      writeFileSync(file, `export default { cli: ${cli} }\n`)
      cpSync(file, join(dir, "mext.config.ts"))
    }
    config(`{ bin: "lb", local: true, url: "https://a/mcp" }`)
    await assert.rejects(loadConfig(dir), /cli\.local cannot be combined with cli\.url/)
  })
})

describe("로컬 bin 실행 (node .mext/bin.js)", () => {
  test("help: prog = bin, 명령어 · 내장 명령 (mcp serve)", async () => {
    const r = await lb(["help"])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /Namespaces:\n  files/)
    assert.match(r.stdout, /mcp serve/)
    const cmd = await lb(["files", "count", "--help"])
    assert.equal(cmd.code, 0, cmd.stderr)
    assert.match(cmd.stdout, /lb files count/)
  })

  test("명령어 실행: 로컬 파일 · positional 배열 · --json · principal local", async () => {
    const r = await lb(["files", "count", "a.txt", "b.txt", "--pattern", "o", "--json"])
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout), {
      principal: "local",
      files: [
        { path: "a.txt", lines: 2 },
        { path: "b.txt", lines: 0 },
      ],
    })
  })

  test("INVALID_ARGUMENT · UNKNOWN_COMMAND = exit 2, prog = lb", async () => {
    const bad = await lb(["files", "count"])
    assert.equal(bad.code, 2, bad.stderr)
    assert.match(bad.stderr, /lb files count --help/)
    const unknown = await lb(["files", "cont"])
    assert.equal(unknown.code, 2)
    assert.match(unknown.stderr, /Did you mean: lb files count/)
  })

  test("CLI 필드 = mext run 과 같은 Zod 분석 (intersection = JSON 문자열)", async () => {
    const r = await lb(["merge", "--opts", '{"a":"x","b":"y"}'])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, "x+y\n")
    const dotted = await lb(["merge", "--opts.a", "x", "--opts.b", "y"])
    assert.equal(dotted.code, 2, dotted.stderr)
  })

  test("CommandError + cli.errors (cli-errors.js) = exit 3 · details", async () => {
    const r = await lb(["submit", "--tasks", "a", "--tasks", "b:1"])
    assert.equal(r.code, 3, r.stderr)
    assert.deepEqual(JSON.parse(r.stderr), {
      code: "SUBMIT_REJECTED",
      error: "1 task(s) failed validation",
      details: { reasons: [{ task: "a", code: "missing", reason: "file is required" }] },
    })
  })

  test("--version = package.json version · npm 식 symlink 실행", async () => {
    const r = await lb(["--version"])
    assert.equal(r.stdout, "1.2.3\n")
    const link = join(tmp, "lb-link")
    symlinkSync(join(project, ".mext/bin.js"), link)
    const out = await new Promise<string>((resolve) => {
      let stdout = ""
      const child = spawn(process.execPath, [link, "files", "count", join(project, "b.txt"), "--json"], { cwd: tmp })
      child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c))
      child.on("close", () => resolve(stdout))
    })
    assert.equal(JSON.parse(out).files[0].lines, 1)
  })

  test("mcp install = stdio 등록 명령", async () => {
    const r = await lb(["mcp", "install"])
    assert.equal(r.code, 0)
    assert.match(r.stdout, /claude mcp add lb -- lb mcp serve/)
    assert.doesNotMatch(r.stdout, /--transport http/)
  })

  test("mcp serve = stdio MCP 서버 (tools/call · CommandError 본문)", async () => {
    const child = spawn(process.execPath, [join(project, ".mext/bin.js"), "mcp", "serve"], { cwd: project })
    const messages = new Map<number, any>()
    let buffer = ""
    let stderr = ""
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c))
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout\nstderr:\n${stderr}`)), 10_000)
      child.stdout.setEncoding("utf8").on("data", (c: string) => {
        buffer += c
        let i: number
        while ((i = buffer.indexOf("\n")) >= 0) {
          const m = JSON.parse(buffer.slice(0, i)) as { id?: number; result?: unknown }
          buffer = buffer.slice(i + 1)
          if (m.id !== undefined) messages.set(m.id, m.result)
        }
        if (messages.size === 2) {
          clearTimeout(timer)
          resolve()
        }
      })
    })
    const call = (id: number, command: string, args: Record<string, unknown>) =>
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "execute", arguments: { command, args }, _meta: META } })}\n`)
    call(1, "files.count", { paths: ["a.txt"] })
    call(2, "submit", { tasks: ["a"] })
    try {
      await done
    } finally {
      child.stdin.end()
    }
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve))
    assert.equal(code, 0, stderr)
    assert.deepEqual(messages.get(1)?.structuredContent, { principal: "local", files: [{ path: "a.txt", lines: 3 }] })
    const two = messages.get(2)
    assert.equal(two?.isError, true)
    assert.equal(two?.structuredContent.error.code, "SUBMIT_REJECTED")
    assert.equal(two?.structuredContent.error.reasons.length, 1)
  })

  test("mcp serve: 파이프로 한 번 호출 (요청을 쓰고 stdin 을 바로 닫음) = 응답 후 exit 0 (2025 · 2026-07-28)", async () => {
    const line = (m: object) => `${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`
    const call = { method: "tools/call", params: { name: "execute", arguments: { command: "files.count", args: { paths: ["a.txt"] } } } }
    const legacy = await lb(
      ["mcp", "serve"],
      line({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) +
        line({ method: "notifications/initialized" }) +
        line({ id: 2, ...call }),
    )
    assert.equal(legacy.code, 0, legacy.stderr)
    const ids = legacy.stdout.trim().split("\n").map((l) => (JSON.parse(l) as { id?: number }).id)
    assert.deepEqual(ids, [1, 2])
    const modern = await lb(["mcp", "serve"], line({ id: 1, ...call, params: { ...call.params, _meta: META } }))
    assert.equal(modern.code, 0, modern.stderr)
    assert.equal(JSON.parse(modern.stdout).result.structuredContent.files[0].lines, 3)
  })

  test("mcp 사용법 오류 = cli.errors formatter", async () => {
    const r = await lb(["mcp", "bogus"])
    assert.equal(r.code, 4, r.stderr)
    assert.equal(r.stderr, 'formatted: unknown argument "bogus"\n')
  })

  test("mcp serve: SIGTERM = onConnect cleanup 후 exit 0", async () => {
    const child = spawn(process.execPath, [join(project, ".mext/bin.js"), "mcp", "serve"], { cwd: project })
    let stdout = ""
    let stderr = ""
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c))
    const closed = new Promise<number | null>((resolve) => child.on("close", resolve))
    const answered = new Promise<void>((resolve) =>
      child.stdout.setEncoding("utf8").on("data", (c: string) => {
        stdout += c
        if (stdout.includes('"id":1')) resolve()
      }),
    )
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: { command: "files.count", args: { paths: ["b.txt"] } }, _meta: META } })}\n`)
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000)
    await answered
    child.kill("SIGTERM")
    const code = await closed
    clearTimeout(timer)
    assert.equal(code, 0, stderr)
    assert.match(stderr, /cleanup done/)
  })
})
