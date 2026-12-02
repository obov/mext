import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { inflateRawSync } from "node:zlib"
import { featureCatalog, openAiTarget, runCli, type CliIo, type PluginConfig } from "@obov/mext"

// --bundle portal: ChatGPT 공개 디렉터리 Skills only 제출 묶음 (specs/extensions.md §5 묶음 종류 · 제출 규칙 P1)

const root = join(import.meta.dirname, "..")
let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-portal-"))
  symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
})
after(() => rmSync(tmp, { recursive: true, force: true }))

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

const SKILL = "---\nname: notes\ndescription: Writes notes\n---\nBody\n"
const LOGO = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"/>\n'
const INTERFACE = { displayName: "Notes", shortDescription: "Notes from changes", longDescription: "Writes notes from a list of changes.", category: "Productivity", logo: "./logo.svg", composerIcon: "./logo.svg", termsOfServiceURL: "https://notes.example.com/terms" }
const PLUGIN: PluginConfig = { name: "notes", version: "1.0.0", description: "Write notes", author: { name: "A" }, extensions: { "com.openai": { interface: INTERFACE } } }
const config = (plugin: PluginConfig) => `export default { plugin: ${JSON.stringify(plugin)} }\n`
const project = (name: string, plugin: PluginConfig = PLUGIN) =>
  writeProject(name, { "package.json": '{"type":"module"}', "mext.config.ts": config(plugin), "skills/notes/SKILL.md": SKILL, "logo.svg": LOGO })
const catalog = featureCatalog([])
const ZIP_NAMES = ["logo.svg", "plugin.json", "skills/notes/SKILL.md"]
const portal = (dir: string, plugin: PluginConfig, archive = false) => openAiTarget({ cwd: dir, plugin, catalog, bundle: "portal", archive })
const problems = (dir: string, plugin: PluginConfig) => portal(dir, plugin).issues.map((i) => i.message)

describe("--bundle portal", () => {
  test("plugin 전용 프로젝트: openai-portal/ · ZIP (폴더와 같은 파일) · 출력 Submit 줄", async () => {
    const dir = project("ok")
    const r = await mext(dir, ["build", "--target", "openai", "--bundle", "portal", "--archive"])
    assert.equal(r.code, 0, r.stderr)
    // 스킬만 있는 공개 제출 중단 (실측 2026-12-02) = 빌드마다 경고 (오류 아님)
    assert.equal(r.stderr, "warning: portal: OpenAI is not accepting skills-only submissions (observed 2026-12-02); use --bundle upload for personal or workspace install (ChatGPT > Plugins > Upload plugin)\n")
    assert.match(r.stdout, /Plugin \(openai, portal\): \.mext\/targets\/openai-portal\/ \(notes@1\.0\.0, 1 skill[^)]*\)\nArchive: \.mext\/targets\/openai-portal\.zip \(3 files, [\d.]+ KB\)\. Submit: https:\/\/platform\.openai\.com\/plugins > Upload new or existing plugin > Submit for review \(requires individual or business verification; a draft takes a new ZIP with Upload new version\)\n/)
    const out = join(dir, ".mext/targets/openai-portal")
    const names = unzipNames(readFileSync(join(dir, ".mext/targets/openai-portal.zip")))
    assert.deepEqual(names, ZIP_NAMES)
    for (const name of names) assert.ok(existsSync(join(out, name)), name)
    // --archive 없음 = 폴더만 + 안내
    const r2 = await mext(dir, ["build", "--target", "openai", "--bundle", "portal"])
    assert.equal(r2.code, 0, r2.stderr)
    assert.match(r2.stdout, /Submit: https:\/\/platform\.openai\.com\/plugins > Upload new or existing plugin > Submit for review \(requires individual or business verification; a draft takes a new ZIP with Upload new version\) · zip the folder, or build with --archive\n/)
  })

  test("apps · mcp 선언 = 묶지 않고 PLUGIN_TARGET 경고", () => {
    const dir = project("apps")
    const plugin: PluginConfig = { ...PLUGIN, mcp: { url: "https://x.example.com/mcp" }, extensions: { "com.openai": { interface: INTERFACE, apps: { x: { id: "asdk_app_1" } } } } }
    const bundle = portal(dir, plugin, true)
    assert.deepEqual(bundle.issues, [])
    assert.equal(bundle.files.has(".app.json"), false)
    assert.equal(bundle.files.has("mcp.json"), false)
    assert.ok(bundle.archive !== undefined)
    const portalWarnings = bundle.warnings.filter((w) => w.message.startsWith("portal:")).map((w) => [w.code, w.message])
    assert.deepEqual(portalWarnings, [
      ["PLUGIN_TARGET", "portal: com.openai/apps (.app.json) is excluded from a Skills only submission (app_configuration_excluded). With MCP submissions are not built yet"],
      ["PLUGIN_TARGET", "portal: plugin.mcp (mcp.json) is excluded from a Skills only submission (mcp_configuration_excluded). With MCP submissions are not built yet"],
      ["PLUGIN_TARGET", "portal: OpenAI is not accepting skills-only submissions (observed 2026-12-02); use --bundle upload for personal or workspace install (ChatGPT > Plugins > Upload plugin)"],
    ])
  })

  test("제출 규칙 P1: 위반마다 INVALID_PLUGIN, ZIP 없음. 글자 수 = 코드 포인트", () => {
    const dir = writeProject("bad", { "logo.svg": LOGO })
    const bad: PluginConfig = {
      name: "notes",
      version: "1.0",
      keywords: Array.from({ length: 26 }, (_, i) => `k${i}`),
      extensions: {
        "com.openai": {
          interface: {
            displayName: "가".repeat(31),
            developerName: "d".repeat(81),
            capabilities: ["c".repeat(121)],
            defaultPrompt: ["Use @notes", "same", "same", "four"],
            websiteURL: `https://x.example.com/${"a".repeat(1010)}`,
          },
        },
      },
    }
    assert.deepEqual(problems(dir, bad), [
      "portal: needs at least one skill in skills/ (a public submission must contain a valid skill: plugin_runtime_surface_missing)",
      'portal: plugin.version must be an explicit semver such as 1.0.0 (got "1.0": plugin_version_invalid)',
      "portal: plugin.description is required (plugin_description_missing)",
      "portal: plugin.author.name is required (plugin_author_name_missing)",
      "portal: plugin.keywords: at most 25 (got 26)",
      "portal: interface.displayName is 31 characters (at most 30: submission_display_name_too_long)",
      "portal: interface.shortDescription is required (submission_subtitle_required)",
      "portal: interface.longDescription is required (submission_description_required)",
      "portal: interface.developerName is 81 characters (at most 80: submission_developer_name_too_long)",
      "portal: interface.category is required (plugin_category_missing)",
      "portal: interface.logo is required (plugin_logo_path_missing)",
      "portal: interface.composerIcon is required (plugin_composer_icon_path_missing)",
      'portal: interface.termsOfServiceURL is required (the portal blocks without it: "Terms of service URL is required.")',
      `portal: interface.capabilities: "${"c".repeat(20)}…" is 121 characters (at most 120: plugin_capability_invalid)`,
      "portal: interface.defaultPrompt: at most 3 (got 4)",
      "portal: interface.defaultPrompt[0] must not @mention (plugin_default_prompt_mention)",
      "portal: interface.defaultPrompt[2] repeats an earlier prompt (plugin_default_prompt_duplicate)",
      "portal: interface.websiteURL is 1032 characters (at most 1024)",
    ])
    // 30 글자 한글 = 통과 (UTF-16 길이 · 바이트가 아니다)
    const ok = project("korean", { ...PLUGIN, extensions: { "com.openai": { interface: { ...INTERFACE, displayName: "가".repeat(30), shortDescription: "😀".repeat(30) } } } })
    assert.deepEqual(problems(ok, { ...PLUGIN, extensions: { "com.openai": { interface: { ...INTERFACE, displayName: "가".repeat(30), shortDescription: "😀".repeat(30) } } } }), [])
    // 기본 · upload 묶음은 길이를 보지 않는다
    const long: PluginConfig = { ...PLUGIN, extensions: { "com.openai": { interface: { ...INTERFACE, displayName: "d".repeat(31) } } } }
    assert.deepEqual(openAiTarget({ cwd: ok, plugin: long, catalog, bundle: "upload" }).issues, [])
  })

  test("--archive 는 upload · portal 만", async () => {
    const dir = project("archive")
    const r = await mext(dir, ["build", "--target", "openai", "--bundle", "local", "--archive"])
    assert.equal(r.code, 2)
    assert.match(r.stderr, /--archive needs --bundle upload or --bundle portal/)
  })
})
