import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, sep } from "node:path"
import { Readable } from "node:stream"
import { inflateRawSync } from "node:zlib"
import { buildPlugin, buildProject, MextBuildError, runCli, type CliIo } from "@obov/mext"

// plugin 전용 프로젝트 (specs/extensions.md §5.3) · Skill 제외 (§5.1 · §2.5).
// fixture = tests/fixtures/plugin-only (commands/ 없음, skills/demo 에 evals/ · docs/ · .gitignore). 임시 복사본에서 실행한다

const root = join(import.meta.dirname, "..")
const FIXTURE = join(root, "tests/fixtures/plugin-only")
let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-plugin-only-"))
  symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
})
after(() => rmSync(tmp, { recursive: true, force: true }))

// 실제 claude CLI 시험 = PATH 에 claude 가 있을 때만 (tests/target-claude.test.ts 와 같다)
const hasClaude = spawnSync("claude", ["--version"], { encoding: "utf8" }).status === 0

let copies = 0
function copyFixture(): string {
  const dir = join(tmp, `p${++copies}`)
  cpSync(FIXTURE, dir, { recursive: true })
  return dir
}

function writeProject(name: string, files: Record<string, string>): string {
  const dir = join(tmp, name)
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  return dir
}

interface Run {
  code: number
  stdout: string
  stderr: string
}

async function mext(cwd: string, argv: string[], env: Record<string, string> = {}): Promise<Run> {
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
  const code = await runCli(argv, io)
  return { code, stdout, stderr }
}

function listFiles(dir: string): string[] {
  const out: string[] = []
  const visit = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) visit(join(d, e.name))
      else out.push(relative(dir, join(d, e.name)).split(sep).join("/"))
    }
  }
  visit(dir)
  return out.sort()
}

function unzipNames(zip: Buffer): string[] {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  const count = zip.readUInt16LE(end + 10)
  let at = zip.readUInt32LE(end + 16)
  const names: string[] = []
  for (let i = 0; i < count; i++) {
    const [method, size, nameLength, extra, comment, offset] = [zip.readUInt16LE(at + 10), zip.readUInt32LE(at + 20), zip.readUInt16LE(at + 28), zip.readUInt16LE(at + 30), zip.readUInt16LE(at + 32), zip.readUInt32LE(at + 42)]
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString("utf8")
    const start = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28)
    if (method === 8) inflateRawSync(zip.subarray(start, start + size))
    names.push(name)
    at += 46 + nameLength + extra + comment
  }
  return names
}

const skillMd = (name: string, body = ""): string => `---\nname: ${name}\ndescription: Does ${name}\n---\n${body}`

const BUNDLE_SKILL = ["skills/demo/SKILL.md", "skills/demo/references/guide.md"]
// 재현 설정에 로고가 없어 나오는 기존 경고 (서버 런타임과 무관, specs/extensions.md §3.3 com.openai/interface)
const LOGO_WARNING = "warning: com.openai/interface: logo · composerIcon missing: plugin lists show a generic icon (the public directory requires logo and composerIcon)\n"

describe("mext build: plugin 전용 프로젝트 (commands/ 없음)", () => {
  test("--target all: .mext/ = targets 만 (서버 산출물 없음). evals/ · docs/ · .gitignore 없음 · 경고 없음 · 출력 = 묶음 줄 + 안내", async () => {
    const dir = copyFixture()
    const r = await mext(dir, ["build", "--target", "all"])
    assert.equal(r.code, 0, r.stderr)
    // UNDECLARED_DEPENDENCY (@obov/mext) 없음
    assert.equal(r.stderr, LOGO_WARNING)
    assert.equal(
      r.stdout,
      [
        "Plugin (openai): .mext/targets/openai/ (demo-plugin@1.0.0, 1 skill)",
        "Plugin (claude): .mext/targets/claude/ (demo-plugin@1.0.0, 1 skill, marketplace.json)",
        "Try: claude --plugin-dir .mext/targets/claude · claude plugin validate .mext/targets/claude/.claude-plugin/plugin.json · claude plugin marketplace add ./.mext/targets/claude",
        "",
      ].join("\n"),
    )
    assert.deepEqual(listFiles(join(dir, ".mext")), [
      "targets/claude/.claude-plugin/marketplace.json",
      "targets/claude/.claude-plugin/plugin.json",
      ...BUNDLE_SKILL.map((f) => `targets/claude/${f}`),
      "targets/openai/plugin.json",
      ...BUNDLE_SKILL.map((f) => `targets/openai/${f}`),
    ])
    // 원본 그대로 (바이트)
    assert.equal(readFileSync(join(dir, ".mext/targets/claude/skills/demo/SKILL.md"), "utf8"), readFileSync(join(FIXTURE, "skills/demo/SKILL.md"), "utf8"))
  })

  test("--target openai --bundle upload --archive: ZIP 에 제외 대상 없음. 같은 입력 = 같은 바이트", async () => {
    const dir = copyFixture()
    const r = await mext(dir, ["build", "--target", "openai", "--bundle", "upload", "--archive"])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stderr, LOGO_WARNING)
    assert.match(r.stdout, /^Plugin \(openai, upload\): \.mext\/targets\/openai-upload\/ \(demo-plugin@1\.0\.0, 1 skill\)\nArchive: \.mext\/targets\/openai-upload\.zip \(3 files, [\d.]+ KB\)\. Upload: ChatGPT > Plugins > Upload plugin\n$/)
    const zip = readFileSync(join(dir, ".mext/targets/openai-upload.zip"))
    assert.deepEqual(unzipNames(zip), ["plugin.json", ...BUNDLE_SKILL])
    assert.deepEqual(listFiles(join(dir, ".mext")), ["targets/openai-upload.zip", "targets/openai-upload/plugin.json", ...BUNDLE_SKILL.map((f) => `targets/openai-upload/${f}`)])
    const again = await mext(dir, ["build", "--target", "openai", "--bundle", "upload", "--archive"])
    assert.equal(again.code, 0)
    assert.deepEqual(readFileSync(join(dir, ".mext/targets/openai-upload.zip")), zip)
  })

  test("buildPlugin API: rolldown 을 부르지 않는다 · UNDECLARED_DEPENDENCY 없음. buildProject = COMMANDS_DIR_MISSING 그대로", async () => {
    const dir = copyFixture()
    const outDir = join(tmp, "api-out")
    const built = await buildPlugin({ cwd: dir, outDir, target: "claude", importRolldown: () => Promise.reject(new Error("rolldown must not load")) })
    assert.deepEqual(built.warnings, [])
    assert.equal(built.target?.dir, join(outDir, "targets/claude"))
    assert.deepEqual(built.files, ["targets/claude/.claude-plugin/marketplace.json", "targets/claude/.claude-plugin/plugin.json", ...BUNDLE_SKILL.map((f) => `targets/claude/${f}`)])
    await assert.rejects(buildProject({ cwd: dir, outDir }), (e: unknown) => e instanceof MextBuildError && e.issues[0]?.code === "COMMANDS_DIR_MISSING")
  })

  test("--target 없음 = 사용법 오류 exit 2 (아무것도 쓰지 않는다)", async () => {
    const dir = copyFixture()
    const r = await mext(dir, ["build"])
    assert.equal(r.code, 2)
    assert.match(r.stderr, /^error: no commands\/: this project only builds plugin bundles\. Use --target openai, claude or all\n/)
    assert.equal(existsSync(join(dir, ".mext")), false)
  })

  test("plugin 설정 없음 + commands/ 없음 = 지금처럼 COMMANDS_DIR_MISSING. resources/ 가 있으면 plugin 전용 아님", async () => {
    const plain = writeProject("no-plugin", { "package.json": "{}", "skills/demo/SKILL.md": "---\nname: demo\ndescription: d\n---\n" })
    const r = await mext(plain, ["build"])
    assert.equal(r.code, 1)
    assert.match(r.stderr, /COMMANDS_DIR_MISSING|commands directory not found/)
    const withResources = copyFixture()
    mkdirSync(join(withResources, "resources"))
    const r2 = await mext(withResources, ["build", "--target", "claude"])
    assert.equal(r2.code, 1)
    assert.match(r2.stderr, /commands directory not found/)
  })

  test("mext dev · serve (HTTP · --stdio) = 시작 실패 exit 1 + 안내", async () => {
    const dir = copyFixture()
    for (const argv of [["dev", "--port", "0"], ["dev", "--stdio"], ["serve", "--port", "0"], ["serve", "--stdio"]]) {
      const r = await mext(dir, argv)
      assert.equal(r.code, 1, argv.join(" "))
      assert.match(r.stderr, /no commands\/: this project only builds plugin bundles \(mext build --target all · mext test --target all\)/, argv.join(" "))
    }
    // dev 잠금을 남기지 않는다
    assert.equal(existsSync(join(dir, ".mext/dev/lock")), false)
  })

  test("제외 참조 경고 = stderr warning 줄 (서버 경고 없음)", async () => {
    const dir = writeProject("build-warn", {
      "package.json": '{"type":"module"}',
      "mext.config.ts": `export default { skills: { exclude: ["docs/"] }, plugin: { name: "p", version: "1.0.0", author: { name: "A" } } }\n`,
      "skills/a/SKILL.md": skillMd("a", "Read `docs/x.md`.\n"),
      "skills/a/docs/x.md": "x",
    })
    const r = await mext(dir, ["build", "--target", "claude"])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stderr, 'warning: skills/a/SKILL.md: docs/x.md is excluded from the bundle ("docs/")\n')
  })
})

describe("mext test --target: plugin 전용 프로젝트", () => {
  test("--target all: 산출물 pass · 서버 점검 · 모의 호스트 skip (이유) · url 없음 · exit 0", async () => {
    const dir = copyFixture()
    const r = await mext(dir, ["test", "--target", "all", "--json", "--no-codex", "--no-claude"])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const report = JSON.parse(r.stdout) as { url?: string; profile?: string; ok: boolean; steps: { name: string; target: string; status: string; items: { status: string; message: string }[] }[] }
    assert.equal(report.url, undefined)
    assert.equal(report.profile, undefined)
    assert.deepEqual(report.steps.map((s) => `${s.target}/${s.name}:${s.status}`), [
      "openai/artifacts:warn",
      "openai/server:skip",
      "openai/mock-host:skip",
      "openai/codex:skip",
      "openai/events:skip",
      "openai/manual:manual",
      "claude/artifacts:pass",
      "claude/server:skip",
      "claude/claude:skip",
      "claude/install:skip",
      "claude/manual:manual",
    ])
    const skip = { status: "info", message: "plugin-only project (no commands/): no MCP server to check" }
    assert.deepEqual(report.steps.find((s) => s.target === "openai" && s.name === "server")?.items, [skip])
    assert.deepEqual(report.steps.find((s) => s.target === "claude" && s.name === "server")?.items, [skip])
    assert.deepEqual(report.steps[0]?.items, [
      { status: "pass", message: "demo-plugin@1.0.0: 3 files (plugin.json · skills/demo/SKILL.md · skills/demo/references/guide.md)" },
      { status: "warn", message: `PLUGIN_TARGET: ${LOGO_WARNING.slice("warning: ".length, -1)}` },
    ])
    assert.equal(report.steps.find((s) => s.target === "openai" && s.name === "manual")?.items[0]?.message, "ChatGPT: upload the plugin (Plugins > Upload plugin); the skills answer in a chat")
    assert.match(report.steps.find((s) => s.target === "openai" && s.name === "manual")?.items[1]?.message ?? "", /^ChatGPT public directory: https:\/\/platform\.openai\.com\/plugins > Upload new or existing plugin/)
    const human = await mext(dir, ["test", "--target", "claude", "--no-claude"])
    assert.match(human.stdout, /^mext test --target claude: - as -\n/)
  })

  test("claude plugin validate (PATH 에 claude 가 있을 때): 생성 묶음 통과", { skip: hasClaude ? false : "claude not on PATH" }, async () => {
    const dir = copyFixture()
    const r = await mext(dir, ["test", "--target", "claude", "--json"], { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const items = (JSON.parse(r.stdout) as { steps: { name: string; items: { status: string; message: string }[] }[] }).steps.find((s) => s.name === "claude")!.items
    assert.deepEqual(items.filter((i) => i.status === "fail"), [])
    assert.ok(items.some((i) => i.status === "pass" && i.message.endsWith("provides demo-plugin:demo")), JSON.stringify(items))
  })

  test("빌드 묶음에 claude plugin validate (PATH 에 claude 가 있을 때)", { skip: hasClaude ? false : "claude not on PATH" }, async () => {
    const dir = copyFixture()
    assert.equal((await mext(dir, ["build", "--target", "claude"])).code, 0)
    for (const file of [".claude-plugin/plugin.json", ".claude-plugin/marketplace.json"]) {
      const v = spawnSync("claude", ["plugin", "validate", join(dir, ".mext/targets/claude", file)], { encoding: "utf8", timeout: 60_000 })
      assert.equal(v.status, 0, v.stdout + v.stderr)
    }
  })
})

describe("examples/12-skills-plugin", () => {
  test("mext build --target all = 경고 = claude 묶음 scripts/ 제외 참조만 · 묶음 = README.md · LICENSE · SKILL.md · references/ (evals/ · docs/ · .gitignore 없음, scripts/ = openai 만). portal 통과. claude 가 있으면 validate 통과", async () => {
    const dir = join(tmp, "example-12")
    cpSync(join(root, "examples/12-skills-plugin"), dir, { recursive: true, filter: (src) => !src.includes(`${sep}.mext`) })
    const r = await mext(dir, ["build", "--target", "all"])
    assert.equal(r.code, 0, r.stderr)
    // skills.targets.claude.exclude "*/scripts/" (Claude 디렉터리 제한 파일) → claude 묶음만 제외 참조 경고. 제한 파일 경고 없음
    assert.equal(r.stderr, 'warning: skills/release-notes/SKILL.md: scripts/group_changes.py is excluded from the claude bundle ("*/scripts/")\n')
    const skill = ["skills/release-notes/SKILL.md", "skills/release-notes/references/style.md"]
    const script = "skills/release-notes/scripts/group_changes.py"
    assert.deepEqual(listFiles(join(dir, ".mext")), [
      "targets/claude/.claude-plugin/marketplace.json",
      "targets/claude/.claude-plugin/plugin.json",
      "targets/claude/LICENSE",
      "targets/claude/README.md",
      ...skill.map((f) => `targets/claude/${f}`),
      "targets/openai/LICENSE",
      "targets/openai/README.md",
      "targets/openai/assets/notes.svg",
      "targets/openai/plugin.json",
      ...skill.map((f) => `targets/openai/${f}`),
      `targets/openai/${script}`,
    ])
    if (hasClaude) {
      for (const file of [".claude-plugin/plugin.json", ".claude-plugin/marketplace.json"]) {
        const v = spawnSync("claude", ["plugin", "validate", join(dir, ".mext/targets/claude", file)], { encoding: "utf8", timeout: 60_000 })
        assert.equal(v.status, 0, v.stdout + v.stderr)
      }
      // 디렉터리 제출 검사: README_MISSING 없음 (plugin.readme)
      const d = spawnSync("claude", ["plugin", "validate", join(dir, ".mext/targets/claude"), "--profile", "directory"], { encoding: "utf8", timeout: 60_000 })
      assert.equal(d.status, 0, d.stdout + d.stderr)
      assert.doesNotMatch(d.stdout + d.stderr, /README_MISSING/)
    }
    // 공개 디렉터리 제출 묶음 (제출 규칙 P1 통과)
    const portal = await mext(dir, ["build", "--target", "openai", "--bundle", "portal", "--archive"])
    assert.equal(portal.code, 0, portal.stderr)
    assert.equal(portal.stderr, "warning: portal: OpenAI is not accepting skills-only submissions (observed 2026-12-02); use --bundle upload for personal or workspace install (ChatGPT > Plugins > Upload plugin)\n")
    assert.deepEqual(unzipNames(readFileSync(join(dir, ".mext/targets/openai-portal.zip"))), [
      "LICENSE",
      "README.md",
      "assets/notes.svg",
      "plugin.json",
      ...skill,
      script,
    ])
  })
})
