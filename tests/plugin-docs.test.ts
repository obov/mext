import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { claudeTarget, featureCatalog, loadConfig, openAiTarget, type PluginConfig } from "@obov/mext"

// plugin.readme · licenseFile (specs/extensions.md §2.2 · §5 · §5.2): 모든 묶음 루트 README.md · LICENSE, Claude README 40 단어 경고

let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-plugin-docs-"))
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

const SKILL = "---\nname: a\ndescription: Does a\n---\nBody\n"
const LONG_README = `# Plugin\n\n${"word ".repeat(40)}\n`
const LICENSE = "MIT License\n\nCopyright (c) 2026 Example\n"
const BASE: PluginConfig = { name: "p", version: "1.0.0", author: { name: "A" } }
const catalog = featureCatalog([])
const text = (bytes: Uint8Array | undefined): string | undefined => (bytes === undefined ? undefined : new TextDecoder().decode(bytes))
const pluginWarnings = (bundle: { warnings: { code: string; message: string }[] }) => bundle.warnings.filter((w) => w.code === "PLUGIN_TARGET" && w.message.startsWith("README.md")).map((w) => w.message)

describe("plugin.readme · licenseFile", () => {
  test("claude · openai (기본 · upload ZIP · local) 묶음 루트에 README.md · LICENSE (바이트 그대로)", () => {
    const dir = writeProject("both", { "skills/a/SKILL.md": SKILL, "PLUGIN_README.md": LONG_README, "LICENSE": LICENSE })
    const plugin: PluginConfig = { ...BASE, readme: "./PLUGIN_README.md", licenseFile: "./LICENSE", mcp: { url: "https://x.example.com/mcp" } }
    const bundles = [
      claudeTarget({ cwd: dir, plugin, catalog }),
      openAiTarget({ cwd: dir, plugin, catalog }),
      openAiTarget({ cwd: dir, plugin, catalog, bundle: "upload", archive: true }),
      openAiTarget({ cwd: dir, plugin, catalog, bundle: "local" }),
    ]
    for (const bundle of bundles) {
      assert.deepEqual(bundle.issues, [], bundle.target)
      assert.equal(text(bundle.files.get("README.md")), LONG_README)
      assert.equal(text(bundle.files.get("LICENSE")), LICENSE)
    }
    assert.deepEqual(pluginWarnings(bundles[0]!), [])
    // plugin.json 에는 쓰지 않는다
    for (const bundle of bundles) {
      const manifest = text(bundle.files.get(bundle.target === "claude" ? ".claude-plugin/plugin.json" : "plugin.json"))!
      assert.doesNotMatch(manifest, /readme|licenseFile|PLUGIN_README/)
    }
    // upload ZIP 에도 들어간다
    const zip = Buffer.from(bundles[2]!.archive!)
    assert.ok(zip.includes(Buffer.from("README.md")) && zip.includes(Buffer.from("LICENSE")))
  })

  test("readme 없음 = 파일 · 경고 없음 (기존 묶음 그대로). 40 단어 미만 = claude 만 경고", () => {
    const dir = writeProject("short", { "skills/a/SKILL.md": SKILL, "R.md": "# Plugin\n\nShort readme.\n" })
    const none = claudeTarget({ cwd: dir, plugin: BASE, catalog })
    assert.equal(none.files.has("README.md"), false)
    assert.equal(none.files.has("LICENSE"), false)
    assert.deepEqual(pluginWarnings(none), [])
    const plugin: PluginConfig = { ...BASE, readme: "./R.md" }
    assert.deepEqual(pluginWarnings(claudeTarget({ cwd: dir, plugin, catalog })), ["README.md (plugin.readme ./R.md): 4 words; the Claude directory needs at least 40 words"])
    assert.deepEqual(pluginWarnings(openAiTarget({ cwd: dir, plugin, catalog })), [])
  })

  test("파일 없음 · 루트 밖 = INVALID_PLUGIN. 설정 형식 오류 = loadConfig TypeError", async () => {
    const dir = writeProject("missing", { "skills/a/SKILL.md": SKILL })
    const bundle = claudeTarget({ cwd: dir, plugin: { ...BASE, readme: "./NOPE.md", licenseFile: "./LICENSE" }, catalog })
    assert.deepEqual(bundle.issues.map((i) => [i.code, i.message]), [
      ["INVALID_PLUGIN", "plugin.readme: ./NOPE.md not found"],
      ["INVALID_PLUGIN", "plugin.licenseFile: ./LICENSE not found"],
    ])
    for (const [i, value] of ["README.md", "../README.md", "./a/../../x", 1].entries()) {
      const p = writeProject(`bad-${i}`, { "mext.config.ts": `export default { plugin: { name: "p", readme: ${JSON.stringify(value)} } }\n`, "package.json": '{"type":"module"}' })
      await assert.rejects(loadConfig(p), (e: unknown) => e instanceof TypeError && /plugin\.readme must be a "\.\/" path to a file in the project/.test(e.message), String(value))
    }
  })
})
