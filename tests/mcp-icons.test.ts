import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { buildProject, collectRegistry, defineCommand, loadConfig, loadRegistry, type Registry } from "@obov/mext"
import { loadBuild } from "@obov/mext/start"
import { legacyRpc, readRpc, rpc, withHttp } from "./support/boundary.ts"

// 명령어 title · icons, 서버 mcp.icons (specs/mext.md §4 아이콘 · §6 · §12.2): 도구 title · annotations.title · icons, serverInfo.icons.
// 상대 경로 = data: URI 인라인 (dev = 로드 때, start = 빌드 manifest)

const root = join(import.meta.dirname, "..")
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7"/></svg>'
const dataSvg = `data:image/svg+xml;base64,${Buffer.from(SVG).toString("base64")}`

let tmp: string
let project: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-icons-"))
  project = join(tmp, "project")
  mkdirSync(join(project, "commands/demo"), { recursive: true })
  mkdirSync(join(project, "assets"))
  symlinkSync(join(root, "node_modules"), join(project, "node_modules"), "dir")
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "icons-project", type: "module", dependencies: { "@obov/mext": "*", zod: "*" } }))
  writeFileSync(join(project, "assets/server.svg"), SVG)
  writeFileSync(join(project, "commands/demo/open.svg"), SVG)
  writeFileSync(
    join(project, "mext.config.ts"),
    'import { defineConfig } from "@obov/mext"\nexport default defineConfig({ tools: "command", mcp: { name: "demo", icons: [{ src: "./assets/server.svg", sizes: ["any"] }] } })\n',
  )
  writeFileSync(
    join(project, "commands/demo/open.ts"),
    [
      'import { z } from "zod"',
      'import { defineCommand } from "@obov/mext"',
      "export default defineCommand({",
      '  description: "Open the demo", title: "Demo",',
      '  icons: [{ src: "./open.svg", sizes: ["any"] }, { src: "https://example.com/dark.png", mimeType: "image/png", sizes: ["48x48"], theme: "dark" }],',
      "  input: z.object({}), readOnly: true, execute: () => ({ ok: true }),",
      "})",
      "",
    ].join("\n"),
  )
  writeFileSync(
    join(project, "commands/demo/plain.ts"),
    'import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand({ description: "Plain", input: z.object({}), readOnly: true, execute: () => 1 })\n',
  )
})
after(() => rmSync(tmp, { recursive: true, force: true }))

const OPEN_ICONS = [
  { src: dataSvg, sizes: ["any"], mimeType: "image/svg+xml" },
  { src: "https://example.com/dark.png", mimeType: "image/png", sizes: ["48x48"], theme: "dark" },
]
const SERVER_ICONS = [{ src: dataSvg, sizes: ["any"], mimeType: "image/svg+xml" }]

async function checkServer(registry: Registry, icons: readonly unknown[] | undefined): Promise<void> {
  await withHttp({ registry, tools: "command", name: "demo", ...(icons ? { icons: icons as never } : {}) }, async ({ url }) => {
    const listed = await readRpc(await rpc(url, "tools/list"))
    const tools = Object.fromEntries(listed.result.tools.map((t: any) => [t.name, t]))
    assert.deepEqual([tools["demo.open"].title, tools["demo.open"].annotations.title, tools["demo.open"].icons], ["Demo", "Demo", OPEN_ICONS])
    // title 없음 = ID, icons 없음
    assert.deepEqual([tools["demo.plain"].title, tools["demo.plain"].annotations.title, "icons" in tools["demo.plain"]], ["demo.plain", "demo.plain", false])
    // 2026-07-28 = 결과 _meta serverInfo
    assert.deepEqual(listed.result._meta["io.modelcontextprotocol/serverInfo"].icons, SERVER_ICONS)
    const discovered = await readRpc(await rpc(url, "server/discover"))
    assert.deepEqual(discovered.result._meta["io.modelcontextprotocol/serverInfo"].icons, SERVER_ICONS)
    // 2025 = initialize serverInfo
    const init = await readRpc(await legacyRpc(url, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } }))
    assert.deepEqual(init.result.serverInfo.icons, SERVER_ICONS)
  })
}

describe("명령어 title · icons, 서버 mcp.icons", () => {
  test("소스 (mext dev 경로): 도구 title · annotations.title · icons (상대 경로 = data: URI 인라인, https 그대로), title 없음 = ID. serverInfo.icons 2025 · 2026-07-28", async () => {
    const config = await loadConfig(project)
    assert.deepEqual(config.mcp?.icons, SERVER_ICONS)
    const registry = await loadRegistry(join(project, "commands"))
    assert.deepEqual(registry.commands.get("demo.open")?.icons, OPEN_ICONS)
    await checkServer(registry, config.mcp?.icons)
  })

  test("빌드 → 시작 (mext start 경로): manifest commands[].title · icons · mcpIcons = 인라인 값. 원본 아이콘 파일 없이 같은 tools/list", async () => {
    const outDir = join(project, ".mext")
    const built = await buildProject({ cwd: project, outDir })
    const open = built.manifest.commands.find((c) => c.id === "demo.open")!
    assert.deepEqual([open.title, open.icons], ["Demo", OPEN_ICONS])
    assert.deepEqual(built.manifest.mcpIcons, SERVER_ICONS)
    rmSync(join(project, "assets/server.svg"))
    try {
      const loaded = await loadBuild(outDir)
      assert.deepEqual(loaded.config.mcp?.icons, SERVER_ICONS)
      await checkServer(loaded.registry, loaded.config.mcp?.icons)
    } finally {
      writeFileSync(join(project, "assets/server.svg"), SVG)
    }
  })

  test("execute 노출: dispatcher 도구 title 그대로 (\"Execute\"), ui 없는 명령어는 도구가 없다", async () => {
    const registry = await loadRegistry(join(project, "commands"))
    await withHttp({ registry }, async ({ url }) => {
      const tools = (await readRpc(await rpc(url, "tools/list"))).result.tools
      assert.deepEqual(tools.map((t: any) => [t.name, t.annotations.title, "icons" in t]), [["execute", "Execute", false]])
    })
  })

  test("defineCommand 형식 오류 = TypeError (빈 title · src · https 아닌 URL · 모르는 확장자 · 모르는 키 · sizes · theme · mimeType)", () => {
    const base = { description: "x", input: z.object({}), execute: () => 1 }
    const bad: [unknown, RegExp][] = [
      [{ title: " " }, /title must be a non-empty string/],
      [{ icons: {} }, /icons must be an array/],
      [{ icons: [{ src: "" }] }, /icons\[0\]\.src must be a non-empty string/],
      [{ icons: [{ src: "http://x.test/a.png" }] }, /must be an https URL, a data: URI or a relative path/],
      [{ icons: [{ src: "./a.gif" }] }, /unknown image extension "\.gif"/],
      [{ icons: [{ src: "./a.svg", size: "1" }] }, /unknown key "size"/],
      [{ icons: [{ src: "./a.svg", sizes: "48x48" }] }, /sizes must be an array of strings/],
      [{ icons: [{ src: "./a.svg", theme: "blue" }] }, /theme must be "light" or "dark"/],
      [{ icons: [{ src: "https://x.test/a", mimeType: "text/plain" }] }, /mimeType must be an image\/\* string/],
    ]
    for (const [extra, message] of bad) assert.throws(() => defineCommand({ ...base, ...(extra as object) }), message)
    // 상대 경로 + mimeType = 확장자 무관
    assert.doesNotThrow(() => defineCommand({ ...base, icons: [{ src: "./a.bin", mimeType: "image/png" }] }))
  })

  test("파일 없음 · 64KB 초과 = INVALID_ICON (빌드 오류). 기준 폴더 없음 (root 없는 Registry) = INVALID_ICON. mcp.icons 파일 없음 = 설정 오류", async () => {
    const dir = join(tmp, "bad-icons")
    mkdirSync(join(dir, "big"), { recursive: true })
    writeFileSync(join(dir, "big/huge.png"), Buffer.alloc(64 * 1024 + 1))
    const make = (src: string) => defineCommand({ description: "x", input: z.object({}), icons: [{ src }], execute: () => 1 })
    const { issues } = collectRegistry({
      root: dir,
      commands: [
        { id: "big.missing", file: "big/missing.ts", command: make("./nope.svg") },
        { id: "big.huge", file: "big/huge.ts", command: make("./huge.png") },
      ],
    })
    assert.deepEqual(
      issues.map((i) => [i.code, i.id, i.message]),
      [
        ["INVALID_ICON", "big.missing", "icons[0] ./nope.svg: file not found"],
        ["INVALID_ICON", "big.huge", `icons[0] ./huge.png: ${64 * 1024 + 1} bytes (max ${64 * 1024}; use an https URL)`],
      ],
    )
    const noRoot = collectRegistry({ commands: [{ id: "x", command: make("./a.svg") }] }).issues
    assert.deepEqual(noRoot.map((i) => i.code), ["INVALID_ICON"])
    assert.match(noRoot[0]!.message, /relative paths need a project folder/)
    const cfg = join(tmp, "bad-config")
    mkdirSync(cfg)
    writeFileSync(join(cfg, "mext.config.ts"), 'export default { mcp: { icons: [{ src: "./missing.svg" }] } }\n')
    await assert.rejects(loadConfig(cfg), /mext\.config\.ts: mcp\.icons\[0\] \.\/missing\.svg: file not found/)
  })
})
