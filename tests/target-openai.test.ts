import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { inflateRawSync } from "node:zlib"
import { z } from "zod"
import {
  buildProject,
  collectRegistry,
  collectSkills,
  defineCommand,
  defineFeature,
  featureCatalog,
  loadConfig,
  mcpConfigProblems,
  openAiTarget,
  parseFrontmatter,
  pluginManifestProblems,
  runBuild,
  type CliIo,
  type Feature,
  type Icon,
  type PluginConfig,
} from "@obov/mext"
import { brandImageProblems } from "../packages/mext/src/brand-images.ts"
import { archiveProblems } from "../packages/mext/src/zip.ts"
import { entrypointLabelFindings } from "../packages/mext/src/entrypoint-labels.ts"

// openai target (specs/extensions.md §5 · §5.1) 단계 A2: plugin 묶음 생성 · T1 검사 (INVALID_PLUGIN) · Skill 검사 (INVALID_SKILL) ·
// mext build --target openai

const root = join(import.meta.dirname, "..")
const TODO = join(root, "examples/11-todo-app")
let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-target-openai-"))
  symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
})
after(() => rmSync(tmp, { recursive: true, force: true }))

function writeProject(name: string, files: Record<string, string>): string {
  const dir = join(tmp, name)
  mkdirSync(dir, { recursive: true })
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  return dir
}

const skill = (name: string, extra = "", body = "Body\n"): string => `---\nname: ${name}\ndescription: Does ${name}\n${extra}---\n${body}`

/** ZIP 읽기 (중앙 디렉터리 → 이름 · 내용). 저장 · deflate 만 */
function unzip(zip: Buffer): Map<string, Buffer> {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  const count = zip.readUInt16LE(end + 10)
  let at = zip.readUInt32LE(end + 16)
  const out = new Map<string, Buffer>()
  for (let i = 0; i < count; i++) {
    const [method, size, nameLength, extra, comment, offset] = [zip.readUInt16LE(at + 10), zip.readUInt32LE(at + 20), zip.readUInt16LE(at + 28), zip.readUInt16LE(at + 30), zip.readUInt16LE(at + 32), zip.readUInt32LE(at + 42)]
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString("utf8")
    const start = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28)
    const body = zip.subarray(start, start + size)
    out.set(name, method === 8 ? inflateRawSync(body) : Buffer.from(body))
    at += 46 + nameLength + extra + comment
  }
  return out
}

// raster 머리만 있는 이미지 (로고 파일 규칙은 머리의 형식 · 크기만 본다)
function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(b)
  b.write("IHDR", 12, "latin1")
  b.writeUInt32BE(width, 16)
  b.writeUInt32BE(height, 20)
  return b
}
function jpeg(width: number, height: number): Buffer {
  const b = Buffer.alloc(30)
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8]).copy(b)
  b.writeUInt16BE(height, 13)
  b.writeUInt16BE(width, 15)
  return b
}
function webp(width: number, height: number): Buffer {
  const b = Buffer.alloc(30)
  b.write("RIFF", 0, "latin1")
  b.write("WEBPVP8X", 8, "latin1")
  b.writeUIntLE(width - 1, 24, 3)
  b.writeUIntLE(height - 1, 27, 3)
  return b
}
const target = (cwd: string, plugin: PluginConfig, extra: readonly Feature[] = []) => openAiTarget({ cwd, plugin, catalog: featureCatalog(extra) })

async function cli(cwd: string, argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = ""
  let stderr = ""
  const io: CliIo = { cwd, isTTY: false, env: {}, stdin: Readable.from([]), stdout: { write: (s: string) => (stdout += s) }, stderr: { write: (s: string) => (stderr += s) } }
  const code = await runBuild(argv, io)
  return { code, stdout, stderr }
}

describe("mext build --target openai", () => {
  test("examples/11-todo-app: plugin.json · mcp.json · skills/ (포터블만, .codex-plugin 없음)", async () => {
    const outDir = join(tmp, "todo-out")
    const built = await buildProject({ cwd: TODO, outDir, target: "openai" })
    assert.deepEqual(
      built.files.filter((f) => f.startsWith("targets/")),
      ["targets/openai/assets/todo.svg", "targets/openai/mcp.json", "targets/openai/plugin.json", "targets/openai/skills/todo-setup/SKILL.md", "targets/openai/skills/todo-triage/SKILL.md"],
    )
    const dir = join(outDir, "targets/openai")
    assert.equal(
      readFileSync(join(dir, "plugin.json"), "utf8"),
      `${JSON.stringify(
        {
          $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
          name: "todo",
          version: "0.1.0",
          description: "Todo list with a view",
          author: { name: "mext examples" },
          license: "MIT",
          extensions: {
            "com.openai": {
              interface: {
                displayName: "Todo",
                shortDescription: "My todos with a view",
                category: "Productivity",
                composerIcon: "./assets/todo.svg",
                logo: "./assets/todo.svg",
                defaultPrompt: "Show my todos",
              },
              onboardingSkill: "./skills/todo-setup/SKILL.md",
            },
          },
        },
        null,
        2,
      )}\n`,
    )
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8")), {
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: { todo: { type: "streamable-http", url: "http://127.0.0.1:3310/mcp" } },
    })
    for (const skill of ["todo-setup", "todo-triage"]) {
      assert.equal(readFileSync(join(dir, `skills/${skill}/SKILL.md`), "utf8"), readFileSync(join(TODO, `skills/${skill}/SKILL.md`), "utf8"))
    }
    // Skill 본문의 명령어 ID 는 모두 Registry 에 있다
    assert.deepEqual(built.warnings.filter((w) => w.code.startsWith("SKILL")), [])
    // entrypoint 표시: todos.list · todos.import title · icons (타일형) + mcp.icons, 로고 (logo · composerIcon, svg 48) = 경고 없음
    assert.deepEqual(built.warnings.filter((w) => w.code === "PLUGIN_TARGET"), [])
    assert.equal(readFileSync(join(dir, "assets/todo.svg"), "utf8"), readFileSync(join(TODO, "assets/todo.svg"), "utf8"))
    assert.deepEqual(
      { name: built.target?.name, skills: built.target?.skills, mcp: built.target?.mcp, app: built.target?.app },
      { name: "todo", skills: ["todo-setup", "todo-triage"], mcp: true, app: false },
    )
  })

  test("interface 경로 · apps → 자산 복사 · .app.json. plugin_ 접두 = 떼고 경고. 같은 입력 = 같은 바이트. build 출력 한 줄", async () => {
    const dir = writeProject("full", {
      "package.json": JSON.stringify({ name: "x", type: "module", dependencies: { "@obov/mext": "*", zod: "*" } }),
      "mext.config.ts": `export default { mcp: { name: "srv" }, plugin: { name: "full", version: "2.0.0", author: { name: "A", url: "https://a.example" }, keywords: ["k"], license: "MIT",
        mcp: { url: "https://full.example.com/mcp" },
        extensions: { "com.openai": { interface: { displayName: "Full", logo: "./assets/logo.png", composerIcon: "./assets/icon.svg" }, apps: { main: { id: "plugin_asdk_app_1" } } } } } }\n`,
      "commands/a/b.ts": `import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand({ description: "b", input: z.object({}), execute: () => 1 })\n`,
      "assets/icon.svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"/>',
      "skills/b-skill/SKILL.md": skill("b-skill"),
      "skills/a-skill/SKILL.md": skill("a-skill", 'compatibility: "Needs network access"\n'),
      "skills/a-skill/scripts/run.sh": "echo hi\n",
    })
    writeFileSync(join(dir, "assets/logo.png"), png(64, 64))
    const r = await cli(dir, ["--target", "openai"])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /\nPlugin \(openai\): \.mext\/targets\/openai\/ \(full@2\.0\.0, 2 skills, mcp\.json, \.app\.json\)\n$/)
    assert.match(r.stderr, /warning: com\.openai\/apps: apps\.main\.id: removed the "plugin_" prefix of the ChatGPT URL \(plugin_asdk_app_1 → asdk_app_1\)\n/)
    // .app.json + mcp.json = 연결 2개 위험 경고 (기본 묶음)
    assert.match(r.stderr, /warning: the bundle has both \.app\.json \(registered connection\) and mcp\.json/)
    const out = join(dir, ".mext/targets/openai")
    const manifest = JSON.parse(readFileSync(join(out, "plugin.json"), "utf8")) as Record<string, unknown>
    assert.deepEqual(Object.keys(manifest), ["$schema", "name", "version", "author", "license", "keywords", "extensions"])
    assert.deepEqual(manifest.extensions, {
      "com.openai": { apps: "./.app.json", interface: { displayName: "Full", logo: "./assets/logo.png", composerIcon: "./assets/icon.svg" } },
    })
    assert.deepEqual(JSON.parse(readFileSync(join(out, ".app.json"), "utf8")), { apps: { main: { id: "asdk_app_1" } } })
    assert.deepEqual(readFileSync(join(out, "assets/logo.png")), png(64, 64))
    assert.equal(readFileSync(join(out, "skills/a-skill/scripts/run.sh"), "utf8"), "echo hi\n")
    // mcp.json 서버 키 = mcp.name
    assert.deepEqual(Object.keys((JSON.parse(readFileSync(join(out, "mcp.json"), "utf8")) as { mcpServers: object }).mcpServers), ["srv"])

    const plugin = (await import(join(dir, "mext.config.ts"))).default.plugin as PluginConfig
    const one = target(dir, plugin)
    const two = target(dir, plugin)
    assert.deepEqual([...one.files.keys()], [".app.json", "assets/icon.svg", "assets/logo.png", "mcp.json", "plugin.json", "skills/a-skill/SKILL.md", "skills/a-skill/scripts/run.sh", "skills/b-skill/SKILL.md"])
    assert.deepEqual([...one.files].map(([k, v]) => [k, Buffer.from(v).toString("hex")]), [...two.files].map(([k, v]) => [k, Buffer.from(v).toString("hex")]))
  })

  test("사용법 오류 = exit 2 (모르는 target · 값 없음 · plugin 설정 없음)", async () => {
    const dir = writeProject("no-plugin", {
      "package.json": JSON.stringify({ name: "x", type: "module" }),
      "commands/a/b.ts": `import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand({ description: "b", input: z.object({}), execute: () => 1 })\n`,
    })
    const cases: [string[], RegExp][] = [
      [["--target", "foo"], /error: unknown target "foo" \(available: openai, claude, registry, all\)/],
      [["--target"], /error: --target needs a value/],
      [["--target=openai", "--target=openai"], /error: --target given twice/],
      [["--target", "openai"], /error: --target openai needs plugin in mext\.config\.ts/],
    ]
    for (const [argv, message] of cases) {
      const r = await cli(dir, argv)
      assert.equal(r.code, 2, argv.join(" "))
      assert.match(r.stderr, message)
    }
    assert.match((await cli(dir, ["--help"])).stdout, /--target openai/)
  })

  test("INVALID_PLUGIN · INVALID_SKILL = 다른 빌드 오류와 한 번에, 쓰지 않는다", async () => {
    const dir = writeProject("bad", {
      "package.json": JSON.stringify({ name: "x", type: "module", dependencies: { "@obov/mext": "*", zod: "*" } }),
      "mext.config.ts": `export default { plugin: { name: "bad", extensions: { "com.openai": { interface: { logo: "./assets/missing.png" } } } } }\n`,
      "commands/a/b.ts": `import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand({ description: "b", input: z.object({}), execute: () => 1 })\n`,
      "skills/Wrong/SKILL.md": skill("Wrong"),
    })
    await assert.rejects(buildProject({ cwd: dir, target: "openai" }), (e: Error & { issues?: { code: string; message: string }[] }) => {
      assert.deepEqual(e.issues?.map((i) => [i.code, i.message]), [
        ["INVALID_PLUGIN", "com.openai/interface: ./assets/missing.png not found"],
        ["INVALID_PLUGIN", 'plugin.json: extensions["com.openai"].interface.logo points to ./assets/missing.png, which is not in the bundle'],
        ["INVALID_SKILL", 'skills/Wrong/SKILL.md: name "Wrong" must be 1-64 lowercase letters, digits and single hyphens (no leading or trailing hyphen)'],
      ])
      return true
    })
  })
})

describe("entrypoint 표시 (이름 · 아이콘, specs/extensions.md §3.3)", () => {
  const PKG = JSON.stringify({ name: "x", type: "module", dependencies: { "@obov/mext": "*", zod: "*" } })
  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>'
  const command = (extra: string, entrypoints = '["global"]') =>
    `import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand({ description: "x", input: z.object({}), readOnly: true, ui: "./v.html", ${extra}extensions: { "com.openai": { entrypoints: ${entrypoints} } }, execute: () => 1 })\n`

  test("title · icons 없음 · 형식 밖 mimeType = INVALID_EXTENSION, mimeType 모름 · sizes 없음 · mcp.icons 없음 = 경고. entrypoint 없는 명령어 = 판정 없음", () => {
    const dir = writeProject("labels", { "commands/app/x.svg": SVG })
    const make = (extra: Record<string, unknown>, entrypoints: unknown = ["global"]) =>
      defineCommand({ description: "x", input: z.object({}), readOnly: true, ui: "./v.html", extensions: { "com.openai": { entrypoints } }, execute: () => 1, ...extra })
    const { registry, issues } = collectRegistry({
      root: join(dir, "commands"),
      commands: [
        { id: "app.bare", file: "app/bare.ts", command: make({}) },
        { id: "app.jpeg", file: "app/jpeg.ts", command: make({ title: "Jpeg", icons: [{ src: "https://x.test/a.jpg", sizes: ["48x48"] }] }, ["thread"]) },
        { id: "app.loose", file: "app/loose.ts", command: make({ title: "Loose", icons: [{ src: "https://x.test/icon" }, { src: "./x.svg", sizes: ["any"], theme: "dark" }] }) },
        { id: "app.ok", file: "app/ok.ts", command: make({ title: "Ok", icons: [{ src: "./x.svg", sizes: ["any"] }] }) },
        { id: "app.plain", file: "app/plain.ts", command: defineCommand({ description: "x", input: z.object({}), execute: () => 1 }) },
      ],
    })
    assert.deepEqual(issues, [])
    const bundle = openAiTarget({ cwd: dir, plugin: { name: "p" }, catalog: featureCatalog([]), registry })
    assert.deepEqual(bundle.issues.map((i) => [i.code, i.message]), [
      ["INVALID_EXTENSION", 'com.openai/entrypoints: app.bare: title missing: ChatGPT shows "app.bare" for the entrypoint (set defineCommand title)'],
      ["INVALID_EXTENSION", "com.openai/entrypoints: app.bare: icons missing: ChatGPT falls back to the server icon or a generic icon (set defineCommand icons)"],
      ["INVALID_EXTENSION", "com.openai/entrypoints: app.jpeg: icons[0]: image/jpeg is not an entrypoint icon type (png · svg · webp)"],
    ])
    assert.deepEqual(bundle.warnings.map((w) => [w.code, w.message]), [
      ["PLUGIN_TARGET", "com.openai/interface: logo · composerIcon missing: plugin lists show a generic icon (the public directory requires logo and composerIcon)"],
      ["PLUGIN_TARGET", "com.openai/entrypoints: app.loose: icons[0]: mimeType unknown (set mimeType: image/png · image/svg+xml · image/webp)"],
      ["PLUGIN_TARGET", 'com.openai/entrypoints: app.loose: icons[0]: sizes missing (e.g. ["48x48"], svg ["any"])'],
      ["PLUGIN_TARGET", "com.openai/entrypoints: mcp.icons missing: no server icon for the app (serverInfo.icons)"],
    ])
    // 서버 아이콘이 있으면 경고 없음
    const withServer = openAiTarget({ cwd: dir, plugin: { name: "p" }, catalog: featureCatalog([]), registry, serverIcons: [{ src: "https://x.test/s.png", sizes: ["48x48"] }] })
    assert.ok(!withServer.warnings.some((w) => w.message.includes("mcp.icons")))
  })

  test("mext build (target 없음) = 경고 ENTRYPOINT_LABEL · 산출. --target openai = 빌드 오류 INVALID_EXTENSION (exit 1, 쓰지 않는다)", async () => {
    const dir = writeProject("labels-build", {
      "package.json": PKG,
      "mext.config.ts": 'export default { plugin: { name: "labels" } }\n',
      "commands/app/open.ts": command(""),
      "commands/app/v.html": "<!doctype html><title>v</title>",
    })
    const built = await buildProject({ cwd: dir })
    assert.deepEqual(
      built.warnings.filter((w) => w.code === "ENTRYPOINT_LABEL").map((w) => w.message),
      [
        'com.openai/entrypoints: app.open: title missing: ChatGPT shows "app.open" for the entrypoint (set defineCommand title) (an error with --target openai)',
        "com.openai/entrypoints: app.open: icons missing: ChatGPT falls back to the server icon or a generic icon (set defineCommand icons) (an error with --target openai)",
      ],
    )
    const r = await cli(dir, ["--target", "openai"])
    assert.equal(r.code, 1)
    assert.match(r.stderr, /INVALID_EXTENSION.*app\.open: title missing/)
    // title · icons + mcp.icons = 경고 없음 (모듈 캐시를 피해 다른 폴더)
    const fixed = writeProject("labels-build-ok", {
      "package.json": PKG,
      "mext.config.ts": 'export default { mcp: { icons: [{ src: "./assets.svg", sizes: ["any"] }] }, plugin: { name: "labels" } }\n',
      "assets.svg": SVG,
      "commands/app/open.ts": command('title: "Open", icons: [{ src: "./open.svg", sizes: ["any"] }], '),
      "commands/app/open.svg": SVG,
      "commands/app/v.html": "<!doctype html><title>v</title>",
    })
    const ok = await buildProject({ cwd: fixed, target: "openai" })
    assert.deepEqual(ok.warnings.filter((w) => w.code === "ENTRYPOINT_LABEL" || w.message.startsWith("com.openai/entrypoints")), [])
  })
})

describe("로고 파일 · 아이콘 theme · 대비 (specs/extensions.md §3.3)", () => {
  const svgFile = (attrs: string) => `<?xml version="1.0"?>\n<!-- logo -->\n<svg xmlns="http://www.w3.org/2000/svg" ${attrs}><rect width="1" height="1"/></svg>`

  test("로고 파일 규칙: 확장자 · 5 MiB · raster 머리 (형식 · 정사각형 · 48~4096) · svg 루트 · 크기", () => {
    const cases: [string, Uint8Array | string, string[]][] = [
      ["./a.png", png(48, 48), []],
      ["./a.jpg", jpeg(64, 64), []],
      ["./a.webp", webp(48, 48), []],
      ["./a.svg", svgFile('viewBox="0 0 48 48"'), []],
      ["./b.svg", svgFile('width="64" height="64"'), []],
      ["./a.gif", "GIF89a", ["./a.gif: must be .png, .jpg, .jpeg, .webp or .svg"]],
      ["./big.png", Buffer.alloc(5 * 1024 * 1024 + 1), ["./big.png: must not exceed 5 MiB (5242881 bytes)"]],
      ["./junk.png", "PNG", ["./junk.png: not a PNG, JPEG or WebP image that can be decoded"]],
      ["./photo.png", jpeg(48, 48), ["./photo.png: content is JPEG, which does not match the .png extension"]],
      ["./wide.png", png(64, 48), ["./wide.png: must be square (64x48px)"]],
      ["./tiny.webp", webp(32, 32), ["./tiny.webp: must be at least 48x48 (32x32px)"]],
      ["./huge.png", png(5000, 5000), ["./huge.png: must not exceed 4096x4096 (5000x5000px)"]],
      ["./small.svg", svgFile('viewBox="0 0 24 24"'), ["./small.svg: must be at least 48x48 (24x24)"]],
      ["./units.svg", svgFile('width="48px" height="48px"'), ["./units.svg: SVG width and height must be numbers without units or %"]],
      ["./none.svg", svgFile(""), ["./none.svg: SVG must define a numeric viewBox or numeric width and height"]],
      ["./rect.svg", svgFile('viewBox="0 0 64 48"'), ["./rect.svg: must be square (64x48)"]],
      ["./html.svg", "<html><svg viewBox='0 0 48 48'/></html>", ["./html.svg: SVG root element must be <svg>"]],
      ["./bytes.svg", Buffer.from([0xff, 0xfe, 0x3c]), ["./bytes.svg: SVG must be UTF-8"]],
    ]
    for (const [path, content, expected] of cases) {
      assert.deepEqual(brandImageProblems(path, typeof content === "string" ? Buffer.from(content) : content), expected, path)
    }
  })

  test("--target openai: 로고 규칙 위반 = INVALID_PLUGIN (interface 필드 이름), logo · composerIcon 중 없는 것 = 경고", () => {
    const dir = writeProject("logos", { "assets/small.svg": svgFile('viewBox="0 0 24 24"') })
    const bundle = target(dir, { name: "p", extensions: { "com.openai": { interface: { logo: "./assets/small.svg" } } } } as PluginConfig)
    assert.deepEqual(bundle.issues.map((i) => [i.code, i.message]), [["INVALID_PLUGIN", "plugin.json: interface.logo ./assets/small.svg: must be at least 48x48 (24x24)"]])
    assert.deepEqual(bundle.warnings.map((w) => [w.code, w.message]), [
      ["PLUGIN_TARGET", "com.openai/interface: composerIcon missing: plugin lists show a generic icon (the public directory requires logo and composerIcon)"],
    ])
  })

  test("theme 의존 = 모든 아이콘이 theme 을 가짐 (info). 대비 = svg 색이 대상 배경과 3:1 미만 (info). 타일형 · 색 없음 = 판정 없음", () => {
    const data = (body: string) => `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">${body}</svg>`).toString("base64")}`
    const infos = (icons: Icon[]) => entrypointLabelFindings({ name: "t", title: "T", icons }).filter((f) => f.level === "info").map((f) => f.message)
    const THEME = "icons: every icon declares a theme; hosts may ignore theme (add one theme-less icon readable on light and dark, e.g. a filled tile)"
    // 예제 이전 아이콘 (light · dark 쌍): 각자 배경에서는 충분, theme 의존만
    assert.deepEqual(
      infos([
        { src: data('<path stroke="#1f2328" fill="none"/>'), sizes: ["any"], theme: "light" },
        { src: data('<path stroke="#f0f3f6" fill="none"/>'), sizes: ["any"], theme: "dark" },
      ]),
      [THEME],
    )
    // theme 없는 어두운 선 = 어두운 배경에서 대비 부족 (2026-12-01 다크 모드 사이드바)
    assert.deepEqual(infos([{ src: data('<path stroke="#1f2328" fill="none"/>'), sizes: ["any"] }]), ["icons[0]: low contrast on a dark background (#181818): #1f2328"])
    // 퍼센트 인코딩 · #rgb · white
    assert.deepEqual(infos([{ src: `data:image/svg+xml,${encodeURIComponent('<svg><path stroke="#fff"/><path fill="white"/></svg>')}`, sizes: ["any"] }]), [
      "icons[0]: low contrast on a light background (#ffffff): #ffffff",
    ])
    // style 속성 · theme dark 인데 검정
    assert.deepEqual(infos([{ src: data('<path style="fill:#000;stroke:none"/>'), sizes: ["any"], theme: "dark" }]), [THEME, "icons[0]: low contrast on a dark background (#181818): #000000"])
    // 타일형 (예제 아이콘) · 색 없음 · URL = 판정 없음
    assert.deepEqual(infos([{ src: data('<rect width="24" height="24" rx="6" fill="#2f6feb"/><path stroke="#ffffff" fill="none"/>'), sizes: ["any"] }]), [])
    assert.deepEqual(infos([{ src: data('<path d="M0 0h1"/>'), sizes: ["any"] }]), [])
    assert.deepEqual(infos([{ src: "https://x.test/icon.svg", sizes: ["any"] }]), [])
    for (const file of ["list.svg", "import.svg"]) {
      const src = `data:image/svg+xml;base64,${readFileSync(join(TODO, "commands/todos/_icons", file)).toString("base64")}`
      assert.deepEqual(infos([{ src, sizes: ["any"] }]), [], file)
    }
  })
})

describe("묶음 종류 (--bundle upload · local · --archive, specs/extensions.md §5)", () => {
  const PKG = JSON.stringify({ name: "x", type: "module", dependencies: { "@obov/mext": "*", zod: "*" } })
  const COMMAND = `import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand({ description: "b", input: z.object({}), execute: () => 1 })\n`
  const config = (plugin: string) => `export default { mcp: { name: "srv" }, plugin: { name: "kit", version: "1.2.0", ${plugin} } }\n`
  const BOTH = 'mcp: { url: "https://kit.example.com/mcp" }, extensions: { "com.openai": { interface: { displayName: "Kit", category: "Developer Tools" }, apps: { kit: { id: "plugin_asdk_app_9" } } } }'
  const project = (name: string, plugin = BOTH, extra: Record<string, string> = {}) =>
    writeProject(name, { "package.json": PKG, "mext.config.ts": config(plugin), "commands/a/b.ts": COMMAND, "skills/kit-help/SKILL.md": skill("kit-help"), ...extra })
  const bundleOf = async (dir: string, bundle: "upload" | "local", archive = false) => {
    const plugin = (await import(join(dir, "mext.config.ts"))).default.plugin as PluginConfig
    return openAiTarget({ cwd: dir, plugin, serverName: "srv", catalog: featureCatalog([]), bundle, archive })
  }

  test("upload: .app.json (plugin_ 접두 뗌) · mcp.json 없음 · ZIP = 폴더와 같은 파일 · 같은 바이트. build 출력 = 묶음 종류 · ZIP", async () => {
    const dir = project("upload")
    const r = await cli(dir, ["--target", "openai", "--bundle", "upload", "--archive"])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /\nPlugin \(openai, upload\): \.mext\/targets\/openai-upload\/ \(kit@1\.2\.0, 1 skill, \.app\.json\)\nArchive: \.mext\/targets\/openai-upload\.zip \(3 files, [\d.]+ KB\)\. Upload: ChatGPT > Plugins > Upload plugin\n$/)
    assert.doesNotMatch(r.stderr, /both \.app\.json/)
    const out = join(dir, ".mext/targets/openai-upload")
    assert.deepEqual(JSON.parse(readFileSync(join(out, ".app.json"), "utf8")), { apps: { kit: { id: "asdk_app_9" } } })
    assert.equal(existsSync(join(out, "mcp.json")), false)
    assert.equal(existsSync(join(dir, ".mext/targets/openai")), false)
    const zip = unzip(readFileSync(join(dir, ".mext/targets/openai-upload.zip")))
    assert.deepEqual([...zip.keys()], [".app.json", "plugin.json", "skills/kit-help/SKILL.md"])
    for (const [file, content] of zip) assert.deepEqual(content, readFileSync(join(out, file)), file)
    const [one, two] = [await bundleOf(dir, "upload", true), await bundleOf(dir, "upload", true)]
    assert.deepEqual(Buffer.from(one.archive!), Buffer.from(two.archive!))
    assert.deepEqual(Buffer.from(one.archive!), readFileSync(join(dir, ".mext/targets/openai-upload.zip")))
    // --archive 없음 = ZIP 없음
    assert.equal((await bundleOf(dir, "upload")).archive, undefined)
  })

  test("upload 오류: skills 0개 · app id 형식 (경고가 오류로) = INVALID_PLUGIN, ZIP 을 만들지 않는다", async () => {
    const dir = writeProject("upload-bad", { "package.json": PKG, "mext.config.ts": config('extensions: { "com.openai": { apps: { kit: { id: "app_9" } } } }'), "commands/a/b.ts": COMMAND })
    const bundle = await bundleOf(dir, "upload", true)
    assert.deepEqual(bundle.issues.map((i) => [i.code, i.message]), [
      ["INVALID_PLUGIN", 'com.openai/apps: apps.kit.id "app_9" must start with asdk_app_, connector_ or templated_apps_ followed by letters, digits, _ or - (app_id_format)'],
      ["INVALID_PLUGIN", "--bundle upload needs at least one skill in skills/ (an uploaded plugin must contain a skill: archive_plugin_files_missing)"],
    ])
    assert.ok(!bundle.warnings.some((w) => w.message.includes("app_id_format")))
    assert.equal(bundle.archive, undefined)
    const r = await cli(dir, ["--target", "openai", "--bundle", "upload", "--archive"])
    assert.equal(r.code, 1)
    assert.equal(existsSync(join(dir, ".mext/targets")), false)
  })

  test("업로드 규칙 (F3): 항목 수 · 경로 단 · 앞뒤 공백 · 대소문자 · 유니코드 정규화 중복", () => {
    const one = new Uint8Array([1])
    assert.deepEqual(archiveProblems(new Map([["plugin.json", one]])), [])
    assert.deepEqual(archiveProblems(new Map(Array.from({ length: 5001 }, (_, i) => [`f${i}`, one] as [string, Uint8Array]))), ["5001 files (at most 5000: archive_too_many_entries)"])
    assert.deepEqual(
      archiveProblems(
        new Map([
          [`${"d/".repeat(20)}x`, one],
          ["skills/a /SKILL.md ", one],
          ["skills/A.md", one],
          ["skills/a.md", one],
          ["caf\u00e9.md", one],
          ["cafe\u0301.md", one],
        ]),
      ),
      [
        `${"d/".repeat(20)}x has more than 20 path segments (archive_member_path_too_deep)`,
        '"skills/a /SKILL.md " begins or ends with whitespace (archive_member_path_has_outer_whitespace)',
        "skills/a.md and skills/A.md are the same path after case and Unicode normalization (archive_member_path_normalization_collision)",
        "cafe\u0301.md and caf\u00e9.md are the same path after case and Unicode normalization (archive_member_path_normalization_collision)",
      ],
    )
  })

  test("local: 이름 -local · displayName (local) · mcp.json = type · url 만 · .app.json 없음 · marketplace 파일 · 설치 안내 (홈에 쓰지 않는다)", async () => {
    const dir = project("local")
    const r = await cli(dir, ["--target", "openai", "--bundle", "local"])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /\nPlugin \(openai, local\): \.mext\/targets\/openai-local\/ \(kit-local@1\.2\.0, 1 skill, mcp\.json\)\nInstall \(personal marketplace; mext does not write to your home folder\):\n/)
    assert.match(r.stdout, /cp -R \.mext\/targets\/openai-local ~\/\.codex\/plugins\/kit-local\n/)
    // apps 선언의 경고 (plugin_ 접두) 도 없다: local 은 apps 를 묶지 않는다
    assert.doesNotMatch(r.stderr, /com\.openai\/apps|both \.app\.json/)
    const out = join(dir, ".mext/targets/openai-local")
    const manifest = JSON.parse(readFileSync(join(out, "plugin.json"), "utf8")) as { name: string; extensions: Record<string, Record<string, unknown>> }
    assert.equal(manifest.name, "kit-local")
    assert.deepEqual(manifest.extensions, { "com.openai": { interface: { displayName: "Kit (local)", category: "Developer Tools" } } })
    assert.equal(existsSync(join(out, ".app.json")), false)
    // mcp.json 서버 = type · url 만 (인증 표기 extensions 없음: Codex 0.171 해석기가 거부, specs/extensions.md §5)
    const mcp = JSON.parse(readFileSync(join(out, "mcp.json"), "utf8")) as { mcpServers: Record<string, Record<string, unknown>> }
    assert.deepEqual(mcp.mcpServers, { srv: { type: "streamable-http", url: "https://kit.example.com/mcp" } })
    assert.deepEqual(JSON.parse(readFileSync(join(dir, ".mext/targets/openai-local.marketplace.json"), "utf8")), {
      name: "mext-local",
      interface: { displayName: "mext local" },
      plugins: [
        { name: "kit-local", source: { source: "local", path: "./.codex/plugins/kit-local" }, policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Developer Tools" },
      ],
    })
    // plugin.mcp 없음 = INVALID_PLUGIN
    const none = await bundleOf(project("local-none", 'extensions: { "com.openai": { apps: { kit: { id: "asdk_app_9" } } } }'), "local")
    assert.deepEqual(none.issues.map((i) => i.message), ["--bundle local needs plugin.mcp.url in mext.config.ts (the local install connects to the server through mcp.json)"])
  })

  test("mcp.json 검사: 서버 키 = type · url · headers 만 (extensions = INVALID_PLUGIN)", () => {
    const config = (server: Record<string, unknown>) => ({ $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", mcpServers: { s: { type: "streamable-http", url: "https://x.test/mcp", ...server } } })
    assert.deepEqual(mcpConfigProblems(config({ headers: { "X-Team": "a" } })), [])
    assert.deepEqual(mcpConfigProblems(config({ extensions: { "com.openai": { auth: { type: "none" } } } })), ['mcp.json: mcpServers["s"]: unknown key extensions'])
  })

  test("사용법 오류 = exit 2: --archive 만 · --archive + local · 모르는 값 · 두 번 · --target 없음", async () => {
    const dir = project("usage")
    const cases: [string[], RegExp][] = [
      [["--target", "openai", "--archive"], /error: --archive needs --bundle upload/],
      [["--target", "openai", "--bundle", "local", "--archive"], /error: --archive needs --bundle upload/],
      [["--target", "openai", "--bundle", "zip"], /error: unknown bundle "zip" \(available: upload, local, portal\)/],
      [["--target", "openai", "--bundle=upload", "--bundle", "local"], /error: --bundle given twice/],
      [["--target", "openai", "--bundle"], /error: --bundle needs a value \(upload, local, portal\)/],
      [["--bundle", "upload"], /error: --bundle needs --target openai/],
      [["--archive"], /error: --archive needs --target openai/],
    ]
    for (const [argv, message] of cases) {
      const r = await cli(dir, argv)
      assert.equal(r.code, 2, argv.join(" "))
      assert.match(r.stderr, message, argv.join(" "))
    }
    assert.match((await cli(dir, ["--help"])).stdout, /--bundle upload [\s\S]*--archive [\s\S]*--bundle local /)
  })
})

describe("openAiTarget: 기능 emit 경로 · 충돌 검사", () => {
  const extra = (manifest: Record<string, unknown>, files: Record<string, string> = {}): Feature =>
    defineFeature({
      id: "com.example/extra",
      scope: "plugin",
      status: "vendor",
      declare: z.literal(true),
      emit: { "com.openai": { plugin: () => ({ manifest, files }) } },
    }) as Feature

  test("루트 밖 · 예약 경로 · 키 충돌 · 묶음에 없는 경로 값 = INVALID_PLUGIN", () => {
    const dir = writeProject("emit", { "assets/a.png": "A" })
    const linked = writeProject("emit-link", {})
    mkdirSync(join(linked, "assets"))
    symlinkSync(join(dir, "assets/a.png"), join(linked, "assets/a.png"))
    const plugin = (more: Record<string, unknown> = {}): PluginConfig => ({ name: "p", extensions: { "com.example": { extra: true }, "com.openai": more } })
    const messages = (cwd: string, feature: Feature, more?: Record<string, unknown>) => target(cwd, plugin(more), [feature]).issues.map((i) => `${i.code} ${i.message}`)
    assert.deepEqual(messages(dir, extra({}, { "../x.json": "{}", "./plugin.json": "{}", "./skills/x/SKILL.md": "x" })), [
      'INVALID_PLUGIN com.example/extra: file "../x.json" must be a "./" relative path',
      "INVALID_PLUGIN com.example/extra: file ./plugin.json is generated by the target",
      "INVALID_PLUGIN com.example/extra: file ./skills/x/SKILL.md is generated by the target",
    ])
    assert.deepEqual(messages(dir, extra({ interface: {} }), { interface: { displayName: "X" } }), [
      'INVALID_PLUGIN com.openai/interface: extensions["com.openai"].interface is already set by another feature',
    ])
    assert.deepEqual(messages(dir, extra({ hooks: "./hooks.json" })), [
      'INVALID_PLUGIN plugin.json: extensions["com.openai"].hooks points to ./hooks.json, which is not in the bundle',
    ])
    assert.deepEqual(messages(dir, extra({ hooks: "./hooks.json" }, { "./hooks.json": "{}" })), [])
    assert.deepEqual(messages(linked, extra({}), { interface: { logo: "./assets/a.png" } }), [
      "INVALID_PLUGIN com.openai/interface: ./assets/a.png must not be a symbolic link",
      'INVALID_PLUGIN plugin.json: extensions["com.openai"].interface.logo points to ./assets/a.png, which is not in the bundle',
    ])
  })

  test("onboardingSkill: Skill 이름 → ./skills/<이름>/SKILL.md. 없는 Skill · INVALID_SKILL Skill = INVALID_PLUGIN. 이름 형식 = 설정 검사", async () => {
    const dir = writeProject("onboarding", {
      "skills/todo-setup/SKILL.md": skill("todo-setup"),
      "skills/broken/SKILL.md": skill("other"),
    })
    const plugin = (name: string): PluginConfig => ({ name: "p", extensions: { "com.openai": { onboardingSkill: name } } })
    const ok = target(dir, plugin("todo-setup"))
    assert.deepEqual(ok.issues.filter((i) => i.code === "INVALID_PLUGIN"), [])
    assert.deepEqual((JSON.parse(new TextDecoder().decode(ok.files.get("plugin.json"))) as { extensions: unknown }).extensions, {
      "com.openai": { onboardingSkill: "./skills/todo-setup/SKILL.md" },
    })
    const issues = (name: string) => target(dir, plugin(name)).issues.filter((i) => i.code === "INVALID_PLUGIN").map((i) => i.message)
    assert.deepEqual(issues("missing"), ['plugin.json: extensions["com.openai"].onboardingSkill points to ./skills/missing/SKILL.md, which is not in the bundle'])
    assert.deepEqual(issues("broken"), ['plugin.json: extensions["com.openai"].onboardingSkill points to ./skills/broken/SKILL.md, which is not in the bundle'])
    const bad = writeProject("onboarding-config", { "mext.config.ts": `export default { plugin: { name: "p", extensions: { "com.openai": { onboardingSkill: "./skills/x/SKILL.md" } } } }\n` })
    await assert.rejects(loadConfig(bad), /plugin\.extensions\["com\.openai"\]\.onboardingSkill: must be the name of a skill in skills\//)
  })

  test("plugin 없음 = TargetUsageError", () => {
    assert.throws(() => openAiTarget({ cwd: tmp, plugin: undefined, catalog: featureCatalog() }), { name: "TargetUsageError" })
  })
})

describe("T1 검사 (Agent Plugins 1.0 사본 규칙)", () => {
  const SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
  test("plugin.json: 닫힌 최상위 · .codex-plugin 키 별도 메시지 · $schema · name · author · keywords · extensions", () => {
    assert.deepEqual(pluginManifestProblems({ $schema: SCHEMA, name: "ok", extensions: { "com.openai": {} } }), [])
    assert.deepEqual(
      pluginManifestProblems({ $schema: "x", name: "A--b", interface: {}, skills: "./skills", tags: [], author: { twitter: "x", name: 1 }, keywords: "k", extensions: { "com.x": "./a" } }),
      [
        'plugin.json: top-level interface is a .codex-plugin field (move it under extensions["com.openai"])',
        'plugin.json: top-level skills is a .codex-plugin field (move it under extensions["com.openai"])',
        "plugin.json: unknown top-level key tags",
        `plugin.json: $schema must be ${SCHEMA}`,
        "plugin.json: name must match the Agent Plugins name pattern (at most 64)",
        "plugin.json: unknown author key twitter",
        "plugin.json: author.name must be a string",
        "plugin.json: keywords must be an array of strings",
        'plugin.json: extensions["com.x"] must be an object',
      ],
    )
  })

  test("mcp.json: { $schema, mcpServers } · streamable-http { type, url, headers? }", () => {
    const schema = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json"
    assert.deepEqual(mcpConfigProblems({ $schema: schema, mcpServers: { a: { type: "streamable-http", url: "https://a/mcp", headers: { X: "1" } } } }), [])
    assert.deepEqual(mcpConfigProblems({ $schema: schema, mcpServers: { a: { type: "sse", url: "", cwd: "./" } }, extra: 1 }), [
      "mcp.json: unknown top-level key extra",
      'mcp.json: mcpServers["a"].type must be "streamable-http"',
      'mcp.json: mcpServers["a"]: unknown key cwd',
      'mcp.json: mcpServers["a"].url must be a non-empty string',
    ])
  })
})

describe("Skill 검사 (§5.1, target 공통)", () => {
  test("frontmatter: YAML 부분 집합 (평문 · 따옴표 · metadata 한 단계). 그 외 구문 = 오류", () => {
    assert.deepEqual(parseFrontmatter('---\nname: a\ndescription: "x: y"\nmetadata:\n  k: v\n  q: \'it\'\'s\'\n---\nbody'), {
      data: { name: "a", description: "x: y", metadata: { k: "v", q: "it's" } },
      body: "body",
    })
    assert.deepEqual(parseFrontmatter("no frontmatter"), { error: "SKILL.md must start with a --- frontmatter block" })
    assert.deepEqual(parseFrontmatter("---\nname: a\n"), { error: "frontmatter has no closing ---" })
    assert.deepEqual(parseFrontmatter("---\ntags:\n  - a\n---\n"), { error: 'frontmatter line 3: expected "key: value" (lists and multi-line values are not supported)' })
    assert.deepEqual(parseFrontmatter("---\ndescription: |\n---\n"), { error: "frontmatter line 2: unsupported value |" })
    assert.deepEqual(parseFrontmatter("---\nmetadata:\n  a:\n---\n"), { error: "frontmatter line 3: nested maps deeper than one level are not supported" })
  })

  test("name · description · compatibility · metadata 규칙 = INVALID_SKILL. 명세 밖 필드 · SKILL.md 없는 폴더 = 경고", () => {
    const dir = writeProject("skills", {
      "skills/ok/SKILL.md": skill("ok", "license: MIT\nallowed-tools: Bash\nmetadata:\n  author: a\n"),
      "skills/extra/SKILL.md": skill("extra", "model: x\n"),
      "skills/notes/README.md": "no skill",
      "skills/mismatch/SKILL.md": skill("other"),
      "skills/a--b/SKILL.md": skill("a--b"),
      "skills/-edge/SKILL.md": skill("-edge"),
      "skills/long/SKILL.md": `---\nname: long\ndescription: ${"d".repeat(1025)}\ncompatibility: ${"c".repeat(501)}\n---\n`,
      "skills/empty/SKILL.md": "---\nname: empty\ndescription: \"  \"\nmetadata: x\n---\n",
      "skills/nofront/SKILL.md": "# no frontmatter\n",
      [`skills/${"n".repeat(65)}/SKILL.md`]: skill("n".repeat(65)),
    })
    symlinkSync(join(dir, "skills/ok/SKILL.md"), join(dir, "skills/ok/linked.md"))
    writeFileSync(join(dir, "skills/.hidden"), "")
    const result = collectSkills(dir)
    assert.deepEqual(result.skills.map((s) => [s.name, s.files]), [["extra", ["SKILL.md"]]])
    assert.deepEqual(result.issues.map((i) => i.code), Array(result.issues.length).fill("INVALID_SKILL"))
    assert.deepEqual(result.issues.map((i) => i.message), [
      'skills/-edge/SKILL.md: name "-edge" must be 1-64 lowercase letters, digits and single hyphens (no leading or trailing hyphen)',
      'skills/a--b/SKILL.md: name "a--b" must be 1-64 lowercase letters, digits and single hyphens (no leading or trailing hyphen)',
      "skills/empty/SKILL.md: description is required",
      "skills/empty/SKILL.md: metadata must be a map of string keys to string values",
      "skills/long/SKILL.md: description must be at most 1024 characters (got 1025)",
      "skills/long/SKILL.md: compatibility must be 1-500 characters",
      'skills/mismatch/SKILL.md: name "other" must match the folder name "mismatch"',
      `skills/${"n".repeat(65)}/SKILL.md: name "${"n".repeat(65)}" must be 1-64 lowercase letters, digits and single hyphens (no leading or trailing hyphen)`,
      "skills/nofront/SKILL.md: SKILL.md must start with a --- frontmatter block",
      "skills/ok/linked.md must not be a symbolic link",
    ])
    assert.deepEqual(result.warnings, [
      { code: "SKILL_FORMAT", message: "skills/extra/SKILL.md: field outside the Agent Skills specification: model" },
      { code: "SKILL_FORMAT", message: "skills/notes has no SKILL.md (not packaged)" },
    ])
    assert.deepEqual(collectSkills(join(tmp, "nowhere")), { skills: [], issues: [], warnings: [] })
  })

  test("본문 명령어 참조: 네임스페이스 아래인데 명령어 · 별칭이 아님 = SKILL_COMMAND_REF (그 외 인라인 코드는 무시)", () => {
    const dir = writeProject("refs", {
      "skills/ref/SKILL.md": skill("ref", "", "Use `todos.list`, `todos.ls`, `todos.archive`, `todos.archive`, `other.thing`, `todos` and `node.js`.\n"),
    })
    const command = defineCommand({ description: "x", input: z.object({}), execute: () => 1, aliases: ["ls"] } as never)
    const { registry } = collectRegistry({ commands: [{ id: "todos.list", file: "todos/list.ts", command }] })
    assert.deepEqual(collectSkills(dir, { registry }).warnings, [
      { code: "SKILL_COMMAND_REF", message: "skills/ref/SKILL.md: `todos.archive` is not a command (renamed or removed?)" },
    ])
    assert.deepEqual(collectSkills(dir).warnings, [])
  })
})
