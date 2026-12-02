import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { claudeTarget, featureCatalog, loadConfig, openAiTarget, runCli, type CliIo, type PluginConfig } from "@obov/mext"

// 문서화 전 키 통로 (specs/extensions.md §3.5): com.anthropic/manifestExtra · com.openai/manifestExtra · interfaceExtra

const root = join(import.meta.dirname, "..")
let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-passthrough-"))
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

describe("com.openai/manifestExtra · interfaceExtra", () => {
  const LOGO = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"/>\n'
  const plugin = (openai: Record<string, unknown>): PluginConfig => ({ ...BASE, extensions: { "com.openai": openai } })

  test("extensions[\"com.openai\"] · interface 의 정식 키 뒤 사전순 (Agent Plugins 최상위 아님). 모든 묶음. 키마다 경고", () => {
    const dir = writeProject("openai", { "skills/a/SKILL.md": SKILL, "logo.svg": LOGO })
    const openai = { interface: { displayName: "P", logo: "./logo.svg", composerIcon: "./logo.svg" }, manifestExtra: { "x-zeta": [1], "x-alpha": { a: { b: null } } }, interfaceExtra: { "x-badge": "beta", "x-a": 1 } }
    for (const bundle of [undefined, "upload", "local", "portal"] as const) {
      const built = openAiTarget({ cwd: dir, plugin: { ...plugin(openai), ...(bundle === "local" ? { mcp: { url: "https://x.example.com/mcp" } } : {}) }, catalog, ...(bundle ? { bundle } : {}) })
      const manifest = JSON.parse(text(built.files.get("plugin.json"))) as Record<string, unknown> & { extensions: { "com.openai": Record<string, unknown> & { interface: Record<string, unknown> } } }
      assert.deepEqual(Object.keys(manifest).filter((k) => k.startsWith("x-")), [], String(bundle))
      assert.deepEqual(Object.keys(manifest.extensions["com.openai"]), ["interface", "x-alpha", "x-zeta"], String(bundle))
      assert.deepEqual(Object.keys(manifest.extensions["com.openai"].interface), ["displayName", "composerIcon", "logo", "x-a", "x-badge"], String(bundle))
      assert.deepEqual(manifest.extensions["com.openai"]["x-alpha"], { a: { b: null } })
      assert.ok(!built.issues.some((i) => i.message.includes("passthrough") || i.message.includes("x-")), JSON.stringify(built.issues))
      assert.deepEqual(passthrough(built), [
        'com.openai/manifestExtra: "x-alpha" is passed through unchecked (not a known com.openai key)',
        'com.openai/manifestExtra: "x-zeta" is passed through unchecked (not a known com.openai key)',
        'com.openai/interfaceExtra: "x-a" is passed through unchecked (not a known interface key)',
        'com.openai/interfaceExtra: "x-badge" is passed through unchecked (not a known interface key)',
      ])
    }
    // interface 선언 없음 = 통로 키만으로 interface
    const only = openAiTarget({ cwd: dir, plugin: plugin({ interfaceExtra: { "x-badge": "beta" } }), catalog })
    assert.deepEqual((JSON.parse(text(only.files.get("plugin.json"))) as { extensions: Record<string, unknown> }).extensions, { "com.openai": { interface: { "x-badge": "beta" } } })
  })

  test("아는 키 = INVALID_PLUGIN: 내장 com.openai 기능 · interface 키", () => {
    const dir = writeProject("openai-conflict", { "skills/a/SKILL.md": SKILL })
    const built = openAiTarget({ cwd: dir, plugin: plugin({ interface: { displayName: "P" }, manifestExtra: { apps: {}, interface: {} }, interfaceExtra: { category: "x", displayName: "Q" } }), catalog })
    assert.deepEqual(built.issues.map((i) => [i.code, i.message]), [
      ["INVALID_PLUGIN", 'com.openai/manifestExtra: "apps" is a known com.openai key; use extensions["com.openai"].apps'],
      ["INVALID_PLUGIN", 'com.openai/manifestExtra: "interface" is a known com.openai key; use extensions["com.openai"].interface'],
      ["INVALID_PLUGIN", 'com.openai/interfaceExtra: "category" is a known interface key; use extensions["com.openai"].interface.category'],
      ["INVALID_PLUGIN", 'com.openai/interfaceExtra: "displayName" is a known interface key; use extensions["com.openai"].interface.displayName'],
    ])
  })
})

describe("mext test: 통로 = info · claude 체크리스트", () => {
  test("단계 1 = info (warn 아님), claude 수동 체크리스트에 Unrecognized field 안내", async () => {
    const dir = writeProject("cli", {
      "package.json": '{"type":"module"}',
      "skills/a/SKILL.md": SKILL,
      "mext.config.ts": `export default { plugin: { name: "p", version: "1.0.0", author: { name: "A" }, extensions: { "com.anthropic": { manifestExtra: { "x-test": { a: 1 } } }, "com.openai": { interfaceExtra: { "x-badge": "beta" } } } } }\n`,
    })
    let stdout = ""
    const io: Partial<CliIo> = { cwd: dir, isTTY: false, env: {}, stdin: Readable.from([]), stdout: { write: (s: string) => (stdout += s) }, stderr: { write: () => true } }
    const code = await runCli(["test", "--target", "all", "--json", "--no-claude", "--no-codex"], io)
    assert.equal(code, 0, stdout)
    const report = JSON.parse(stdout) as { steps: { target: string; name: string; items: { status: string; message: string }[] }[] }
    const items = (target: string, name: string) => report.steps.find((s) => s.target === target && s.name === name)!.items
    assert.deepEqual(items("claude", "artifacts").filter((i) => i.message.startsWith("PLUGIN_PASSTHROUGH")).map((i) => i.status), ["info"])
    assert.deepEqual(items("openai", "artifacts").filter((i) => i.message.startsWith("PLUGIN_PASSTHROUGH")).map((i) => i.status), ["info"])
    assert.ok(items("claude", "manual").some((i) => i.message === "claude plugin validate reports Unrecognized field for passthrough keys (x-test): expected"))
  })
})
