import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { z } from "zod"
import {
  buildProject,
  collectRegistry,
  createRegistry,
  defineCommand,
  defineFeature,
  featureCatalog,
  loadConfig,
  withViews,
  type BuildManifest,
  type Command,
  type Feature,
  type Registry,
} from "@obov/mext"
import { loadBuild } from "@obov/mext/start"
import { CLIENT_CAPABILITIES_KEY, legacyRpc, readRpc, result, rpc, withHttp, type RpcOptions } from "./support/boundary.ts"

// 기능 카탈로그 (specs/extensions.md §2 ~ §4) 단계 A1: defineFeature · 명령어 extensions 검사 (INVALID_EXTENSION) · 별칭 ·
// 도구 _meta 출력 · 클라이언트 선언 조건 · manifest → mext start · mext.config.ts plugin · features 검사

const root = join(import.meta.dirname, "..")
let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-extensions-"))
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

const execute = () => ({ ok: true })
const cmd = (extra: Record<string, unknown> = {}): Command => defineCommand({ description: "x", input: z.object({}), execute, ...extra } as never)

/** 시험용 기능: com.example/badge (requires com.example/host) · com.example/tag (조건 없음) · com.example/alias (ui.badge 별칭) */
const badge = defineFeature({
  id: "com.example/badge",
  scope: "command",
  status: "vendor",
  declare: z.enum(["new", "beta"]),
  validate: (value, { command }) => (value === "beta" && !command.readOnly ? ["beta needs a readOnly command"] : []),
  emit: { "com.example": { toolMeta: (value) => ({ "example/ui": { badge: value } }), requires: ["com.example/host"] } },
  checks: (tool) => (tool._meta?.["example/ui"] === undefined ? [] : ["checked"]),
})
const tag = defineFeature({
  id: "com.example/tag",
  scope: "command",
  status: "proposed",
  declare: z.string().min(1),
  aliases: [{ path: "ui.tag", deprecated: true }],
  emit: {
    "com.example": { toolMeta: (value) => ({ "example/ui": { tag: value } }) },
    mcp: { toolMeta: (value) => ({ ui: { tag: value } }) },
  },
})
const features = [badge, tag] as Feature[]

function issuesOf(command: Command, extra: readonly Feature[] = features): [string, string][] {
  return collectRegistry({ commands: [{ id: "a.b", file: "a/b.ts", command }], features: extra }).issues.map((i) => [i.code, i.message])
}

describe("defineFeature", () => {
  test("형식 오류 = TypeError (id · scope · status · declare · emit · alias)", () => {
    const base = { id: "com.example/x", scope: "command", status: "vendor", declare: z.string(), emit: {} }
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ id: "example/x" }, /must be "<reverse-domain namespace>\/<key>"/],
      [{ id: "com.example" }, /must be "<reverse-domain namespace>\/<key>"/],
      [{ scope: "tool" }, /scope must be "command", "plugin" or "server"/],
      [{ status: "draft" }, /status must be "vendor", "proposed" or "standard"/],
      [{ declare: {} }, /declare must be a Zod schema/],
      [{ emit: { openai: {} } }, /emit namespace "openai" must be "mcp" or a reverse-domain name/],
      [{ scope: "plugin", emit: { "com.example": { toolMeta: () => ({}) } } }, /toolMeta must be a function \(scope "command"\)/],
      [{ emit: { "com.example": { requires: "x" } } }, /requires must be an array/],
      [{ emit: { "com.example": { capability: () => ({}) } } }, /capability must be a function \(scope "server"\)/],
      [{ scope: "server", validate: () => [] }, /validate · aliases are for scope "command"/],
      [{ aliases: [{ path: "entrypoints" }] }, /alias path must be "ui.<key>"/],
      [{ source: "http://x" }, /source must be an https URL/],
    ]
    for (const [patch, message] of cases) assert.throws(() => defineFeature({ ...base, ...patch } as never), (e: Error) => e instanceof TypeError && message.test(e.message), JSON.stringify(patch))
  })

  test("카탈로그 = 내장 + 프로젝트 (id 순). 같은 id = TypeError", () => {
    const ids = [...featureCatalog(features).keys()]
    assert.deepEqual(ids, [...ids].sort())
    assert.ok(ids.includes("com.example/badge") && ids.includes("com.openai/interface"))
    assert.throws(() => featureCatalog([badge, badge]), /feature com\.example\/badge is defined twice/)
    const shadow = defineFeature({ id: "com.openai/interface", scope: "plugin", status: "vendor", declare: z.object({}), emit: {} })
    assert.throws(() => featureCatalog([shadow]), /com\.openai\/interface is defined twice \(built in\)/)
  })
})

describe("명령어 extensions 검사 (§2.1)", () => {
  test("모르는 namespace · key · scope · 스키마 · validate · 별칭 충돌 = INVALID_EXTENSION", () => {
    const ui = { entry: "./v.html" }
    assert.deepEqual(issuesOf(cmd({ ui, extensions: { "com.other": { x: 1 } } })), [
      ["INVALID_EXTENSION", 'extensions: unknown namespace "com.other" (add a feature with defineFeature in mext.config.ts features)'],
    ])
    assert.deepEqual(issuesOf(cmd({ ui, extensions: { "com.example": { badg: "new" } } })), [["INVALID_EXTENSION", 'extensions["com.example"]: unknown key "badg"']])
    assert.deepEqual(issuesOf(cmd({ ui, extensions: { "com.openai": { interface: {} } } })), [
      ["INVALID_EXTENSION", 'extensions["com.openai"].interface is a plugin feature (mext.config.ts plugin.extensions)'],
    ])
    assert.match(issuesOf(cmd({ ui, extensions: { "com.example": { badge: "old" } } }))[0]![1], /^extensions\["com\.example"\]\.badge: Invalid option/)
    assert.deepEqual(issuesOf(cmd({ ui, extensions: { "com.example": { badge: "beta" } } })), [
      ["INVALID_EXTENSION", 'extensions["com.example"].badge: beta needs a readOnly command'],
    ])
    assert.deepEqual(issuesOf(cmd({ ui: { ...ui, tag: "t" } as never, extensions: { "com.example": { tag: "t" } } }), [badge, tag]).filter(([c]) => c === "INVALID_EXTENSION"), [
      ["INVALID_EXTENSION", 'ui.tag and extensions["com.example"].tag declare the same thing; keep extensions["com.example"].tag'],
    ])
    assert.deepEqual(issuesOf(cmd({ extensions: "x" })), [["INVALID_EXTENSION", 'extensions must be an object ({ "<namespace>": { <key>: value } })']])
    // 빈 객체 = 없음
    assert.deepEqual(issuesOf(cmd({ extensions: { "com.example": {} } })), [])
  })

  test("_meta 출력 충돌 · 예약 키 = INVALID_EXTENSION", () => {
    const writes = (id: string, meta: Record<string, unknown>): Feature =>
      defineFeature({ id, scope: "command", status: "vendor", declare: z.literal(true), emit: { "com.example": { toolMeta: () => meta } } }) as Feature
    const a = writes("com.example/a", { "example/ui": { same: 1 } })
    const b = writes("com.example/b", { "example/ui": { same: 2 } })
    const mext = writes("com.example/m", { "dev.mext/command": {} })
    const uri = writes("com.example/u", { ui: { resourceUri: "ui://x" } })
    const on = { ui: { entry: "./v.html" } }
    assert.deepEqual(issuesOf(cmd({ ...on, extensions: { "com.example": { a: true, b: true } } }), [a, b]), [
      ["INVALID_EXTENSION", 'com.example/b: _meta["example/ui"].same is also written by com.example/a'],
    ])
    assert.deepEqual(issuesOf(cmd({ ...on, extensions: { "com.example": { m: true } } }), [mext]), [["INVALID_EXTENSION", 'com.example/m: _meta["dev.mext/command"] is reserved for mext']])
    assert.deepEqual(issuesOf(cmd({ ...on, extensions: { "com.example": { u: true } } }), [uri]), [["INVALID_EXTENSION", "com.example/u: _meta.ui.resourceUri is written by the ui field"]])
  })

  test("정규형 · featureMeta (기능 id · 출력 namespace 순) · deprecated 별칭 = 같은 값 + 경고", () => {
    const { registry, issues } = collectRegistry({
      commands: [
        { id: "a.one", file: "a/one.ts", command: cmd({ readOnly: true, ui: "./v.html", extensions: { "com.example": { tag: "t", badge: "beta" } } }) },
        { id: "a.two", file: "a/two.ts", command: cmd({ ui: { entry: "./v.html", tag: "old" } as never }) },
        { id: "a.three", file: "a/three.ts", command: cmd() },
      ],
      features,
    })
    assert.deepEqual(issues, [])
    const one = registry.commands.get("a.one")!
    assert.deepEqual(Object.keys(one.extensions!["com.example"]!), ["badge", "tag"])
    assert.deepEqual(one.featureMeta, [
      { feature: "com.example/badge", namespace: "com.example", meta: { "example/ui": { badge: "beta" } }, requires: ["com.example/host"] },
      { feature: "com.example/tag", namespace: "com.example", meta: { "example/ui": { tag: "t" } } },
      { feature: "com.example/tag", namespace: "mcp", meta: { ui: { tag: "t" } } },
    ])
    assert.deepEqual(registry.commands.get("a.two")!.extensions, { "com.example": { tag: "old" } })
    assert.deepEqual(registry.commands.get("a.two")!.deprecatedAliases, [["ui.tag", "com.example/tag"]])
    const three = registry.commands.get("a.three")!
    assert.equal("extensions" in three || "featureMeta" in three, false)
  })
})

describe("도구 _meta 출력 · 클라이언트 조건 (§4)", () => {
  const APPS = { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } }
  const HOST = { [CLIENT_CAPABILITIES_KEY]: { extensions: { ...APPS, "com.example/host": {} } } }
  const PLAIN = { [CLIENT_CAPABILITIES_KEY]: { extensions: APPS } }
  const registry = (): Registry =>
    withViews(
      createRegistry({
        commands: [
          { id: "a.one", file: "a/one.ts", command: cmd({ readOnly: true, ui: "./v.html", extensions: { "com.example": { badge: "new", tag: "t" } } }) },
          { id: "a.two", file: "a/two.ts", command: cmd({ ui: "./v.html" }) },
        ],
        features,
      }),
      { html: async (id) => `<p>${id}</p>` },
    )
  const toolsOf = async (url: string, options: RpcOptions = {}) =>
    Object.fromEntries((await result<{ tools: { name: string; _meta?: Record<string, any> }[] }>(await rpc(url, "tools/list", {}, options))).tools.map((t) => [t.name, t._meta]))

  test("선언 클라이언트 = 전부 · 미선언 = 그 기능 키만 빠짐 · 2025 HTTP (판정 불가) = 전부. 다른 _meta · 도구 그대로", async () => {
    for (const mode of ["execute", "command"] as const) {
      await withHttp({ registry: registry(), name: "ex", tools: mode }, async (server) => {
        const declared = await toolsOf(server.url, { meta: HOST })
        assert.deepEqual(declared["a.one"]!["example/ui"], { badge: "new", tag: "t" }, mode)
        assert.deepEqual(declared["a.one"]!.ui, { resourceUri: "ui://ex/a.one", tag: "t" }, mode)
        assert.ok(declared["a.one"]!["dev.mext/command"], mode)
        assert.equal("example/ui" in declared["a.two"]!, false, mode)
        const plain = await toolsOf(server.url, { meta: PLAIN })
        assert.deepEqual(plain["a.one"]!["example/ui"], { tag: "t" }, mode)
        assert.deepEqual(Object.keys(plain).sort(), Object.keys(declared).sort(), mode)
        const legacy = await readRpc(await legacyRpc(server.url, "tools/list", {}))
        assert.deepEqual(legacy.result.tools.find((t: { name: string }) => t.name === "a.one")._meta["example/ui"], { badge: "new", tag: "t" }, mode)
      })
    }
  })

  test("toolMeta 기능 + 자기 도구 없음 (execute · ui 없음) = INVALID_EXTENSION. tools command = 통과", async () => {
    const project = (name: string, extra: string): string =>
      writeProject(name, {
        "package.json": JSON.stringify({ name: "x", type: "module", dependencies: { "@obov/mext": "*", zod: "*" } }),
        "mext.config.ts": featureConfig(extra),
        "commands/a/b.ts": `import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand({ description: "b", input: z.object({}), extensions: { "com.example": { tag: "t" } }, execute: () => 1 })\n`,
      })
    await assert.rejects(buildProject({ cwd: project("no-own-tool", "") }), (e: Error & { issues?: { code: string; message: string }[] }) => {
      assert.deepEqual(e.issues?.map((i) => [i.code, i.message]), [
        ["INVALID_EXTENSION", 'com.example/tag needs its own tool: add ui to the command or set tools: "command" (specs/extensions.md §4)'],
      ])
      return true
    })
    await buildProject({ cwd: project("own-tool", 'tools: "command",') })
  })

  test("mext build manifest commands[].extensions · featureMeta → mext start 같은 _meta (features 를 읽지 않는다). deprecated 별칭 = EXTENSION_ALIAS", async () => {
    const dir = writeProject("built", {
      "package.json": JSON.stringify({ name: "x", type: "module", dependencies: { "@obov/mext": "*", zod: "*" } }),
      "mext.config.ts": featureConfig(""),
      "commands/a/one.ts": `import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand({ description: "one", input: z.object({}), readOnly: true, ui: "./_v.html", extensions: { "com.example": { tag: "t" } }, execute: () => 1 })\n`,
      "commands/a/two.ts": `import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand({ description: "two", input: z.object({}), ui: { entry: "./_v.html", tag: "old" }, execute: () => 2 })\n`,
      "commands/a/_v.html": "<!doctype html><p>v</p>\n",
    })
    const built = await buildProject({ cwd: dir })
    assert.deepEqual(built.warnings.filter((w) => w.code === "EXTENSION_ALIAS").map((w) => w.message), ['a.two: ui.tag is deprecated; use extensions["com.example"].tag'])
    const manifest = JSON.parse(readFileSync(join(dir, ".mext/manifest.json"), "utf8")) as BuildManifest
    assert.deepEqual(manifest.commands.map((c) => c.extensions), [{ "com.example": { tag: "t" } }, { "com.example": { tag: "old" } }])
    assert.deepEqual(manifest.commands[0]!.featureMeta!.map((e) => e.namespace), ["com.example", "mcp"])
    const { registry } = await loadBuild(join(dir, ".mext"))
    await withHttp({ registry, name: "mext", tools: "execute" }, async (server) => {
      const meta = Object.fromEntries((await result<{ tools: { name: string; _meta?: Record<string, any> }[] }>(await rpc(server.url, "tools/list", {}, { meta: { [CLIENT_CAPABILITIES_KEY]: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } } } }))).tools.map((t) => [t.name, t._meta]))
      assert.deepEqual(meta["a.one"]!["example/ui"], { tag: "t" })
      assert.deepEqual(meta["a.two"]!.ui, { resourceUri: "ui://mext/a.two", tag: "old" })
    })
  })

  test("extensions 없는 프로젝트 = manifest 명령어에 extensions · featureMeta 키 없음", async () => {
    const dir = writeProject("plain", {
      "package.json": JSON.stringify({ name: "x", type: "module", dependencies: { "@obov/mext": "*", zod: "*" } }),
      "commands/a/b.ts": `import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand({ description: "b", input: z.object({}), execute: () => 1 })\n`,
    })
    await buildProject({ cwd: dir })
    const manifest = JSON.parse(readFileSync(join(dir, ".mext/manifest.json"), "utf8")) as BuildManifest
    assert.deepEqual(Object.keys(manifest.commands[0]!).filter((k) => k === "extensions" || k === "featureMeta"), [])
  })
})

/** features (tag 기능) 를 쓰는 mext.config.ts */
function featureConfig(extra: string): string {
  return [
    `import { z } from "zod"`,
    `import { defineConfig, defineFeature } from "@obov/mext"`,
    `const tag = defineFeature({ id: "com.example/tag", scope: "command", status: "proposed", declare: z.string().min(1), aliases: [{ path: "ui.tag", deprecated: true }],`,
    `  emit: { "com.example": { toolMeta: (v) => ({ "example/ui": { tag: v } }) }, mcp: { toolMeta: (v) => ({ ui: { tag: v } }) } } })`,
    `export default defineConfig({ ${extra} features: [tag] })`,
    "",
  ].join("\n")
}

describe("mext.config.ts plugin · features (§2.2 · §2.3)", () => {
  test("형식 오류 = 설정 오류. 정상 = 그대로", async () => {
    const cases: [string, RegExp][] = [
      ['{ plugin: { name: "x", interface: {} } }', /plugin\.interface belongs under plugin\.extensions\["com\.openai"\]/],
      ['{ plugin: { name: "x", mcpServers: {} } }', /plugin\.mcpServers belongs under plugin\.extensions\["com\.openai"\]/],
      ['{ plugin: { name: "My Plugin" } }', /plugin\.name must be lowercase letters, digits/],
      ['{ plugin: { name: "a--b" } }', /plugin\.name must be lowercase letters, digits/],
      ['{ plugin: { name: "x", tags: [] } }', /unknown plugin key: tags/],
      ['{ plugin: { name: "x", version: "" } }', /plugin\.version must be a non-empty string/],
      ['{ plugin: { name: "x", author: { name: "a", twitter: "b" } } }', /plugin\.author: unknown key: twitter/],
      ['{ plugin: { name: "x", mcp: { url: "http://example.com/mcp" } } }', /plugin\.mcp\.url must be an https URL/],
      ['{ plugin: { name: "x", extensions: { "com.openai": { interface: { category: "Games" } } } } }', /plugin\.extensions\["com\.openai"\]\.interface\.category: Invalid option/],
      ['{ plugin: { name: "x", extensions: { "com.openai": { interface: { logo: "assets/logo.png" } } } } }', /interface\.logo: must be a "\.\/" relative path/],
      ['{ plugin: { name: "x", extensions: { "com.openai": { interface: { websiteURL: "http://x.com" } } } } }', /interface\.websiteURL: must be an https URL/],
      ['{ plugin: { name: "x", extensions: { "com.openai": { interface: { title: "x" } } } } }', /interface: Unrecognized key/],
      ['{ plugin: { name: "x", extensions: { "com.openai": { apps: {} } } } }', /apps: must map at least one alias to \{ id \}/],
      ['{ plugin: { name: "x", extensions: { "com.openai": { hooks: "./h.json" } } } }', /plugin\.extensions\["com\.openai"\]: unknown key "hooks"/],
      ["{ features: {} }", /features must be an array of defineFeature results/],
      ["{ features: [{ id: 'com.x/y' }] }", /features must be defineFeature results/],
    ]
    for (const [i, [value, message]] of cases.entries()) {
      const dir = writeProject(`config-${i}`, { "mext.config.ts": `export default ${value}\n` })
      await assert.rejects(loadConfig(dir), (e: Error) => e instanceof TypeError && message.test(e.message), value)
    }
    const ok = writeProject("config-ok", {
      "mext.config.ts": `export default { plugin: { name: "todo", version: "1.0.0", author: { name: "A" }, keywords: ["a"], mcp: { url: "https://todo.example.com/mcp" },
        extensions: { "com.openai": { interface: { displayName: "Todo", category: "Productivity", logo: "./assets/logo.png", defaultPrompt: ["a"] }, apps: { todo: { id: "asdk_app_1" } } } } } }\n`,
    })
    assert.equal((await loadConfig(ok)).plugin?.name, "todo")
  })
})

describe("com.openai/displayModes (§3.3, UI 자원 출력)", () => {
  const display = (value: unknown, ui: unknown = { entry: "./v.html", csp: { connectDomains: ["https://api.example"] } }) =>
    issuesOf(cmd({ ui, extensions: { "com.openai": { displayModes: value } } }), [])

  test("선언 오류 = INVALID_EXTENSION (pip · 빈 배열 · 중복 · preferred 밖 · 빈 객체 · 모르는 키 · ui.entry 없음)", () => {
    const at = 'extensions["com.openai"].displayModes'
    assert.match(display({ availableDisplayModes: ["pip"] })[0]![1], /^extensions\["com\.openai"\]\.displayModes\.availableDisplayModes\.0: Invalid option/)
    assert.deepEqual(display({ availableDisplayModes: [] }), [["INVALID_EXTENSION", `${at}.availableDisplayModes: must not be empty (omit it to support every mode)`]])
    assert.deepEqual(display({ availableDisplayModes: ["inline", "inline"] }), [["INVALID_EXTENSION", `${at}.availableDisplayModes: has duplicates`]])
    assert.deepEqual(display({ availableDisplayModes: ["inline"], preferredDisplayMode: "fullscreen" }), [
      ["INVALID_EXTENSION", `${at}.preferredDisplayMode: must be one of availableDisplayModes`],
    ])
    assert.deepEqual(display({}), [["INVALID_EXTENSION", `${at}: needs availableDisplayModes or preferredDisplayMode`]])
    assert.match(display({ preferred: "inline" })[0]![1], /displayModes: Unrecognized key/)
    assert.deepEqual(display({ preferredDisplayMode: "inline" }, { visibility: ["app"] }), [["INVALID_EXTENSION", `${at}: needs ui.entry (there is no UI resource)`]])
    assert.deepEqual(display({ availableDisplayModes: ["inline", "fullscreen"], preferredDisplayMode: "inline" }), [])
  })

  test("resources/read content item _meta = ui + openai/ui (선언 값). 도구 _meta · resources/list 에는 없다. 자기 도구 검사 대상 아님", async () => {
    const value = { availableDisplayModes: ["inline", "fullscreen"], preferredDisplayMode: "inline" }
    const registry = withViews(
      createRegistry({
        commands: [
          {
            id: "a.one",
            file: "a/one.ts",
            command: cmd({ readOnly: true, ui: { entry: "./v.html", prefersBorder: true }, extensions: { "com.openai": { displayModes: value, entrypoints: ["global"] } } }),
          },
        ],
      }),
      { html: async (id) => `<p>${id}</p>` },
    )
    const entry = registry.commands.get("a.one")!
    assert.deepEqual(entry.featureMeta?.map((e) => [e.feature, e.on ?? "tool"]), [
      ["com.openai/displayModes", "uiResource"],
      ["com.openai/entrypoints", "tool"],
    ])
    await withHttp({ registry, name: "ex", tools: "execute" }, async (server) => {
      const apps = { meta: { [CLIENT_CAPABILITIES_KEY]: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } } } }
      const read = await result<{ contents: { _meta?: Record<string, unknown> }[] }>(
        await rpc(server.url, "resources/read", { uri: "ui://ex/a.one" }, { ...apps, headers: { "Mcp-Name": "ui://ex/a.one" } }),
      )
      assert.deepEqual(read.contents[0]!._meta, { ui: { prefersBorder: true }, "openai/ui": value })
      const listed = await result<{ resources: { uri: string; _meta?: Record<string, unknown> }[] }>(await rpc(server.url, "resources/list", {}, apps))
      assert.deepEqual(listed.resources.find((r) => r.uri === "ui://ex/a.one")?._meta, { ui: { prefersBorder: true } })
      const tools = await result<{ tools: { name: string; _meta?: Record<string, unknown> }[] }>(await rpc(server.url, "tools/list", {}, apps))
      assert.deepEqual(tools.tools.find((t) => t.name === "a.one")?._meta?.["openai/ui"], { entrypoints: [{ type: "global" }] })
    })
    // ui._meta 쓰기 = 충돌
    const owner = defineFeature({ id: "com.example/ui", scope: "command", status: "vendor", declare: z.literal(true), emit: { "com.example": { resourceMeta: () => ({ ui: { x: 1 } }) } } }) as Feature
    assert.deepEqual(issuesOf(cmd({ ui: "./v.html", extensions: { "com.example": { ui: true } } }), [owner]), [
      ["INVALID_EXTENSION", "com.example/ui: UI resource _meta.ui is written by the ui field"],
    ])
  })

  test("mext build → mext start (loadBuild) 같은 UI 자원 _meta. dispatcher 모드 (자기 도구 없음) 도 빌드 통과", async () => {
    const dir = writeProject("display-built", {
      "package.json": JSON.stringify({ name: "x", type: "module", dependencies: { "@obov/mext": "*", zod: "*" } }),
      "mext.config.ts": `export default { mcp: { name: "d" } }\n`,
      "commands/a/one.ts": `import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand({ description: "one", input: z.object({}), readOnly: true, ui: "./_v.html", extensions: { "com.openai": { displayModes: { preferredDisplayMode: "fullscreen" } } }, execute: () => 1 })\n`,
      "commands/a/_v.html": "<!doctype html><p>v</p>\n",
    })
    await buildProject({ cwd: dir })
    const manifest = JSON.parse(readFileSync(join(dir, ".mext/manifest.json"), "utf8")) as BuildManifest
    assert.deepEqual(manifest.commands[0]!.featureMeta, [{ feature: "com.openai/displayModes", namespace: "com.openai", meta: { "openai/ui": { preferredDisplayMode: "fullscreen" } }, on: "uiResource" }])
    const { registry } = await loadBuild(join(dir, ".mext"))
    await withHttp({ registry, name: "d", tools: "execute" }, async (server) => {
      const read = await result<{ contents: { _meta?: Record<string, unknown> }[] }>(await rpc(server.url, "resources/read", { uri: "ui://d/a.one" }, { headers: { "Mcp-Name": "ui://d/a.one" } }))
      assert.deepEqual(read.contents[0]!._meta, { "openai/ui": { preferredDisplayMode: "fullscreen" } })
    })
  })

  test("checks: UI 자원 content item 의 openai/ui 점검 (resource 없음 = 점검 없음)", () => {
    const feature = featureCatalog().get("com.openai/displayModes")!
    const tool = { name: "a.one" }
    assert.deepEqual(feature.checks!(tool), [])
    assert.deepEqual(feature.checks!(tool, { resource: { _meta: { "openai/ui": { availableDisplayModes: ["inline"], preferredDisplayMode: "inline" } } } }), [])
    assert.deepEqual(feature.checks!(tool, { resource: { _meta: { "openai/ui": { availableDisplayModes: ["pip", "inline"], preferredDisplayMode: "fullscreen" } } } }), [
      'displayModes: "pip" is not a ChatGPT display mode (inline · fullscreen)',
      'displayModes: preferredDisplayMode "fullscreen" is not in availableDisplayModes',
    ])
  })
})
