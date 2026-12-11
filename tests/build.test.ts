import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, sep } from "node:path"
import { Readable } from "node:stream"
import { pathToFileURL } from "node:url"
import {
  buildProject,
  generateManifest,
  handlerJs,
  isCommand,
  manifestHash,
  MextBuildError,
  mextVersion,
  RolldownUnavailableError,
  runBuild,
  runCli,
  SERVER_JS,
  type BuildManifest,
  type CliIo,
} from "@obov/mext"

// mext build: examples 01 ~ 04 · fixtures/build → .mext/ 레이아웃 · manifest · 일괄 검증 오류 · rolldown 없음 안내

const root = join(import.meta.dirname, "..")
const example = (name: string): string => join(root, "examples", name)
const OK = join(import.meta.dirname, "fixtures/build/ok")
const BAD = join(import.meta.dirname, "fixtures/build/bad")
const EXAMPLES = ["01-minimal", "02-namespaces", "03-auth-confirm", "04-long-running"]

/** outDir 아래 파일 (posix, 정렬) */
function listFiles(dir: string): string[] {
  const out: string[] = []
  const visit = (abs: string): void => {
    for (const name of readdirSync(abs)) {
      const child = join(abs, name)
      if (statSync(child).isDirectory()) visit(child)
      else out.push(relative(dir, child).split(sep).join("/"))
    }
  }
  visit(dir)
  return out.sort()
}

const readJson = (file: string): any => JSON.parse(readFileSync(file, "utf8"))

interface Run {
  code: number
  stdout: string
  stderr: string
}

/** runCli (기본) 또는 주입한 실행기를 메모리 io 로 */
async function mext(cwd: string, argv: string[], runner: (io: CliIo) => Promise<number> = (io) => runCli(argv, io)): Promise<Run> {
  let stdout = ""
  let stderr = ""
  const code = await runner({
    cwd,
    isTTY: false,
    env: {},
    stdin: Readable.from([]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  })
  return { code, stdout, stderr }
}

/** Node 가 rolldown 을 찾지 못할 때와 같은 오류 */
async function missingRolldown(): Promise<never> {
  const error = new Error("Cannot find package 'rolldown' imported from /project/node_modules/@obov/mext/dist/build.js") as Error & {
    code: string
  }
  error.code = "ERR_MODULE_NOT_FOUND"
  throw error
}

/* ---------------------------------------------------------------- examples 01 ~ 04 → 임시 outDir */

describe("examples 01 ~ 04 build", () => {
  let tmp: string
  before(() => {
    tmp = mkdtempSync(join(tmpdir(), "mext-build-"))
    // 산출물의 패키지 import (@obov/mext · zod) 가 저장소 node_modules 로 해석되게
    symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
  })
  after(() => rmSync(tmp, { recursive: true, force: true }))

  for (const name of EXAMPLES) {
    test(`${name}: .mext 레이아웃 · manifest commands = generateManifest (+ module)`, async () => {
      const outDir = join(tmp, name, ".mext")
      const result = await buildProject({ cwd: example(name), outDir })
      const expected = await generateManifest(join(example(name), "commands"))
      const manifest: BuildManifest = readJson(join(outDir, "manifest.json"))
      assert.deepEqual(result.manifest, manifest)

      // 레이아웃
      const files = listFiles(outDir)
      assert.deepEqual(result.files, files)
      const modules = expected.commands.map((c) => `commands/${c.file!.replace(/\.ts$/, ".js")}`)
      const hasConfig = existsSync(join(example(name), "mext.config.ts"))
      for (const f of ["manifest.json", "server.js", "handler.js", "package.json", ...modules, ...(hasConfig ? ["config.js"] : [])]) {
        assert.ok(files.includes(f), `${f} in ${files.join(", ")}`)
        if (f.endsWith(".js") && f !== "server.js" && f !== "handler.js") assert.ok(files.includes(`${f}.map`), `${f}.map`)
      }
      assert.equal(files.includes("config.js"), hasConfig)
      // instrumentation.ts = 04 만
      const hasInstrumentation = existsSync(join(example(name), "instrumentation.ts"))
      assert.equal(hasInstrumentation, name === "04-long-running")
      assert.equal(files.includes("instrumentation.js"), hasInstrumentation)
      assert.equal(manifest.instrumentation, hasInstrumentation ? "instrumentation.js" : undefined)
      // 소스 · 생성 파일 외 = chunks/ 아래만 (+ cli 설정이 있으면 cli/, tests/customer-cli.test.ts)
      const generated = ["manifest.json", "server.js", "handler.js", "package.json", "config.js", "instrumentation.js", ...modules]
      const other = files.filter((f) => !f.endsWith(".map") && !generated.includes(f))
      const cliFiles = result.cli ? ["cli/README.md", "cli/bin.js", "cli/package.json"] : []
      assert.equal(result.cli !== undefined, name === "03-auth-confirm")
      assert.deepEqual(other.filter((f) => f.startsWith("cli/")), cliFiles)
      assert.ok(other.every((f) => f.startsWith("chunks/") || f.startsWith("cli/")), other.join(", "))
      assert.ok(!files.some((f) => f.endsWith(".ts")))

      // manifest
      assert.equal(manifest.schemaVersion, expected.schemaVersion)
      assert.equal(manifest.mextVersion, mextVersion())
      assert.match(manifest.buildId, /^[0-9a-f]{16}$/)
      assert.equal(manifest.manifestHash, manifestHash(expected.commands))
      assert.equal(manifest.tools, "execute")
      assert.equal(manifest.config, hasConfig ? "config.js" : undefined)
      assert.equal(manifest.description, expected.description)
      assert.deepEqual(manifest.namespaces, expected.namespaces)
      assert.deepEqual(
        manifest.commands.map(({ module: _module, ...rest }) => rest),
        expected.commands,
      )
      assert.deepEqual(
        manifest.commands.map((c) => c.module),
        modules,
      )

      // 생성 파일
      assert.equal(readFileSync(join(outDir, "server.js"), "utf8"), SERVER_JS)
      assert.equal(readFileSync(join(outDir, "handler.js"), "utf8"), handlerJs(manifest, listFiles(outDir)))
      assert.deepEqual(readJson(join(outDir, "package.json")), { type: "module" })

      // 명령어 모듈 = 도입 프로젝트 소스와 같은 계약 (default export = defineCommand 결과, 패키지 import 는 외부)
      for (const c of manifest.commands) {
        const code = readFileSync(join(outDir, c.module), "utf8")
        assert.match(code, /from "@obov\/mext"/)
        const mod = (await import(pathToFileURL(join(outDir, c.module)).href)) as { default: unknown }
        assert.ok(isCommand(mod.default), c.module)
      }
    })
  }

  test("10-apps: handler.js 모듈 표의 ui 항목 = 짝 텍스트 모듈 (.html.js · .html.map.js), 내용 = .html · .html.map 바이트 (§10.1)", async () => {
    const outDir = join(tmp, "10-apps", ".mext")
    const result = await buildProject({ cwd: example("10-apps"), outDir })
    const files = listFiles(outDir)
    const ui = files.filter((f) => f.startsWith("ui/") && (f.endsWith(".html") || f.endsWith(".html.map")))
    // 화면마다 HTML · 소스맵 (feedback.view 설정)
    assert.deepEqual(ui, result.manifest.commands.flatMap((c) => (c.ui?.file ? [c.ui.file, `${c.ui.file}.map`] : [])).sort())
    const source = readFileSync(join(outDir, "handler.js"), "utf8")
    assert.equal(source, handlerJs(result.manifest, files))
    for (const f of ui) {
      assert.ok(files.includes(`${f}.js`), `${f}.js`)
      const mod = (await import(pathToFileURL(join(outDir, `${f}.js`)).href)) as { default: string }
      assert.equal(mod.default, readFileSync(join(outDir, f), "utf8"), f)
      assert.ok(source.includes(`    ${JSON.stringify(f)}: () => import(${JSON.stringify(`./${f}.js`)}),\n`), f)
    }
    // 짝 모듈이 없는 files = ui 항목 없음 (폴더 URL 기준 파일 읽기)
    assert.doesNotMatch(handlerJs(result.manifest, files.filter((f) => !/\.html(\.map)?\.js$/.test(f))), /"ui\//)
    assert.doesNotMatch(handlerJs(result.manifest), /"ui\//)
  })

  test("02-namespaces: 공유 모듈 (data.ts) = chunks/ 하나 · users/index.ts → commands/users/index.js", async () => {
    const outDir = join(tmp, "02-again", ".mext")
    const result = await buildProject({ cwd: example("02-namespaces"), outDir })
    const chunks = result.files.filter((f) => f.startsWith("chunks/") && f.endsWith(".js"))
    assert.equal(chunks.length, 1, chunks.join(", "))
    assert.match(chunks[0]!, /^chunks\/data-[\w-]+\.js$/)
    assert.equal(result.manifest.commands.find((c) => c.id === "users")?.module, "commands/users/index.js")
  })

  test("buildId · manifestHash: 같은 입력 = 같은 값 (다른 outDir)", async () => {
    const a = await buildProject({ cwd: example("01-minimal"), outDir: join(tmp, "01-a", ".mext") })
    const b = await buildProject({ cwd: example("01-minimal"), outDir: join(tmp, "01-b", ".mext") })
    assert.equal(a.manifest.buildId, b.manifest.buildId)
    assert.equal(a.manifest.manifestHash, b.manifest.manifestHash)
    const c = await buildProject({ cwd: example("02-namespaces"), outDir: join(tmp, "02-c", ".mext") })
    assert.notEqual(a.manifest.buildId, c.manifest.buildId)
    assert.notEqual(a.manifest.manifestHash, c.manifest.manifestHash)
  })
})

/* ---------------------------------------------------------------- manifestHash */

test("manifestHash: ID · 별칭 · positional · 입력 스키마 · 안전성만. 설명 · examples · 순서 무관", async () => {
  const { commands } = await generateManifest(join(example("02-namespaces"), "commands"))
  const hash = manifestHash(commands)
  assert.match(hash, /^[0-9a-f]{64}$/)
  assert.equal(manifestHash([...commands].reverse()), hash)
  const docOnly = commands.map((c) => ({ ...c, description: `${c.description}!`, examples: [], file: "x.ts" }))
  assert.equal(manifestHash(docOnly), hash)
  const changes = [
    (c: (typeof commands)[number]) => ({ ...c, readOnly: !c.readOnly }),
    (c: (typeof commands)[number]) => ({ ...c, scopes: [...c.scopes, "x:y"] }),
    (c: (typeof commands)[number]) => ({ ...c, destructive: !c.destructive }),
    (c: (typeof commands)[number]) => ({ ...c, requiresConfirmation: !c.requiresConfirmation }),
    (c: (typeof commands)[number]) => ({ ...c, inputSchema: { ...c.inputSchema, required: ["zzz"] } }),
    (c: (typeof commands)[number]) => ({ ...c, id: `${c.id}-x` }),
  ]
  for (const change of changes) assert.notEqual(manifestHash([change(commands[0]!), ...commands.slice(1)]), hash)
  // 키 순서 무관 (정규화 JSON)
  const reordered = commands.map((c) => Object.fromEntries(Object.entries(c).reverse()) as typeof c)
  assert.equal(manifestHash(reordered), hash)
})

/* ---------------------------------------------------------------- mext build (CLI) · fixtures/build/ok */

describe("mext build (fixtures/build/ok)", () => {
  const outDir = join(OK, ".mext")
  let run: Run
  before(async () => {
    rmSync(outDir, { recursive: true, force: true })
    // 이전 빌드 잔여물은 지우고 dev/ (mext dev 산출 · 잠금) 는 남긴다
    mkdirSync(join(outDir, "dev"), { recursive: true })
    writeFileSync(join(outDir, "dev", "lock"), "{}")
    writeFileSync(join(outDir, "stale.js"), "")
    run = await mext(OK, ["build"])
  })
  after(() => rmSync(outDir, { recursive: true, force: true }))

  test("성공: exit 0 · stdout = 요약 + 명령어 표 (ID · 안전성 · scopes)", () => {
    assert.equal(run.code, 0, run.stderr)
    const manifest: BuildManifest = readJson(join(outDir, "manifest.json"))
    const lines = run.stdout.split("\n")
    assert.equal(lines[0], `Built .mext/ (4 commands, buildId ${manifest.buildId})`)
    const rows = lines.filter((l) => l.startsWith("  ")).map((l) => l.trim().split(/\s{2,}/))
    assert.deepEqual(rows, [
      ["Command", "Safety", "Scopes"],
      ["ping", "readOnly", "-"],
      ["tasks", "readOnly", "-"],
      ["tasks.add", "write", "tasks:write"],
      ["tasks.remove", "destructive · confirm", "tasks:write"],
    ])
    assert.ok(run.stdout.includes(`Start: ${process.versions.bun === undefined ? "node" : "bun"} .mext/server.js [--stdio]`), run.stdout)
  })

  test("package.json dependencies 에 없는 외부 패키지 = 경고 (stderr), 내장 모듈 · 선언된 패키지는 경고 없음", () => {
    const warnings = run.stderr.split("\n").filter((l) => l.startsWith("warning:"))
    assert.equal(warnings.length, 1, run.stderr)
    assert.match(warnings[0]!, /"zod" is not in package\.json dependencies \(imported by commands\/[\w/]+\.ts\)/)
  })

  test("config.js · instrumentation.js · chunks/ (공유 lib) · commands/tasks/index.js · dev/ 보존 · 잔여물 삭제", () => {
    const files = listFiles(outDir)
    for (const f of ["config.js", "instrumentation.js", "commands/ping.js", "commands/tasks/index.js", "commands/tasks/add.js", "commands/tasks/remove.js", "dev/lock"]) {
      assert.ok(files.includes(f), `${f} in ${files.join(", ")}`)
    }
    assert.ok(files.some((f) => /^chunks\/format-[\w-]+\.js$/.test(f)), files.join(", "))
    assert.ok(!files.includes("stale.js"))
    const manifest: BuildManifest = readJson(join(outDir, "manifest.json"))
    assert.equal(manifest.config, "config.js")
    assert.equal(manifest.instrumentation, "instrumentation.js")
    assert.equal(manifest.description, "Build fixture.")
    assert.deepEqual(manifest.commands.find((c) => c.id === "tasks.remove")?.aliases, ["tasks.rm"])
  })

  test("node .mext/server.js --stdio: config.js (localPrincipal) · 번들 명령어로 tools/call", async () => {
    const child = spawn(process.execPath, [...process.execArgv.filter((a) => a.startsWith("--conditions")), join(outDir, "server.js"), "--stdio"], {
      cwd: OK,
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c))
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c))
    const exited = new Promise<number | null>((resolve) => child.on("exit", resolve))
    const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} }
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: { command: "ping", args: { name: "mext" } }, _meta: meta } })}\n`,
    )
    const deadline = Date.now() + 10_000
    while (!stdout.includes("\n") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    child.stdin.end()
    assert.equal(await exited, 0, stderr)
    const response = JSON.parse(stdout.split("\n")[0]!)
    assert.deepEqual(response.result.structuredContent, { pong: "ping:mext", principal: "builder" })
  })
})

/* ---------------------------------------------------------------- 검증 오류 · rolldown 없음 */

test("오류 fixture: 파일 규칙 · import · Registry · 스키마 · CLI 변환 issue 전부 한 번에 · 산출물 없음", async () => {
  const outDir = join(BAD, ".mext")
  rmSync(outDir, { recursive: true, force: true })
  await assert.rejects(buildProject({ cwd: BAD }), (error: unknown) => {
    assert.ok(error instanceof MextBuildError, String(error))
    assert.deepEqual(
      error.issues.map((i) => `${i.code} ${i.file ?? ""}`).sort(),
      [
        "CLI_UNCONVERTIBLE store.ts",
        "DUPLICATE_ID orders/get.ts",
        "INVALID_COMMAND plain.ts",
        "INVALID_SEGMENT getUser.ts",
        "LOAD_FAILED broken.ts",
        "PATH_COLLISION users",
        "SCHEMA_UNREPRESENTABLE when.ts",
      ],
    )
    return true
  })
  assert.ok(!existsSync(outDir))

  const r = await mext(BAD, ["build"])
  assert.equal(r.code, 1)
  assert.equal(r.stdout, "")
  assert.match(r.stderr, /^error: mext build failed \(7 issues\)\n/)
  for (const code of ["CLI_UNCONVERTIBLE", "DUPLICATE_ID", "INVALID_COMMAND", "INVALID_SEGMENT", "LOAD_FAILED", "PATH_COLLISION", "SCHEMA_UNREPRESENTABLE"]) {
    assert.match(r.stderr, new RegExp(`\\n  ${code} `))
  }
  assert.match(r.stderr, /boom at import/)
  assert.ok(!existsSync(outDir))
})

test("rolldown 해석 실패 = 설치 안내 오류 (exit 1), 그 외 import 오류는 그대로", async () => {
  // 작업 트리에 이전 빌드 산출물이 있을 수 있다 (.mext/ 는 git 제외): 실패한 빌드가 건드리지 않았는지만 본다
  const manifest = join(example("01-minimal"), ".mext", "manifest.json")
  const before = existsSync(manifest) ? statSync(manifest).mtimeMs : undefined
  await assert.rejects(buildProject({ cwd: example("01-minimal"), importRolldown: missingRolldown }), (error: unknown) => {
    assert.ok(error instanceof RolldownUnavailableError, String(error))
    assert.equal(error.installCommand, "npm install --save-dev rolldown")
    assert.match(error.message, /requires rolldown .*Install it: npm install --save-dev rolldown/)
    return true
  })
  const r = await mext(example("01-minimal"), ["build"], (io) => runBuild([], io, { importRolldown: missingRolldown }))
  assert.equal(r.code, 1)
  assert.match(r.stderr, /^error: mext build requires rolldown .*npm install --save-dev rolldown\n$/)
  assert.equal(existsSync(manifest) ? statSync(manifest).mtimeMs : undefined, before)

  const other = new Error("native binding failed")
  await assert.rejects(buildProject({ cwd: example("01-minimal"), importRolldown: () => Promise.reject(other) }), (e) => e === other)
})

test("mext build: 알 수 없는 인자 = exit 2 · --help · mext help 에 build", async () => {
  const bad = await mext(OK, ["build", "--watch"])
  assert.equal(bad.code, 2)
  assert.match(bad.stderr, /unexpected argument "--watch"/)
  const help = await mext(OK, ["build", "--help"])
  assert.equal(help.code, 0)
  assert.match(help.stdout, /manifest\.json/)
  const root = await mext(OK, ["help"])
  assert.match(root.stdout, /\n {2}build {2,}Build \.mext\//)
})
