import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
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
  type PluginConfig,
} from "@obov/mext"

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
      ["targets/openai/mcp.json", "targets/openai/plugin.json", "targets/openai/skills/todo-setup/SKILL.md", "targets/openai/skills/todo-triage/SKILL.md"],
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
          extensions: {
            "com.openai": {
              interface: { displayName: "Todo", shortDescription: "My todos with a view", category: "Productivity", defaultPrompt: "Show my todos" },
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
    // entrypoint 표시: todos.list · todos.import title · icons (light · dark) + mcp.icons = 경고 없음
    assert.deepEqual(built.warnings.filter((w) => w.code === "PLUGIN_TARGET"), [])
    assert.deepEqual(
      { name: built.target?.name, skills: built.target?.skills, mcp: built.target?.mcp, app: built.target?.app },
      { name: "todo", skills: ["todo-setup", "todo-triage"], mcp: true, app: false },
    )
  })

  test("interface 경로 · apps → 자산 복사 · .app.json. plugin_ id = 경고. 같은 입력 = 같은 바이트. build 출력 한 줄", async () => {
    const dir = writeProject("full", {
      "package.json": JSON.stringify({ name: "x", type: "module", dependencies: { "@obov/mext": "*", zod: "*" } }),
      "mext.config.ts": `export default { mcp: { name: "srv" }, plugin: { name: "full", version: "2.0.0", author: { name: "A", url: "https://a.example" }, keywords: ["k"], license: "MIT",
        mcp: { url: "https://full.example.com/mcp" },
        extensions: { "com.openai": { interface: { displayName: "Full", logo: "./assets/logo.png", composerIcon: "./assets/icon.svg" }, apps: { main: { id: "plugin_asdk_app_1" } } } } } }\n`,
      "commands/a/b.ts": `import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand({ description: "b", input: z.object({}), execute: () => 1 })\n`,
      "assets/logo.png": "PNG",
      "assets/icon.svg": "<svg/>",
      "skills/b-skill/SKILL.md": skill("b-skill"),
      "skills/a-skill/SKILL.md": skill("a-skill", 'compatibility: "Needs network access"\n'),
      "skills/a-skill/scripts/run.sh": "echo hi\n",
    })
    const r = await cli(dir, ["--target", "openai"])
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /\nPlugin \(openai\): \.mext\/targets\/openai\/ \(full@2\.0\.0, 2 skills, mcp\.json, \.app\.json\)\n$/)
    assert.match(r.stderr, /warning: com\.openai\/apps: apps\.main\.id starts with "plugin_"/)
    const out = join(dir, ".mext/targets/openai")
    const manifest = JSON.parse(readFileSync(join(out, "plugin.json"), "utf8")) as Record<string, unknown>
    assert.deepEqual(Object.keys(manifest), ["$schema", "name", "version", "author", "license", "keywords", "extensions"])
    assert.deepEqual(manifest.extensions, {
      "com.openai": { apps: "./.app.json", interface: { displayName: "Full", logo: "./assets/logo.png", composerIcon: "./assets/icon.svg" } },
    })
    assert.deepEqual(JSON.parse(readFileSync(join(out, ".app.json"), "utf8")), { apps: { main: { id: "plugin_asdk_app_1" } } })
    assert.equal(readFileSync(join(out, "assets/logo.png"), "utf8"), "PNG")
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
      [["--target", "claude"], /error: unknown target "claude" \(available: openai\)/],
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
    assert.deepEqual(ok.warnings.filter((w) => w.code === "ENTRYPOINT_LABEL" || w.code === "PLUGIN_TARGET"), [])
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
