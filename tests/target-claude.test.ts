import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { z } from "zod"
import { buildProject, claudeTarget, defineFeature, featureCatalog, loadConfig, runBuild, type CliIo, type Feature, type PluginConfig } from "@obov/mext"
import { claudeToolFindings, claudeValidateItems } from "../packages/mext/src/targets/claude.ts"

// claude target (specs/extensions.md §5.2 · §3.3 com.anthropic): .claude-plugin/plugin.json · .mcp.json · skills/ · marketplace.json ·
// T2 검사 (INVALID_PLUGIN) · --target all · claude plugin validate (PATH 에 claude 가 있을 때)

const root = join(import.meta.dirname, "..")
const TODO = join(root, "examples/11-todo-app")
let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-target-claude-"))
  symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
})
after(() => rmSync(tmp, { recursive: true, force: true }))

const PKG = JSON.stringify({ name: "x", type: "module", dependencies: { "@obov/mext": "*", zod: "*" } })
const COMMAND = `import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand({ description: "b", input: z.object({}), execute: () => 1 })\n`
const skill = (name: string): string => `---\nname: ${name}\ndescription: Does ${name}\n---\nBody\n`

function writeProject(name: string, files: Record<string, string | Buffer>): string {
  const dir = join(tmp, name)
  mkdirSync(dir, { recursive: true })
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  return dir
}

// PNG 머리만 (icon 규칙은 머리의 형식 · 크기만 본다)
function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(b)
  b.write("IHDR", 12, "latin1")
  b.writeUInt32BE(width, 16)
  b.writeUInt32BE(height, 20)
  return b
}

const target = (cwd: string, plugin: PluginConfig, extra: readonly Feature[] = []) => claudeTarget({ cwd, plugin, catalog: featureCatalog(extra) })
const issuesOf = (bundle: { issues: { code: string; message: string }[] }) => bundle.issues.map((i) => [i.code, i.message])
const warningsOf = (bundle: { warnings: { code: string; message: string }[] }) => bundle.warnings.map((w) => [w.code, w.message])

async function cli(cwd: string, argv: string[], run: typeof runBuild = runBuild): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = ""
  let stderr = ""
  const io: CliIo = { cwd, isTTY: false, env: {}, stdin: Readable.from([]), stdout: { write: (s: string) => (stdout += s) }, stderr: { write: (s: string) => (stderr += s) } }
  const code = await run(argv, io)
  return { code, stdout, stderr }
}

describe("mext build --target claude", () => {
  test("examples/11-todo-app: .claude-plugin/plugin.json · marketplace.json · .mcp.json (http) · skills/. com.openai 선언은 들어가지 않는다", async () => {
    const outDir = join(tmp, "todo-out")
    const built = await buildProject({ cwd: TODO, outDir, target: "claude" })
    assert.deepEqual(built.files.filter((f) => f.startsWith("targets/")), [
      "targets/claude/.claude-plugin/marketplace.json",
      "targets/claude/.claude-plugin/plugin.json",
      "targets/claude/.mcp.json",
      "targets/claude/skills/todo-setup/SKILL.md",
      "targets/claude/skills/todo-triage/SKILL.md",
    ])
    const dir = join(outDir, "targets/claude")
    assert.equal(
      readFileSync(join(dir, ".claude-plugin/plugin.json"), "utf8"),
      `${JSON.stringify({ name: "todo", displayName: "Todo", version: "0.1.0", description: "Todo list with a view", author: { name: "mext examples" }, license: "MIT" }, null, 2)}\n`,
    )
    assert.deepEqual(JSON.parse(readFileSync(join(dir, ".claude-plugin/marketplace.json"), "utf8")), {
      name: "mext-todo",
      owner: { name: "mext examples" },
      description: "Todo list with a view",
      plugins: [{ name: "todo", source: "./" }],
    })
    assert.deepEqual(JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8")), { mcpServers: { todo: { type: "http", url: "http://127.0.0.1:3310/mcp" } } })
    for (const name of ["todo-setup", "todo-triage"]) {
      assert.equal(readFileSync(join(dir, `skills/${name}/SKILL.md`), "utf8"), readFileSync(join(TODO, `skills/${name}/SKILL.md`), "utf8"))
    }
    // mext dev 주소 (loopback http) = Claude Code 에서만 붙는다
    assert.deepEqual(
      built.warnings.filter((w) => w.code === "PLUGIN_TARGET").map((w) => w.message),
      [".mcp.json: todo url http://127.0.0.1:3310/mcp is loopback http: Chat and Cowork connect to connectors from Anthropic's servers, so only Claude Code reaches it (use the public https URL)"],
    )
    // openai 묶음이 없는 빌드 = entrypoint 표시 판정은 경고 (todo 예제는 title · icons 가 있어 없음)
    assert.deepEqual(built.warnings.filter((w) => w.code === "ENTRYPOINT_LABEL"), [])
    assert.deepEqual({ name: built.target?.name, skills: built.target?.skills, mcp: built.target?.mcp, targets: built.targets?.map((t) => t.target) }, {
      name: "todo",
      skills: ["todo-setup", "todo-triage"],
      mcp: true,
      targets: ["claude"],
    })
  })

  test("전체 필드: Claude Fields 표 순서 · icon 복사 · 서버 키 = mcp.name · https = 경고 없음 · 같은 입력 = 같은 바이트", async () => {
    const dir = writeProject("full", {
      "package.json": PKG,
      "mext.config.ts": `export default { mcp: { name: "srv" }, plugin: { name: "full", version: "2.0.0", description: "Full", author: { name: "A", url: "https://a.example" },
        homepage: "https://full.example.com", repository: "https://github.com/a/full", license: "MIT", keywords: ["k"], mcp: { url: "https://full.example.com/mcp" },
        extensions: {
          "com.openai": { interface: { displayName: "Full (ChatGPT)" } },
          "com.anthropic": { termsOfServiceUrl: "https://full.example.com/terms", privacyPolicyUrl: "https://full.example.com/privacy", supportUrl: "https://full.example.com/help",
            documentationUrl: "https://full.example.com/docs", icon: "./assets/icon.png", displayName: "Full", marketplace: { name: "full-plugins", description: "Full plugins" } } } } }\n`,
      "commands/a/b.ts": COMMAND,
      "assets/icon.png": png(512, 512),
      "skills/a-skill/SKILL.md": skill("a-skill"),
    })
    const r = await cli(dir, ["--target", "claude"])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stderr, "")
    assert.match(
      r.stdout,
      /\nPlugin \(claude\): \.mext\/targets\/claude\/ \(full@2\.0\.0, 1 skill, \.mcp\.json, marketplace\.json\)\nTry: claude --plugin-dir \.mext\/targets\/claude · claude plugin validate \.mext\/targets\/claude\/\.claude-plugin\/plugin\.json · claude plugin marketplace add \.\/\.mext\/targets\/claude\n$/,
    )
    const out = join(dir, ".mext/targets/claude")
    const manifest = JSON.parse(readFileSync(join(out, ".claude-plugin/plugin.json"), "utf8")) as Record<string, unknown>
    assert.deepEqual(Object.keys(manifest), [
      "name",
      "displayName",
      "version",
      "description",
      "author",
      "homepage",
      "repository",
      "license",
      "keywords",
      "icon",
      "documentationUrl",
      "supportUrl",
      "privacyPolicyUrl",
      "termsOfServiceUrl",
    ])
    assert.equal(manifest.displayName, "Full")
    // icon = 디렉터리 권장 위치 .claude-plugin/icon.png (원본 경로에는 없다, specs/extensions.md §3.3)
    assert.equal(manifest.icon, "./.claude-plugin/icon.png")
    assert.deepEqual(readFileSync(join(out, ".claude-plugin/icon.png")), png(512, 512))
    assert.equal(existsSync(join(out, "assets")), false)
    assert.deepEqual(JSON.parse(readFileSync(join(out, ".claude-plugin/marketplace.json"), "utf8")), {
      name: "full-plugins",
      owner: { name: "A", url: "https://a.example" },
      description: "Full plugins",
      plugins: [{ name: "full", source: "./" }],
    })
    assert.deepEqual(Object.keys((JSON.parse(readFileSync(join(out, ".mcp.json"), "utf8")) as { mcpServers: object }).mcpServers), ["srv"])
    // 만들지 않는 것: bin/ · Agent Plugins plugin.json · mcp.json
    assert.equal(existsSync(join(out, "bin")) || existsSync(join(out, "plugin.json")) || existsSync(join(out, "mcp.json")), false)

    const plugin = (await loadConfig(dir)).plugin!
    const one = target(dir, plugin)
    const two = target(dir, plugin)
    assert.deepEqual([...one.files.keys()], [".claude-plugin/icon.png", ".claude-plugin/marketplace.json", ".claude-plugin/plugin.json", ".mcp.json", "skills/a-skill/SKILL.md"])
    assert.deepEqual([...one.files].map(([k, v]) => [k, Buffer.from(v).toString("hex")]), [...two.files].map(([k, v]) => [k, Buffer.from(v).toString("hex")]))
  })

  test("INVALID_PLUGIN: 예약 이름 · author.name 없음 · homepage · marketplace owner 없음 · 공통 키 · 표 밖 키 · bin/ · 없는 경로", () => {
    const dir = writeProject("invalid", { "assets/icon.png": png(512, 512) })
    assert.deepEqual(issuesOf(target(dir, { name: "claude-tools" })), [["INVALID_PLUGIN", '.claude-plugin/plugin.json: name "claude-tools" is reserved: it passes as one of Anthropic\'s own (starts with claude-)']])
    assert.deepEqual(issuesOf(target(dir, { name: "anthropic" })), [["INVALID_PLUGIN", '.claude-plugin/plugin.json: name "anthropic" is reserved: it passes as one of Anthropic\'s own (is anthropic)']])
    assert.deepEqual(issuesOf(target(dir, { name: "my.official-claude" })), [
      ["INVALID_PLUGIN", '.claude-plugin/plugin.json: name "my.official-claude" is reserved: it passes as one of Anthropic\'s own (puts official beside claude or anthropic)'],
    ])
    assert.deepEqual(issuesOf(target(dir, { name: "p", author: { email: "a@example.com" }, homepage: "docs" })), [
      ["INVALID_PLUGIN", ".claude-plugin/plugin.json: homepage must be a URL"],
      ["INVALID_PLUGIN", ".claude-plugin/plugin.json: author.name is required (Claude plugin author = { name, email?, url? })"],
    ])
    // owner 기본 = plugin.author. 둘 다 없음 = 오류 · description 없음 = 경고
    const noOwner = target(dir, { name: "p", extensions: { "com.anthropic": { marketplace: { name: "p-plugins" } } } })
    assert.deepEqual(issuesOf(noOwner), [
      ["INVALID_PLUGIN", '.claude-plugin/marketplace.json: owner.name is required (set extensions["com.anthropic"].marketplace.owner or plugin.author.name)'],
    ])
    assert.deepEqual(warningsOf(noOwner), [["PLUGIN_TARGET", ".claude-plugin/marketplace.json: no description (set marketplace.description or plugin.description; claude plugin validate warns)"]])

    // 프로젝트 기능 (target claude): 공통 키 · 표 밖 키 · bin/ 파일 · 없는 경로 · 다른 항목 이름의 marketplace.json
    const rogue = defineFeature({
      id: "com.example/rogue",
      scope: "plugin",
      status: "vendor",
      declare: z.literal(true),
      emit: {
        "com.example": {
          target: "claude",
          plugin: () => ({
            manifest: { version: "9", interface: {}, outputStyles: "./styles/" },
            files: { "./bin/tool": "#!/bin/sh\n", "./.claude-plugin/marketplace.json": JSON.stringify({ name: "x", owner: { name: "o" }, description: "d", plugins: [{ name: "other", source: "." }] }) },
          }),
        },
      },
    })
    assert.deepEqual(issuesOf(target(dir, { name: "p", extensions: { "com.example": { rogue: true } } }, [rogue])), [
      ["INVALID_PLUGIN", ".claude-plugin/plugin.json: version comes from plugin.version in mext.config.ts (a feature cannot set it)"],
      ["INVALID_PLUGIN", ".claude-plugin/plugin.json: unknown top-level key interface (Claude Code drops it)"],
      ["INVALID_PLUGIN", ".claude-plugin/plugin.json: outputStyles points to ./styles/, which is not in the bundle"],
      ["INVALID_PLUGIN", '.claude-plugin/marketplace.json: plugins[0].name "other" must equal plugin.json name "p"'],
      ["INVALID_PLUGIN", '.claude-plugin/marketplace.json: plugins[0].source must be "./" (the plugin root is the marketplace root)'],
      ["INVALID_PLUGIN", "bin/tool: a top-level bin/ directory stops Chat and Cowork from installing the plugin"],
    ])
    // 예약 파일 = target 이 만든다
    const reserved = defineFeature({
      id: "com.example/reserved",
      scope: "plugin",
      status: "vendor",
      declare: z.literal(true),
      emit: { "com.example": { target: "claude", plugin: () => ({ files: { "./.mcp.json": "{}" } }) } },
    })
    assert.deepEqual(issuesOf(target(dir, { name: "p", extensions: { "com.example": { reserved: true } } }, [reserved])), [
      ["INVALID_PLUGIN", "com.example/reserved: file ./.mcp.json is generated by the target"],
    ])
  })

  test("경고: Anthropic 단어 이름 · icon 디렉터리 규칙 (svg · 크기). 정상 icon = 경고 없음", () => {
    const dir = writeProject("warn", { "assets/icon.svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"/>', "assets/small.png": png(256, 256), "assets/ok.png": png(1024, 1024) })
    assert.deepEqual(warningsOf(target(dir, { name: "mcp-for-claude" })), [["PLUGIN_TARGET", `plugin name "mcp-for-claude" reads as one of Anthropic's own (claude plugin validate warns)`]])
    const icon = (path: string) => warningsOf(target(dir, { name: "p", extensions: { "com.anthropic": { icon: path } } }))
    assert.deepEqual(icon("./assets/icon.svg"), [
      ["PLUGIN_TARGET", "com.anthropic/icon: ./assets/icon.svg: the Anthropic directory listing needs a square PNG or JPEG, 512 to 2048 px, under 2 MB (Claude Code ignores icon)"],
    ])
    assert.deepEqual(icon("./assets/small.png"), [["PLUGIN_TARGET", "com.anthropic/icon: ./assets/small.png: 256x256px; the Anthropic directory listing needs a square PNG or JPEG, 512 to 2048 px, under 2 MB"]])
    assert.deepEqual(icon("./assets/ok.png"), [])
    // JPEG = .claude-plugin/icon.jpg (확장자 대소문자 무시) · 그 밖 = icon.<확장자>
    for (const [source, dest] of [["./assets/Photo.JPEG", ".claude-plugin/icon.jpg"], ["./assets/icon.svg", ".claude-plugin/icon.svg"], ["./assets/ok.png", ".claude-plugin/icon.png"]] as const) {
      if (source === "./assets/Photo.JPEG") writeFileSync(join(dir, "assets/Photo.JPEG"), png(512, 512))
      const bundle = target(dir, { name: "p", extensions: { "com.anthropic": { icon: source } } })
      assert.deepEqual([...bundle.files.keys()].filter((f) => f !== ".claude-plugin/plugin.json"), [dest], source)
      assert.equal((JSON.parse(Buffer.from(bundle.files.get(".claude-plugin/plugin.json")!).toString()) as { icon: string }).icon, `./${dest}`)
    }
    // 없는 파일 = 오류 (복사 실패 + 경로 값)
    assert.deepEqual(issuesOf(target(dir, { name: "p", extensions: { "com.anthropic": { icon: "./assets/missing.png" } } })), [
      ["INVALID_PLUGIN", "com.anthropic/icon: ./assets/missing.png not found"],
      ["INVALID_PLUGIN", ".claude-plugin/plugin.json: icon points to ./.claude-plugin/icon.png, which is not in the bundle"],
    ])
  })

  test("설정 오류: Claude 전용 키를 plugin 최상위에 · 예약 marketplace 이름 · http URL", async () => {
    const cases: [string, RegExp][] = [
      ['{ plugin: { name: "x", displayName: "X" } }', /plugin\.displayName belongs under plugin\.extensions\["com\.anthropic"\] \(Claude plugin\.json field\)/],
      ['{ plugin: { name: "x", icon: "./i.png" } }', /plugin\.icon belongs under plugin\.extensions\["com\.anthropic"\]/],
      ['{ plugin: { name: "x", extensions: { "com.anthropic": { marketplace: { name: "claude-plugins-official" } } } } }', /marketplace\.name: "claude-plugins-official" is a reserved marketplace name/],
      ['{ plugin: { name: "x", extensions: { "com.anthropic": { marketplace: { name: "claudeai-x" } } } } }', /marketplace\.name: "claudeai-x" is a reserved marketplace name/],
      ['{ plugin: { name: "x", extensions: { "com.anthropic": { marketplace: { name: "my plugins" } } } } }', /marketplace\.name: must be letters, digits/],
      ['{ plugin: { name: "x", extensions: { "com.anthropic": { marketplace: { name: "m", owner: {} } } } } }', /marketplace\.owner\.name/],
      ['{ plugin: { name: "x", extensions: { "com.anthropic": { supportUrl: "http://x.com" } } } }', /supportUrl: must be an https URL/],
      ['{ plugin: { name: "x", extensions: { "com.anthropic": { icon: "icon.png" } } } }', /icon: must be a "\.\/" relative path/],
      ['{ plugin: { name: "x", extensions: { "com.anthropic": { hooks: "./h.json" } } } }', /plugin\.extensions\["com\.anthropic"\]: unknown key "hooks"/],
    ]
    for (const [i, [value, message]] of cases.entries()) {
      const dir = writeProject(`config-${i}`, { "mext.config.ts": `export default ${value}\n` })
      await assert.rejects(loadConfig(dir), (e: Error) => e instanceof TypeError && message.test(e.message), value)
    }
  })

  test("--target all = openai · claude 두 폴더 (openai 묶음은 --target openai 와 같은 바이트). --bundle · --archive + claude · all = exit 2", async () => {
    const dir = writeProject("all", {
      "package.json": PKG,
      "mext.config.ts": `export default { plugin: { name: "both", version: "1.0.0", author: { name: "A" }, mcp: { url: "https://both.example.com/mcp" },
        extensions: { "com.openai": { interface: { displayName: "Both" } }, "com.anthropic": { displayName: "Both" } } } }\n`,
      "commands/a/b.ts": COMMAND,
      "skills/Wrong/SKILL.md": skill("Wrong"),
    })
    // 두 묶음의 같은 Skill 오류 = 한 번, 아무것도 쓰지 않는다
    await assert.rejects(buildProject({ cwd: dir, target: "all" }), (e: Error & { issues?: { code: string }[] }) => {
      assert.deepEqual(e.issues?.map((i) => i.code), ["INVALID_SKILL"])
      return true
    })
    rmSync(join(dir, "skills"), { recursive: true })
    const r = await cli(dir, ["--target", "all"])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /\nPlugin \(openai\): \.mext\/targets\/openai\/ \(both@1\.0\.0, 0 skills, mcp\.json\)\nPlugin \(claude\): \.mext\/targets\/claude\/ \(both@1\.0\.0, 0 skills, \.mcp\.json\)\n/)
    const claude = JSON.parse(readFileSync(join(dir, ".mext/targets/claude/.claude-plugin/plugin.json"), "utf8")) as Record<string, unknown>
    assert.deepEqual(claude, { name: "both", displayName: "Both", version: "1.0.0", author: { name: "A" } })
    const all = readFileSync(join(dir, ".mext/targets/openai/plugin.json"))
    const only = await buildProject({ cwd: dir, outDir: join(tmp, "all-openai"), target: "openai" })
    assert.deepEqual(readFileSync(join(only.target!.dir, "plugin.json")), all)
    assert.equal(only.targets?.length, 1)

    const cases: [string[], RegExp][] = [
      [["--target", "claude", "--bundle", "upload"], /error: --bundle needs --target openai/],
      [["--target", "all", "--bundle", "local"], /error: --bundle needs --target openai/],
      [["--target", "claude", "--archive"], /error: --archive needs --target openai/],
    ]
    for (const [argv, message] of cases) {
      const res = await cli(dir, argv)
      assert.equal(res.code, 2, argv.join(" "))
      assert.match(res.stderr, message)
    }
    assert.match((await cli(dir, ["--help"])).stdout, /--target claude[\s\S]*--target all[\s\S]*targets\/claude\//)
  })
})

// claude plugin validate (specs/extensions.md §5.2 "claude CLI"): PATH 에 claude 가 있을 때만. 사용자 설정을 바꾸지 않는 읽기 명령
const claudeCli = spawnSync("claude", ["--version"], { encoding: "utf8" })
const hasClaude = claudeCli.status === 0

// mext test --target claude 판정 (specs/extensions.md §6.1): 실서버 tools/list 값 · claude plugin validate --json 해석
describe("mext test --target claude 판정", () => {
  test("디렉터리 도구 요건: title (이름과 같음 = 없음) · readOnlyHint true 또는 destructiveHint 명시 · 이름 64자", () => {
    assert.deepEqual(claudeToolFindings({ name: "a.list", title: "List", annotations: { readOnlyHint: true } }), [])
    assert.deepEqual(claudeToolFindings({ name: "a.add", annotations: { title: "Add", readOnlyHint: false, destructiveHint: false } }), [])
    assert.deepEqual(claudeToolFindings({ name: "a.add", title: "a.add", annotations: { destructiveHint: true } }).map((f) => f.split(":")[0]), ["title missing"])
    // MCP 기본값 (destructiveHint true) 에 기대지 않는다
    assert.deepEqual(claudeToolFindings({ name: "a.raw", title: "Raw" }).map((f) => f.split(":")[0]), ["readOnlyHint or destructiveHint missing"])
    assert.deepEqual(claudeToolFindings({ name: "a.raw", title: "Raw", annotations: { readOnlyHint: false } }).map((f) => f.split(":")[0]), ["readOnlyHint or destructiveHint missing"])
    assert.deepEqual(claudeToolFindings({ name: "x".repeat(65), title: "X", annotations: { readOnlyHint: true } }), ["name longer than 64 characters (65)"])
  })

  test("validate --json 해석: errors = fail · warnings = warn · provides 일치 = pass · 다름 = fail · directory blocking = warn · JSON 아님 = fail", () => {
    const enc = new TextEncoder()
    const bundle = {
      name: "todo",
      skills: ["todo-setup"],
      files: new Map([[".mcp.json", enc.encode(JSON.stringify({ mcpServers: { todo: { type: "http", url: "https://x.example/mcp" } } }))]]),
    }
    const run = (report: unknown, code = 0) => ({ code, stdout: JSON.stringify(report), stderr: "" })
    const provides = { mcpServers: [{ name: "todo", type: "http" }], skills: ["todo:todo-setup"] }
    const file = ".claude-plugin/plugin.json"
    assert.deepEqual(
      claudeValidateItems(file, run({ success: true, manifest: { errors: [], warnings: [{ path: "description", message: "short" }] }, provides, directory: { findings: [{ code: "C", message: "m", blocking: false }] } }), bundle),
      [
        { status: "warn", message: `claude plugin validate ${file}: description: short` },
        { status: "pass", message: `claude plugin validate ${file}: provides mcp todo http · todo:todo-setup` },
        { status: "info", message: "directory: C: m" },
      ],
    )
    assert.deepEqual(claudeValidateItems(file, run({ success: false, manifest: { errors: [{ path: "name", message: "bad" }], warnings: [] }, provides: null }, 1), bundle), [
      { status: "fail", message: `claude plugin validate ${file}: name: bad` },
    ])
    assert.deepEqual(claudeValidateItems(file, run({ success: true, manifest: { errors: [], warnings: [] }, provides: { ...provides, skills: [] } }), bundle), [
      { status: "fail", message: `claude plugin validate ${file}: skills none (bundle: todo:todo-setup)` },
    ])
    // 오류 없이 실패 종료 = fail
    assert.deepEqual(claudeValidateItems(file, run({ success: false, manifest: { errors: [], warnings: [] }, provides }, 1), bundle)[0], {
      status: "fail",
      message: `claude plugin validate ${file}: exit 1 without errors in the report`,
    })
    assert.deepEqual(claudeValidateItems(file, { code: 1, stdout: "", stderr: "boom\nlast line\n" }, bundle), [{ status: "fail", message: `claude plugin validate ${file}: exit 1, no JSON report: last line` }])
  })
})

describe("claude plugin validate (로컬 claude CLI)", () => {
  test("examples/11-todo-app 묶음: plugin.json · marketplace.json = 오류 · 경고 없음", { skip: hasClaude ? false : "claude not on PATH" }, async () => {
    const outDir = join(tmp, "todo-validate")
    const built = await buildProject({ cwd: TODO, outDir, target: "claude" })
    const dir = built.target!.dir
    for (const file of [".claude-plugin/plugin.json", ".claude-plugin/marketplace.json"]) {
      const r = spawnSync("claude", ["plugin", "validate", "--json", join(dir, file)], { encoding: "utf8" })
      assert.equal(r.status, 0, `${file}: ${r.stdout}${r.stderr}`)
      const report = JSON.parse(r.stdout) as { success: boolean; manifest: { errors: unknown[]; warnings: unknown[] }; provides: { mcpServers: { name: string; type: string }[]; skills: string[] } | null }
      assert.equal(report.success, true, file)
      assert.deepEqual([report.manifest.errors, report.manifest.warnings], [[], []], `${file} (claude ${claudeCli.stdout.trim()})`)
      // provides = plugin manifest 검사에만 (marketplace = null)
      if (file.endsWith("plugin.json")) {
        assert.deepEqual(report.provides?.mcpServers.map((s) => [s.name, s.type]), [["todo", "http"]])
        assert.deepEqual(report.provides?.skills, ["todo:todo-setup", "todo:todo-triage"])
      }
    }
  })
})
