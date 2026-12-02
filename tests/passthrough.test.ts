import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { claudeTarget, featureCatalog, loadConfig, type PluginConfig } from "@obov/mext"

// 문서화 전 키 통로 (specs/extensions.md §3.5): com.anthropic/manifestExtra · com.openai/manifestExtra · interfaceExtra

let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-passthrough-"))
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

const hasClaude = spawnSync("claude", ["--version"], { encoding: "utf8" }).status === 0
const SKILL = "---\nname: a\ndescription: Does a\n---\nBody\n"
const BASE: PluginConfig = { name: "p", version: "1.0.0", author: { name: "A" } }
const catalog = featureCatalog([])
const text = (bytes: Uint8Array | undefined): string => new TextDecoder().decode(bytes)
const passthrough = (b: { warnings: { code: string; message: string }[] }) => b.warnings.filter((w) => w.code === "PLUGIN_PASSTHROUGH").map((w) => w.message)
const claudePlugin = (extra: Record<string, unknown>, more: Record<string, unknown> = {}): PluginConfig => ({ ...BASE, extensions: { "com.anthropic": { displayName: "P", ...more, manifestExtra: extra } } })

describe("com.anthropic/manifestExtra", () => {
  test("객체 · 배열 · 중첩 값 = plugin.json 최상위, 정식 키 뒤 사전순 (선언 순서 무관 = 같은 바이트). 키마다 경고", () => {
    const dir = writeProject("claude", { "skills/a/SKILL.md": SKILL })
    const one = claudeTarget({ cwd: dir, plugin: claudePlugin({ "x-zeta": [1, "two", { three: null }], "x-alpha": { tier: 1, nested: { list: [true, false] } } }), catalog })
    const two = claudeTarget({ cwd: dir, plugin: claudePlugin({ "x-alpha": { tier: 1, nested: { list: [true, false] } }, "x-zeta": [1, "two", { three: null }] }), catalog })
    assert.deepEqual(one.issues, [])
    const manifest = text(one.files.get(".claude-plugin/plugin.json"))
    assert.equal(manifest, text(two.files.get(".claude-plugin/plugin.json")))
    assert.deepEqual(Object.keys(JSON.parse(manifest) as object), ["name", "displayName", "version", "author", "x-alpha", "x-zeta"])
    assert.deepEqual((JSON.parse(manifest) as Record<string, unknown>)["x-zeta"], [1, "two", { three: null }])
    assert.deepEqual(passthrough(one), [
      'com.anthropic/manifestExtra: "x-alpha" is passed through unchecked (not in the Claude Fields table)',
      'com.anthropic/manifestExtra: "x-zeta" is passed through unchecked (not in the Claude Fields table)',
    ])
    // 빈 객체 = 없음과 같다
    const empty = claudeTarget({ cwd: dir, plugin: claudePlugin({}), catalog })
    assert.equal(text(empty.files.get(".claude-plugin/plugin.json")), text(claudeTarget({ cwd: dir, plugin: { ...BASE, extensions: { "com.anthropic": { displayName: "P" } } }, catalog }).files.get(".claude-plugin/plugin.json")))
    assert.deepEqual(passthrough(empty), [])
  })

  test("아는 키 = INVALID_PLUGIN (덮어쓰지 않는다): 공통 필드 · 내장 기능 · emit 키 · mext 가 만들지 않는 Fields 키", () => {
    const dir = writeProject("conflict", { "skills/a/SKILL.md": SKILL })
    const bundle = claudeTarget({ cwd: dir, plugin: claudePlugin({ version: "9", displayName: "Q", marketplace: {}, hooks: {}, ok: 1 }), catalog })
    assert.deepEqual(bundle.issues.map((i) => [i.code, i.message]), [
      ["INVALID_PLUGIN", 'com.anthropic/manifestExtra: "displayName" is a known plugin.json key; use extensions["com.anthropic"].displayName'],
      ["INVALID_PLUGIN", 'com.anthropic/manifestExtra: "hooks" is a known plugin.json key that mext does not build (specs/extensions.md §5.2)'],
      ["INVALID_PLUGIN", 'com.anthropic/manifestExtra: "marketplace" is a known plugin.json key; use extensions["com.anthropic"].marketplace'],
      ["INVALID_PLUGIN", 'com.anthropic/manifestExtra: "version" is a known plugin.json key; use plugin.version'],
    ])
    assert.equal((JSON.parse(text(bundle.files.get(".claude-plugin/plugin.json"))) as Record<string, unknown>).displayName, "P")
  })

  test("JSON 값이 아님 = 설정 오류 (함수 · undefined · NaN · Date · 순환 참조 · 빈 키)", async () => {
    const bad: [string, RegExp][] = [
      ["{ f: () => 1 }", /f: not a JSON value \(function\)/],
      ["{ u: { deep: [undefined] } }", /u\.deep\[0\]: not a JSON value \(undefined\)/],
      ["{ n: NaN }", /n: not a JSON value \(NaN\)/],
      ["{ d: new Date(0) }", /d: not a JSON value \(Date\)/],
      ["(() => { const c = {}; c.self = c; return { c } })()", /c\.self: not a JSON value \(circular reference\)/],
      ['{ "": 1 }', /keys must be non-empty/],
    ]
    for (const [i, [value, message]] of bad.entries()) {
      const dir = writeProject(`bad-${i}`, {
        "package.json": '{"type":"module"}',
        "mext.config.ts": `export default { plugin: { name: "p", extensions: { "com.anthropic": { manifestExtra: ${value} } } } }\n`,
      })
      await assert.rejects(loadConfig(dir), (e: unknown) => e instanceof Error && message.test(e.message), value)
    }
  })

  test("claude plugin validate (PATH 에 claude 가 있을 때): 통로 키 = 오류 없음", { skip: hasClaude ? false : "claude not on PATH" }, () => {
    const dir = writeProject("validate", { "skills/a/SKILL.md": SKILL })
    const bundle = claudeTarget({ cwd: dir, plugin: claudePlugin({ "x-test": { a: [1] } }), catalog })
    const out = join(dir, "out")
    for (const [file, bytes] of bundle.files) {
      mkdirSync(dirname(join(out, file)), { recursive: true })
      writeFileSync(join(out, file), bytes)
    }
    const v = spawnSync("claude", ["plugin", "validate", "--json", join(out, ".claude-plugin/plugin.json")], { encoding: "utf8", timeout: 60_000 })
    assert.equal(v.status, 0, v.stdout + v.stderr)
    const report = JSON.parse(v.stdout) as { manifest?: { errors?: unknown[] } }
    assert.deepEqual(report.manifest?.errors ?? [], [])
  })
})
