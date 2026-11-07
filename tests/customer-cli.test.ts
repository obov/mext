import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import {
  buildCustomerCli,
  buildManifest,
  buildProject,
  clientManifest,
  createRegistry,
  customerCliIssues,
  defineCommand,
  help,
  isMextError,
  loadConfig,
  loadRegistry,
  manifestHelp,
  mcpInstallText,
  runCli,
  startMcpHttpServer,
  type BuildResult,
  type CliIo,
  type McpHttpServer,
  type Registry,
  type RolldownModule,
} from "@obov/mext"
import * as z from "zod"
import { issueToken } from "../examples/03-auth-confirm/auth/token.ts"

// 고객 CLI (§5): examples/03 의 cli 설정 → mext build → .mext/cli/ (번들 · 범용 형태) 를 별도 node 프로세스로 실행.
// 서버 = examples/03 의 registry · auth · app 으로 띄운 MCP HTTP 서버. 비교 대상 = mext run --url

const root = join(import.meta.dirname, "..")
const AUTH = join(root, "examples/03-auth-confirm")
const BIN = "myapp"
const DOWN_URL = "http://127.0.0.1:9/mcp"

interface Run {
  code: number
  stdout: string
  stderr: string
}

const json = (s: string): any => JSON.parse(s)

let tmp: string
let bundled: BuildResult
/** 범용 형태 (manifest: false) 의 .mext/cli */
let universalDir: string
let registry: Registry
let server: McpHttpServer
let credentials: string
let writer: string
let reader: string

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), "mext-customer-cli-"))
  credentials = join(tmp, "credentials.json")
  bundled = await buildProject({ cwd: AUTH, outDir: join(tmp, "bundled") })
  const config = await loadConfig(AUTH)
  const universal = await buildCustomerCli({
    rolldown: (await import("rolldown")) as unknown as RolldownModule,
    cwd: AUTH,
    outDir: join(tmp, "universal"),
    cli: { ...config.cli!, manifest: false },
    manifest: bundled.manifest,
  })
  universalDir = universal.dir
  registry = await loadRegistry(join(AUTH, "commands"))
  server = await startMcpHttpServer({
    registry,
    ...(config.app ? { app: config.app } : {}),
    ...(config.auth ? { auth: config.auth } : {}),
    server: { port: 0 },
  })
  writer = issueToken({ sub: "alice", scope: "notes:read notes:write" })
  reader = issueToken({ sub: "bob", scope: "notes:read" })
})

after(async () => {
  await server?.close()
  if (tmp) rmSync(tmp, { recursive: true, force: true })
})

const bundledDir = (): string => join(bundled.outDir, "cli")

/** node .mext/cli/bin.js (별도 프로세스, 부모 env 미상속: 테스트가 준 값 + PATH · 자격 증명 파일 · 서버 URL) */
function customer(dir: string, argv: string[], env: Record<string, string> = {}, input?: string): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(dir, "bin.js"), ...argv], {
      env: { PATH: process.env.PATH ?? "", HOME: tmp, MYAPP_URL: server.url, MYAPP_CREDENTIALS_FILE: credentials, ...env },
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c))
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c))
    child.on("error", reject)
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }))
    child.stdin.end(input ?? "")
  })
}

/** mext run --url <server> (같은 프로세스) */
async function mextRemote(argv: string[], token?: string): Promise<Run> {
  let stdout = ""
  let stderr = ""
  const io: Partial<CliIo> = {
    cwd: AUTH,
    isTTY: false,
    env: token === undefined ? {} : { MEXT_TOKEN: token },
    stdin: Readable.from([]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  }
  const code = await runCli(["run", "--url", server.url, ...argv], io)
  return { code, stdout, stderr }
}

const forms = (): [string, string][] => [
  ["bundled", bundledDir()],
  ["universal", universalDir],
]

describe(".mext/cli 패키지", () => {
  test("package.json (dependencies 없음) · bin.js (shebang · 실행 권한) · README · 인라인 설정", () => {
    const dir = bundledDir()
    assert.deepEqual(
      bundled.files.filter((f) => f.startsWith("cli/")),
      ["cli/README.md", "cli/bin.js", "cli/package.json"],
    )
    const pkg = json(readFileSync(join(dir, "package.json"), "utf8"))
    const project = json(readFileSync(join(AUTH, "package.json"), "utf8"))
    assert.deepEqual(pkg, {
      name: BIN,
      version: project.version,
      description: "Command-line client for http://127.0.0.1:3100/mcp",
      type: "module",
      bin: { [BIN]: "./bin.js" },
      files: ["bin.js"],
      engines: { node: ">=22", bun: ">=1.4" },
    })
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      assert.equal((pkg as Record<string, unknown>)[field], undefined, field)
    }
    const code = readFileSync(join(dir, "bin.js"), "utf8")
    assert.ok(code.startsWith("#!/usr/bin/env node\n"))
    assert.equal(statSync(join(dir, "bin.js")).mode & 0o111, 0o111)
    assert.match(readFileSync(join(dir, "README.md"), "utf8"), /MYAPP_TOKEN/)
    assert.deepEqual(bundled.cli && { ...bundled.cli, dir: undefined, size: undefined }, {
      dir: undefined,
      size: undefined,
      bin: BIN,
      packageName: BIN,
      version: project.version,
      form: "bundled",
      files: ["bin.js", "README.md", "package.json"],
    })
  })

  test("번들에 MCP 서버 SDK · Zod · 핸들러 · 서버 코드 없음, import = Node 내장만", () => {
    for (const [form, dir] of forms()) {
      const code = readFileSync(join(dir, "bin.js"), "utf8")
      for (const needle of [
        "@modelcontextprotocol/server",
        "McpServer",
        "ZodError",
        "$ZodType",
        "createMcpHttpHandler",
        "dispatcherTools",
        "startFromBuild",
        "buildProject",
        "loadRegistry",
        "loadConfig",
        "notes.remove",
        "createNotesStore",
        "verifyToken",
      ]) {
        assert.ok(!code.includes(needle), `${form}: ${needle}`)
      }
      const imports = [...code.matchAll(/^import .* from "([^"]+)";?$/gm)].map((m) => m[1]!)
      assert.ok(imports.length > 0)
      for (const spec of imports) assert.match(spec, /^node:/, `${form}: ${spec}`)
      assert.doesNotMatch(code, /\bimport\(/, `${form}: dynamic import`)
    }
    // 번들 형태만 manifest (설명 · 입력 스키마) 를 담는다
    assert.ok(readFileSync(join(bundledDir(), "bin.js"), "utf8").includes("Delete a note"))
    assert.ok(!readFileSync(join(universalDir, "bin.js"), "utf8").includes("Delete a note"))
  })

  test("--version · __mext_inspect (manifestHash · 형태)", async () => {
    const version = json(readFileSync(join(AUTH, "package.json"), "utf8")).version
    for (const [form, dir] of forms()) {
      for (const flag of ["--version", "-v"]) {
        const r = await customer(dir, [flag])
        assert.deepEqual(r, { code: 0, stdout: `${version}\n`, stderr: "" }, form)
      }
      const inspect = json((await customer(dir, ["__mext_inspect"])).stdout)
      assert.equal(inspect.manifestHash, bundled.manifest.manifestHash)
      assert.equal(inspect.form, form)
      assert.equal(inspect.url, server.url)
    }
  })
})

describe("원격 실행 = mext run --url", () => {
  test("--json 결과 · exit code (<BIN>_TOKEN)", async () => {
    const cases: [string[], string | undefined][] = [
      [["whoami"], writer],
      [["whoami"], undefined],
      [["notes", "list"], reader],
      [["notes", "list", "--owner", "demo-user"], reader],
      [["notes", "delete", "n1", "--yes"], writer],
    ]
    for (const [argv, token] of cases) {
      const expected = await mextRemote([...argv, "--json"], token)
      assert.equal(expected.code, 0, expected.stderr)
      for (const [form, dir] of forms()) {
        const r = await customer(dir, [...argv, "--json"], token === undefined ? {} : { MYAPP_TOKEN: token })
        assert.deepEqual(r, expected, `${form}: ${argv.join(" ")}`)
      }
    }
    // 사람용 출력도 같다
    for (const [form, dir] of forms()) {
      const r = await customer(dir, ["notes", "list"], { MYAPP_TOKEN: reader })
      assert.deepEqual(r, await mextRemote(["notes", "list"], reader), form)
    }
  })

  test("오류: UNKNOWN_COMMAND · INVALID_ARGUMENT · PERMISSION_DENIED · INPUT_UNAVAILABLE = 같은 본문 · exit code", async () => {
    const cases: [string[], string | undefined][] = [
      [["notes", "lst", "--json"], writer],
      [["nots", "list", "--json"], writer],
      [["notes", "--json"], writer],
      [["notes", "delete", "--json"], writer],
      [["notes", "delete", "n1", "--bogus", "--json"], writer],
      [["notes", "delete", "n1", "--json"], writer],
      [["notes", "delete", "n1", "--yes", "--json"], reader],
      [["notes", "list", "--json"], undefined],
    ]
    for (const [argv, token] of cases) {
      const expected = await mextRemote(argv, token)
      assert.notEqual(expected.code, 0)
      for (const [form, dir] of forms()) {
        const r = await customer(dir, argv, token === undefined ? {} : { MYAPP_TOKEN: token })
        assert.deepEqual(r, expected, `${form}: ${argv.join(" ")}`)
      }
    }
    // 사람용 오류 = prog 만 다르다
    const prog = `mext run --url ${server.url}`
    for (const argv of [["notes", "lst"], ["notes"]]) {
      const expected = await mextRemote(argv, writer)
      for (const [form, dir] of forms()) {
        const r = await customer(dir, argv, { MYAPP_TOKEN: writer })
        assert.equal(r.code, expected.code, form)
        assert.equal(r.stderr, expected.stderr.replaceAll(prog, BIN), `${form}: ${argv.join(" ")}`)
      }
    }
  })

  test("토큰 없음 · 잘못된 토큰 = <bin> login 안내 · exit 77", async () => {
    for (const [form, dir] of forms()) {
      const anonymous = await customer(dir, ["notes", "delete", "n1", "--yes"])
      assert.equal(anonymous.code, 77, form)
      assert.ok(anonymous.stderr.endsWith(`Run "${BIN} login" to log in.\n`), anonymous.stderr)

      const bad = await customer(dir, ["whoami", "--json"], { MYAPP_TOKEN: "not-a-token" })
      assert.equal(bad.code, 77, form)
      const error = json(bad.stderr)
      assert.deepEqual([error.code, error.reason, error.login], ["UNAUTHENTICATED", "invalid_token", `${BIN} login`])
      assert.match(error.message, /MYAPP_TOKEN was rejected\.$/)
      const human = await customer(dir, ["whoami"], { MYAPP_TOKEN: "not-a-token" })
      assert.equal(human.code, 77)
      assert.ok(human.stderr.endsWith(`Run "${BIN} login" to log in.\n`), human.stderr)
    }
  })

  test("login --with-token → 저장 토큰 (bin 별 위치) 으로 실행 → logout", async () => {
    for (const [form, dir] of forms()) {
      const login = await customer(dir, ["login", "--with-token", "--json"], {}, `${writer}\n`)
      assert.equal(login.code, 0, login.stderr)
      assert.deepEqual(json(login.stdout), { url: server.url, storage: credentials, flow: "token" })
      assert.ok(existsSync(credentials))
      const stored = await customer(dir, ["whoami", "--json"])
      assert.deepEqual(json(stored.stdout), { id: "alice", kind: "token", scopes: ["notes:read", "notes:write"] }, form)
      // <BIN>_TOKEN 이 저장 토큰보다 우선
      assert.equal(json((await customer(dir, ["whoami", "--json"], { MYAPP_TOKEN: reader })).stdout).id, "bob")
      // mext 의 자격 증명 (MEXT_*) 과 분리
      assert.equal(json((await mextRemote(["whoami", "--json"])).stdout).kind, "anonymous")

      const logout = await customer(dir, ["logout", "--json"])
      assert.equal(logout.code, 0, logout.stderr)
      assert.equal(json(logout.stdout).loggedIn, true)
      assert.equal(json((await customer(dir, ["whoami", "--json"])).stdout).kind, "anonymous", form)
    }
  })

  test("연결 실패 = REMOTE_ERROR exit 1 · 잘못된 <BIN>_URL = exit 2", async () => {
    for (const [form, dir] of forms()) {
      const r = await customer(dir, ["whoami", "--json"], { MYAPP_URL: DOWN_URL })
      assert.equal(r.code, 1, form)
      assert.equal(json(r.stderr).code, "REMOTE_ERROR")
      const bad = await customer(dir, ["whoami"], { MYAPP_URL: "ftp://x" })
      assert.deepEqual(bad, { code: 2, stdout: "", stderr: 'error: MYAPP_URL must be an http(s) URL (got "ftp://x")\n' })
    }
  })
})

describe("help", () => {
  const targets: [string[], string][] = [
    [["help"], ""],
    [["--help"], ""],
    [["help", "notes"], "notes"],
    [["notes", "--help"], "notes"],
    [["notes", "delete", "--help"], "notes.delete"],
    [["help", "notes", "list"], "notes.list"],
    [["whoami", "-h"], "whoami"],
  ]

  test("범용 형태 help = 서버 help (mext run --url 과 같은 텍스트, prog = bin) = 번들 형태 help", async () => {
    const prog = `mext run --url ${server.url}`
    for (const [argv, target] of targets) {
      const expected = await mextRemote(argv)
      assert.equal(expected.code, 0, expected.stderr)
      let text = expected.stdout.replaceAll(prog, BIN)
      if (target === "") {
        assert.ok(!text.includes("CLI commands:"))
        text += "\nCLI commands:\n"
      }
      for (const [form, dir] of forms()) {
        const r = await customer(dir, argv)
        assert.equal(r.code, 0, r.stderr)
        if (target === "") {
          assert.ok(r.stdout.startsWith(text), `${form}: ${argv.join(" ")}\n${r.stdout}`)
          assert.match(r.stdout, /\n {2}login {8}Log in to /)
          assert.match(r.stdout, /\n {2}MYAPP_TOKEN {2}API token/)
        } else {
          assert.equal(r.stdout, text, `${form}: ${argv.join(" ")}`)
        }
        // --help --json = 서버 help 의 structuredContent
        const data = await customer(dir, [...argv, "--json"])
        assert.deepEqual(json(data.stdout), help(registry, target), `${form}: ${argv.join(" ")} --json`)
        assert.equal(data.stdout, (await mextRemote([...argv, "--json"])).stdout, `${form}: --json text`)
      }
    }
  })

  test("오프라인: 번들 형태 help = 내장 manifest (서버 없이 같은 출력), 범용 형태 = 연결 오류", async () => {
    for (const [argv] of targets) {
      const online = await customer(bundledDir(), argv)
      const offline = await customer(bundledDir(), argv, { MYAPP_URL: DOWN_URL })
      assert.equal(offline.code, 0, offline.stderr)
      assert.equal(offline.stdout, online.stdout.replaceAll(server.url, DOWN_URL), argv.join(" "))
    }
    // 오프라인에서도 로컬 파싱 오류 = exit 2 (서버 요청 전)
    const unknown = await customer(bundledDir(), ["notes", "lst"], { MYAPP_URL: DOWN_URL })
    assert.equal(unknown.code, 2)
    assert.match(unknown.stderr, /^error: unknown command "notes lst"\nDid you mean: myapp notes list\?/)
    const universal = await customer(universalDir, ["help", "--json"], { MYAPP_URL: DOWN_URL })
    assert.equal(universal.code, 1)
    assert.equal(json(universal.stderr).code, "REMOTE_ERROR")
  })

  test("mcp install = MCP 클라이언트 등록 안내 (stdio 없음, URL = 실행 시 URL)", async () => {
    for (const [form, dir] of forms()) {
      const r = await customer(dir, ["mcp", "install"])
      assert.deepEqual(
        r,
        { code: 0, stdout: `${mcpInstallText({ name: BIN, url: server.url, stdioCommand: false, auth: true })}\n`, stderr: "" },
        form,
      )
      assert.match(r.stdout, new RegExp(`claude mcp add --transport http myapp ${server.url.replace(/[.]/g, "\\.")}\\n`))
      assert.equal((await customer(dir, ["mcp"])).code, 2)
      assert.equal((await customer(dir, ["mcp", "install", "--help"])).code, 0)
    }
  })
})

describe("내장 manifest help = 서버 help (manifestHelp)", () => {
  test("examples · fixtures 의 모든 대상 (네임스페이스 · 명령어 · 별칭) · 모르는 대상의 UNKNOWN_COMMAND", async () => {
    for (const dir of [
      join(root, "examples/02-namespaces/commands"),
      join(AUTH, "commands"),
      join(import.meta.dirname, "fixtures/cli/basic/commands"),
    ]) {
      const reg = await loadRegistry(dir)
      const manifest = clientManifest(buildManifest(reg))
      const targets = [
        ...reg.namespaces.keys(),
        ...[...reg.commands.values()].flatMap((e) => [e.id, ...e.aliases]),
      ]
      for (const target of targets) {
        assert.deepEqual(manifestHelp(manifest, target), help(reg, target), `${dir}: "${target}"`)
        assert.equal(JSON.stringify(manifestHelp(manifest, target)), JSON.stringify(help(reg, target)), `key order "${target}"`)
      }
      for (const target of ["nope", "users.gett", "notes.lst", "a.b.c"]) {
        const server = errorOf(() => help(reg, target))
        const local = errorOf(() => manifestHelp(manifest, target))
        assert.deepEqual(local, server, target)
      }
    }
  })
})

describe("설정 검증", () => {
  test("cli: bin kebab-case · url http(s) · 모르는 키 · 타입", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mext-cli-config-"))
    try {
      const cases: [unknown, RegExp][] = [
        [{ bin: "My App", url: "https://x.test/mcp" }, /cli\.bin must be a kebab-case name/],
        [{ bin: "myapp", url: "ftp://x.test" }, /cli\.url must be an http\(s\) URL/],
        [{ bin: "myapp" }, /cli\.url/],
        [{ bin: "myapp", url: "https://x.test/mcp", extra: 1 }, /unknown cli key: extra/],
        [{ bin: "myapp", url: "https://x.test/mcp", manifest: "yes" }, /cli\.manifest must be a boolean/],
        [{ bin: "myapp", url: "https://x.test/mcp", packageName: "Bad Name" }, /cli\.packageName/],
        [{ bin: "myapp", url: "https://x.test/mcp", version: "" }, /cli\.version/],
        ["myapp", /cli must be an object/],
      ]
      for (const [i, [cli, message]] of cases.entries()) {
        const sub = join(dir, String(i))
        mkdirSync(sub)
        writeFileSync(join(sub, "mext.config.ts"), `export default ${JSON.stringify({ cli })}\n`)
        await assert.rejects(loadConfig(sub), (e: Error) => e instanceof TypeError && message.test(e.message), JSON.stringify(cli))
      }
      const ok = join(dir, "ok")
      mkdirSync(ok)
      const cli = { bin: "my-app", url: "https://api.example.com/mcp", packageName: "@example/my-app-cli", version: "1.2.0", manifest: false }
      writeFileSync(join(ok, "mext.config.ts"), `export default ${JSON.stringify({ cli })}\n`)
      assert.deepEqual((await loadConfig(ok)).cli, cli)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("tools: execute · split · command 외 = 설정 오류", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mext-tools-config-"))
    try {
      const bad = join(dir, "bad")
      mkdirSync(bad)
      writeFileSync(join(bad, "mext.config.ts"), `export default ${JSON.stringify({ tools: "tool" })}\n`)
      await assert.rejects(loadConfig(bad), /tools must be "execute", "split" or "command"/)
      const ok = join(dir, "ok")
      mkdirSync(ok)
      writeFileSync(join(ok, "mext.config.ts"), `export default ${JSON.stringify({ tools: "command" })}\n`)
      assert.equal((await loadConfig(ok)).tools, "command")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("secret: 32바이트 미만 · 문자열 아님 = 설정 오류", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mext-secret-config-"))
    try {
      for (const [i, secret] of ["short", 42].entries()) {
        const sub = join(dir, String(i))
        mkdirSync(sub)
        writeFileSync(join(sub, "mext.config.ts"), `export default ${JSON.stringify({ secret })}\n`)
        await assert.rejects(loadConfig(sub), /secret must be a string of at least 32 bytes/)
      }
      const ok = join(dir, "ok")
      mkdirSync(ok)
      writeFileSync(join(ok, "mext.config.ts"), `export default ${JSON.stringify({ secret: "x".repeat(32) })}\n`)
      assert.equal((await loadConfig(ok)).secret, "x".repeat(32))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("루트 세그먼트 login · logout · mcp = RESERVED_ID (cli 설정이 있을 때만)", () => {
    const command = defineCommand({ description: "x", input: z.object({}), readOnly: true, execute: () => null })
    const reg = createRegistry({
      commands: [
        { id: "login", command },
        { id: "mcp.tools", command },
        { id: "users.logout", command },
        { id: "whoami", command },
      ],
    })
    const issues = customerCliIssues({ bin: BIN, url: "https://x.test/mcp" }, reg)
    assert.deepEqual(
      issues.map((i) => [i.code, i.id]),
      [
        ["RESERVED_ID", "login"],
        ["RESERVED_ID", "mcp"],
      ],
    )
    assert.deepEqual(customerCliIssues(undefined, reg), [])
  })
})

function errorOf(fn: () => unknown): unknown {
  try {
    fn()
  } catch (error) {
    if (isMextError(error)) return error.toJSON()
    throw error
  }
  throw new Error("expected an error")
}
