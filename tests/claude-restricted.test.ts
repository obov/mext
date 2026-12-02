import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { claudeTarget, featureCatalog, openAiTarget, type PluginConfig } from "@obov/mext"

// Claude 디렉터리 제한 파일 경고 (specs/extensions.md §5.2 제한 파일 · §3.3 verifiedOrganization)

let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-claude-restricted-"))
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
const PLUGIN: PluginConfig = { name: "p", version: "1.0.0", author: { name: "A" } }
const catalog = featureCatalog([])
const ADVICE = 'Exclude them from the claude bundle (skills.targets.claude.exclude) or from every bundle (skills.exclude); a Verified organization can set extensions["com.anthropic"].verifiedOrganization: true'
const restricted = (b: { warnings: { code: string; message: string }[] }) => b.warnings.filter((w) => w.message.includes("Verified organizations")).map((w) => [w.code, w.message])

describe("Claude 제한 파일", () => {
  test("허용 목록 밖 확장자 · 패키지 · 지침 파일 이름 · 실행 비트 = 경고 1개 (정렬, 5개 + and n more). 허용 파일 = 없음", () => {
    const dir = writeProject("mixed", {
      "skills/a/SKILL.md": SKILL,
      "skills/a/scripts/check.py": "print(1)",
      "skills/a/scripts/run.sh": "echo",
      "skills/a/lib/x.js": "x",
      "skills/a/package.json": "{}",
      "skills/a/CLAUDE.md": "x",
      "skills/a/bin-tool": "x",
      "skills/a/data/table.csv": "x",
      "skills/a/references/a.md": "x",
      "skills/a/references/b.yaml": "x",
      "skills/a/assets/logo.png": "x",
      "skills/a/LICENSE": "x",
      "skills/a/notes.txt": "x",
    })
    chmodSync(join(dir, "skills/a/notes.txt"), 0o755)
    const bundle = claudeTarget({ cwd: dir, plugin: PLUGIN, catalog })
    assert.deepEqual(bundle.issues, [])
    const executable = process.platform === "win32" ? [] : ["skills/a/notes.txt"]
    const files = ["skills/a/CLAUDE.md", "skills/a/bin-tool", "skills/a/data/table.csv", "skills/a/lib/x.js", ...executable, "skills/a/package.json", "skills/a/scripts/check.py", "skills/a/scripts/run.sh"].sort()
    assert.deepEqual(restricted(bundle), [
      ["PLUGIN_TARGET", `${files.length} files the Claude directory accepts only from Verified organizations: ${files.slice(0, 5).join(", ")} and ${files.length - 5} more. ${ADVICE}`],
    ])
  })

  test("1개 = 단수 · 생성 파일 (.claude-plugin/ · .mcp.json · README · LICENSE) 은 보지 않는다. verifiedOrganization true = 없음. openai 묶음 = 없음", () => {
    const dir = writeProject("one", { "skills/a/SKILL.md": SKILL, "skills/a/scripts/check.py": "x", "R.md": "r", "LICENSE": "l" })
    const plugin: PluginConfig = { ...PLUGIN, readme: "./R.md", licenseFile: "./LICENSE", mcp: { url: "https://x.example.com/mcp" }, extensions: { "com.anthropic": { marketplace: { name: "m" } } } }
    assert.deepEqual(restricted(claudeTarget({ cwd: dir, plugin, catalog })), [
      ["PLUGIN_TARGET", `1 file the Claude directory accepts only from Verified organizations: skills/a/scripts/check.py. ${ADVICE}`],
    ])
    const verified = { ...plugin, extensions: { "com.anthropic": { marketplace: { name: "m" }, verifiedOrganization: true } } }
    const bundle = claudeTarget({ cwd: dir, plugin: verified, catalog })
    assert.deepEqual(restricted(bundle), [])
    // 묶음에 쓰는 것 없음
    assert.doesNotMatch(Buffer.from(bundle.files.get(".claude-plugin/plugin.json")!).toString(), /verified/i)
    assert.deepEqual(restricted(openAiTarget({ cwd: dir, plugin, catalog })), [])
    // skills.targets.claude.exclude 로 빼면 경고 없음
    assert.deepEqual(restricted(claudeTarget({ cwd: dir, plugin, catalog, skills: { targets: { claude: { exclude: ["*/scripts/"] } } } })), [])
  })
})
