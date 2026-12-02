import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { claudeTarget, featureCatalog, loadConfig, openAiTarget, type PluginConfig } from "@obov/mext"

// Skill 제외 (specs/extensions.md §5.1 · §2.5): 기본 목록 · skills.exclude 패턴 · SKILL.md 제외 오류 · 제외 참조 경고 · 설정 오류

const root = join(import.meta.dirname, "..")
let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-skills-exclude-"))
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

describe("Skill 제외 (specs/extensions.md §5.1 · §2.5)", () => {
  const PLUGIN: PluginConfig = { name: "p", version: "1.0.0", author: { name: "A" } }
  const skill = (name: string, body = ""): string => `---\nname: ${name}\ndescription: Does ${name}\n---\n${body}`
  const bundleOf = (cwd: string, exclude?: string[]) => claudeTarget({ cwd, plugin: PLUGIN, catalog: featureCatalog([]), ...(exclude ? { skills: { exclude } } : {}) })
  const skillFiles = (bundle: { files: ReadonlyMap<string, Uint8Array> }) => [...bundle.files.keys()].filter((f) => f.startsWith("skills/"))

  test("기본 목록: 점 파일 · 폴더 (어느 깊이든) · node_modules · __pycache__ · *.pyc · Skill 루트 evals/ (깊은 evals 는 남는다)", () => {
    const dir = writeProject("defaults", {
      "skills/a/SKILL.md": skill("a"),
      "skills/a/.gitignore": "x",
      "skills/a/.DS_Store": "x",
      "skills/a/scripts/.env": "x",
      "skills/a/.git/config": "x",
      "skills/a/node_modules/m/index.js": "x",
      "skills/a/scripts/__pycache__/run.cpython-312.pyc": "x",
      "skills/a/scripts/run.py": "x",
      "skills/a/scripts/old.pyc": "x",
      "skills/a/evals/cases.json": "x",
      "skills/a/references/evals/keep.md": "x",
    })
    const bundle = bundleOf(dir)
    assert.deepEqual(bundle.issues, [])
    assert.deepEqual(bundle.warnings, [])
    assert.deepEqual(skillFiles(bundle), ["skills/a/SKILL.md", "skills/a/references/evals/keep.md", "skills/a/scripts/run.py"])
    // openai 묶음도 같은 규칙
    assert.deepEqual([...openAiTarget({ cwd: dir, plugin: PLUGIN, catalog: featureCatalog([]) }).files.keys()].filter((f) => f.startsWith("skills/")), skillFiles(bundle))
  })

  test("skills.exclude 패턴: 이름 (어느 깊이) · 고정 경로 · ** · ? · 끝 / = 폴더만 · Skill 폴더 전체", () => {
    const dir = writeProject("patterns", {
      "skills/a/SKILL.md": skill("a"),
      "skills/a/docs/x.md": "x",
      "skills/a/scripts/docs/y.md": "x",
      "skills/a/tests/t.py": "x",
      "skills/a/notes.md": "x",
      "skills/a/scripts/run.log": "x",
      "skills/a/scripts/deep/more/run.log": "x",
      "skills/a/v1.txt": "x",
      "skills/a/tests.md": "x",
      "skills/b/SKILL.md": skill("b"),
      "skills/b/notes.md": "x",
      "skills/b/docs/z.md": "x",
      "skills/draft/SKILL.md": skill("draft"),
    })
    const bundle = bundleOf(dir, ["*/docs/", "tests/", "a/notes.md", "**/*.log", "v?.txt", "draft"])
    assert.deepEqual(bundle.issues, [])
    assert.deepEqual(skillFiles(bundle), ["skills/a/SKILL.md", "skills/a/scripts/docs/y.md", "skills/a/tests.md", "skills/b/SKILL.md", "skills/b/notes.md"])
    assert.deepEqual(bundle.skills, ["a", "b"])
  })

  test("SKILL.md 제외 = INVALID_SKILL. 제외된 심볼릭 링크는 읽지 않는다 (node_modules 링크 = 오류 아님)", () => {
    const dir = writeProject("skillmd", { "skills/a/SKILL.md": skill("a") })
    assert.deepEqual(
      bundleOf(dir, ["SKILL.md"]).issues.map((i) => [i.code, i.message]),
      [["INVALID_SKILL", 'skills/a/SKILL.md cannot be excluded (matches "SKILL.md")']],
    )
    const linked = writeProject("linked", { "skills/a/SKILL.md": skill("a") })
    mkdirSync(join(linked, "skills/a/node_modules"))
    symlinkSync(join(tmp, "node_modules"), join(linked, "skills/a/node_modules/dep"), "dir")
    assert.deepEqual(bundleOf(linked).issues, [])
  })

  test("제외 참조: 상대 링크 · 인라인 코드 경로가 제외된 파일 · 폴더 = SKILL_EXCLUDED_REF. 펜스 코드 · URL · 묶이는 경로 · 없는 경로 = 경고 없음", () => {
    const body = [
      "See [cases](./evals/cases.json#top) and `docs/guide.md`.",
      "Folder `tests/` and ![img](docs/img.png).",
      "Kept: [ref](references/api.md) · `scripts/run.py` · `todos.list` · [web](https://x.dev/docs/guide.md) · `missing/file.md`.",
      "Only-cache folder: `cache/`.",
      "```sh",
      "cat docs/guide.md `docs/guide.md`",
      "```",
    ].join("\n")
    const dir = writeProject("refs", {
      "skills/a/SKILL.md": skill("a", body),
      "skills/a/evals/cases.json": "{}",
      "skills/a/docs/guide.md": "x",
      "skills/a/docs/img.png": "x",
      "skills/a/tests/t.py": "x",
      "skills/a/references/api.md": "x",
      "skills/a/scripts/run.py": "x",
      "skills/a/cache/x.pyc": "x",
    })
    assert.deepEqual(
      bundleOf(dir, ["docs/", "tests/"]).warnings.map((w) => [w.code, w.message]),
      [
        ["SKILL_EXCLUDED_REF", 'skills/a/SKILL.md: evals/cases.json is excluded from the bundle ("*/evals/")'],
        ["SKILL_EXCLUDED_REF", 'skills/a/SKILL.md: docs/img.png is excluded from the bundle ("docs/")'],
        ["SKILL_EXCLUDED_REF", 'skills/a/SKILL.md: docs/guide.md is excluded from the bundle ("docs/")'],
        ["SKILL_EXCLUDED_REF", 'skills/a/SKILL.md: tests is excluded from the bundle ("tests/")'],
        ["SKILL_EXCLUDED_REF", 'skills/a/SKILL.md: cache is excluded from the bundle ("*.pyc")'],
      ],
    )
  })

  test("설정 오류 (모양 · 패턴)", async () => {
    const bad: [unknown, RegExp][] = [
      [[], /skills must be an object/],
      [{ include: [] }, /skills: unknown key: include \(exclude\)/],
      [{ exclude: "docs/" }, /skills\.exclude must be an array of patterns/],
      [{ exclude: ["!docs"] }, /skills\.exclude\[0\] "!docs" ! \(negation\), \[ \] and \\ are not supported/],
      [{ exclude: ["a/../b"] }, /skills\.exclude\[0\] "a\/\.\.\/b" must not contain empty, \. or \.\. segments/],
      [{ exclude: [""] }, /skills\.exclude\[0\] must be a non-empty string/],
      [{ exclude: ["/"] }, /skills\.exclude\[0\] "\/" must name a path/],
    ]
    for (const [i, [value, message]] of bad.entries()) {
      const p = writeProject(`bad-config-${i}`, { "mext.config.ts": `export default { skills: ${JSON.stringify(value)} }\n` })
      await assert.rejects(loadConfig(p), (e: unknown) => e instanceof TypeError && message.test(e.message), JSON.stringify(value))
    }
  })
})
