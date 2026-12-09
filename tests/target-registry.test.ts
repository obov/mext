import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { buildPlugin, featureCatalog, runCli, runBuild, type CliIo, type PluginConfig } from "@obov/mext"
import { registryNamespace, registryServerProblems, registryTarget, REGISTRY_SCHEMA_URL } from "../packages/mext/src/targets/registry.ts"
import { validateJsonSchema } from "./support/json-schema.ts"

// registry target (specs/extensions.md §5.5 · §6.2): server.json = 공식 MCP Registry 스키마 (tests/fixtures/registry 사본, 2025-12-11) 통과 ·
// 필수 메타데이터가 없으면 build 오류 · mext test 실패 · --target all 에 들지 않는다

const root = join(import.meta.dirname, "..")
const SCHEMA = JSON.parse(readFileSync(join(root, "tests/fixtures/registry/server.schema.2025-12-11.json"), "utf8")) as Record<string, unknown>
let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-target-registry-"))
  symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
})
after(() => rmSync(tmp, { recursive: true, force: true }))

const schemaProblems = (server: unknown): string[] => validateJsonSchema(SCHEMA, server)

const PLUGIN: PluginConfig = {
  name: "todo",
  version: "0.1.0",
  description: "Todo list with a view",
  repository: "https://github.com/acme/todo",
  mcp: { url: "https://todo.acme.dev/mcp" },
}
const target = (plugin: PluginConfig, serverIcons?: readonly { src: string; mimeType?: string; sizes?: string[]; theme?: "light" | "dark" }[]) =>
  registryTarget({ cwd: tmp, plugin, catalog: featureCatalog([]), ...(serverIcons ? { serverIcons } : {}) })
const serverOf = (bundle: { files: ReadonlyMap<string, Uint8Array> }): Record<string, unknown> => JSON.parse(new TextDecoder().decode(bundle.files.get("server.json")!)) as Record<string, unknown>
const messages = (bundle: { issues: { message: string }[] }): string[] => bundle.issues.map((i) => i.message)

function writeProject(name: string, files: Record<string, string>): string {
  const dir = join(tmp, name)
  mkdirSync(dir, { recursive: true })
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  return dir
}
const project = (name: string, plugin: string): string => writeProject(name, { "package.json": JSON.stringify({ name, type: "module" }), "mext.config.ts": `export default { plugin: ${plugin} }\n` })

async function run(fn: typeof runBuild | typeof runCli, argv: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = ""
  let stderr = ""
  const io: CliIo = { cwd, isTTY: false, env: {}, stdin: Readable.from([]), stdout: { write: (s: string) => (stdout += s) }, stderr: { write: (s: string) => (stderr += s) } }
  const code = await fn(argv, io)
  return { code, stdout, stderr }
}

describe("공식 스키마 사본", () => {
  test("사본 = 안정 2025-12-11 ($id) · 코드의 $schema URL 과 같다", () => {
    assert.equal(SCHEMA.$id, REGISTRY_SCHEMA_URL)
    assert.match(readFileSync(join(root, "tests/fixtures/registry/SOURCE.md"), "utf8"), /2025-12-11/)
  })
})

describe("registry target 생성", () => {
  test("plugin 메타데이터만으로 server.json: 이름 = io.github.<owner>/<plugin.name> · 사본 스키마 통과 · 같은 입력 = 같은 바이트", () => {
    const bundle = target(PLUGIN)
    assert.deepEqual(bundle.issues, [])
    assert.deepEqual(bundle.warnings, [])
    assert.deepEqual(serverOf(bundle), {
      $schema: REGISTRY_SCHEMA_URL,
      name: "io.github.acme/todo",
      description: "Todo list with a view",
      version: "0.1.0",
      repository: { url: "https://github.com/acme/todo", source: "github" },
      remotes: [{ type: "streamable-http", url: "https://todo.acme.dev/mcp" }],
    })
    assert.deepEqual(schemaProblems(serverOf(bundle)), [])
    assert.deepEqual(registryServerProblems(serverOf(bundle)), [])
    assert.deepEqual([...bundle.files.keys()], ["server.json"])
    assert.equal(new TextDecoder().decode(bundle.files.get("server.json")!).endsWith("}\n"), true)
    assert.deepEqual(target(PLUGIN).files.get("server.json"), bundle.files.get("server.json"))
  })

  test("title · websiteUrl · icons: 확장 표시 이름 (anthropic → openai) · homepage · https icon 만 (data: · 상대 경로 · enum 밖 mimeType · 잘못된 sizes 는 뺀다)", () => {
    const full: PluginConfig = {
      ...PLUGIN,
      homepage: "https://todo.acme.dev",
      extensions: { "com.openai": { interface: { displayName: "Todo (OpenAI)" } }, "com.anthropic": { displayName: "Todo" } },
    }
    const bundle = target(full, [
      { src: "https://todo.acme.dev/icon.png", mimeType: "image/png", sizes: ["48x48"], theme: "light" },
      { src: "https://todo.acme.dev/icon.ico", mimeType: "image/x-icon", sizes: ["big"] },
      { src: "data:image/png;base64,AAAA" },
      { src: "./icon.png" },
    ])
    assert.deepEqual(bundle.issues, [])
    assert.deepEqual(serverOf(bundle).icons, [{ src: "https://todo.acme.dev/icon.png", mimeType: "image/png", sizes: ["48x48"], theme: "light" }, { src: "https://todo.acme.dev/icon.ico" }])
    assert.equal(serverOf(bundle).title, "Todo")
    assert.equal(serverOf(bundle).websiteUrl, "https://todo.acme.dev")
    assert.deepEqual(bundle.warnings.map((w) => [w.code, w.message]), [["PLUGIN_TARGET", "registry: 2 of 4 mcp.icons left out: the Registry takes https URLs (255 characters at most), not data: URIs or relative paths"]])
    assert.deepEqual(schemaProblems(serverOf(bundle)), [])
    const openai = target({ ...PLUGIN, extensions: { "com.openai": { interface: { displayName: "Todo (OpenAI)" } } } })
    assert.equal(serverOf(openai).title, "Todo (OpenAI)")
  })

  test("namespace: github repository → io.github.<owner> · 없으면 homepage 도메인 거꾸로 (www. 제외) · 둘 다 없음 = 오류", () => {
    assert.deepEqual(registryNamespace("https://github.com/Acme-Inc/todo.git", undefined), { namespace: "io.github.Acme-Inc", via: "github" })
    assert.deepEqual(registryNamespace("https://github.com/acme/todo/", "https://example.com"), { namespace: "io.github.acme", via: "github" })
    assert.deepEqual(registryNamespace("https://github.com/acme/todo/tree/main/sub", undefined), { namespace: "io.github.acme", via: "github" })
    assert.deepEqual(registryNamespace(undefined, "https://www.example.com/docs"), { namespace: "com.example", via: "domain" })
    assert.deepEqual(registryNamespace("https://gitlab.com/acme/todo", "https://mcp.example.com"), { namespace: "com.example.mcp", via: "domain" })
    for (const [repo, home] of [[undefined, undefined], ["https://github.com/acme", undefined], [undefined, "https://github.com/acme"], [undefined, "http://localhost:3000"], [undefined, "http://127.0.0.1"], [undefined, "not a url"]] as const) {
      assert.equal(registryNamespace(repo, home), undefined, `${repo} ${home}`)
    }
    // 추가 경로 = namespace · repository.url 이 같은 두 구간 (owner/repo)
    for (const [url, host, source] of [["https://github.com/acme/todo/tree/main/x", "github.com", "github"], ["https://gitlab.com/acme/todo.git", "gitlab.com", "gitlab"]] as const) {
      const b = target({ ...PLUGIN, repository: url, homepage: "https://acme.dev" })
      assert.deepEqual(serverOf(b).repository, { url: `https://${host}/acme/todo`, source })
      assert.deepEqual(schemaProblems(serverOf(b)), [])
    }
    assert.equal(serverOf(target({ ...PLUGIN, repository: "https://github.com/acme/todo/tree/main" })).name, "io.github.acme/todo")
    const domain = target({ ...PLUGIN, repository: undefined, homepage: "https://acme.dev" })
    assert.equal(serverOf(domain).name, "dev.acme/todo")
    assert.deepEqual(schemaProblems(serverOf(domain)), [])
  })

  test("필수 메타데이터가 없으면 생성하지 않는다 (INVALID_PLUGIN, plugin.<필드> 를 짚는다)", () => {
    const { repository: _r, description: _d, version: _v, mcp: _m, ...bare } = PLUGIN
    const bundle = target(bare)
    assert.equal(bundle.files.size, 0)
    assert.deepEqual(bundle.issues.map((i) => i.code), ["INVALID_PLUGIN", "INVALID_PLUGIN", "INVALID_PLUGIN", "INVALID_PLUGIN"])
    assert.deepEqual(messages(bundle), [
      "registry: the server name needs a namespace: set plugin.repository (https://github.com/<owner>/<repo>) or plugin.homepage (a domain you own)",
      "registry: plugin.description is required (the Registry needs 1~100 characters)",
      "registry: plugin.version is required (or version in package.json)",
      "registry: plugin.mcp.url is required (the Registry lists a remote server; mext builds no npm · PyPI · OCI package)",
    ])
    // 하나씩 빠짐
    for (const key of ["repository", "description", "version", "mcp"] as const) {
      const one = target({ ...PLUGIN, [key]: undefined })
      assert.equal(one.issues.length, 1, key)
      assert.equal(one.files.size, 0, key)
    }
  })

  test("description 101자 = 오류 (자르지 않는다) · 100자 (코드 포인트) = 통과 · version 범위 · latest = 오류 · mcp.url http(s) 아님 = 오류", () => {
    assert.deepEqual(messages(target({ ...PLUGIN, description: "가".repeat(101) })), ["registry: plugin.description is 101 characters (the Registry allows at most 100; shorten it, mext does not truncate)"])
    assert.deepEqual(target({ ...PLUGIN, description: "😀".repeat(100) }).issues, [])
    for (const version of ["^1.2.3", "~1.2.3", ">=1.2.3", "1.x", "1.x.0", "1.*", "latest", "1.0 || 2.0"]) {
      assert.match(messages(target({ ...PLUGIN, version }))[0] ?? "", /plugin\.version/, version)
    }
    assert.deepEqual(target({ ...PLUGIN, version: "2.1.0-alpha.1" }).issues, [])
    assert.deepEqual(messages(target({ ...PLUGIN, mcp: { url: "ftp://x.dev/mcp" } })), ['registry: plugin.mcp.url "ftp://x.dev/mcp" must be an http(s) URL'])
    assert.match(messages(target({ ...PLUGIN, extensions: { "com.anthropic": { displayName: "x".repeat(101) } } }))[0] ?? "", /title/)
  })

  test("경고 = 개발 주소 (loopback · http) · repository 호스트 모름 · homepage URL 아님. 생성은 한다", () => {
    const loopback = target({ ...PLUGIN, mcp: { url: "http://127.0.0.1:3310/mcp" } })
    assert.deepEqual(loopback.issues, [])
    assert.match(loopback.warnings[0]?.message ?? "", /loopback address/)
    assert.match(target({ ...PLUGIN, mcp: { url: "http://todo.acme.dev/mcp" } }).warnings[0]?.message ?? "", /plain http/)
    const odd = target({ ...PLUGIN, repository: "https://bitbucket.org/acme/todo", homepage: "https://acme.dev", description: "d" })
    assert.deepEqual(odd.issues, [])
    assert.equal(serverOf(odd).name, "dev.acme/todo")
    assert.equal("repository" in serverOf(odd), false)
    assert.match(odd.warnings[0]?.message ?? "", /repository is left out/)
    const badHome = target({ ...PLUGIN, homepage: "ftp://acme.dev" })
    assert.equal("websiteUrl" in serverOf(badHome), false)
    assert.match(badHome.warnings[0]?.message ?? "", /websiteUrl is left out/)
  })
})

describe("출력 층 검사 = 공식 스키마 사본과 같은 판정", () => {
  const valid = (): Record<string, unknown> => ({
    $schema: REGISTRY_SCHEMA_URL,
    name: "io.github.acme/todo",
    title: "Todo",
    description: "Todo list with a view",
    version: "0.1.0",
    websiteUrl: "https://todo.acme.dev",
    repository: { url: "https://github.com/acme/todo", source: "github" },
    icons: [{ src: "https://todo.acme.dev/icon.png", mimeType: "image/png", sizes: ["48x48"], theme: "dark" }],
    remotes: [{ type: "streamable-http", url: "https://todo.acme.dev/mcp" }],
  })
  const mutations: Array<[string, (s: Record<string, unknown>) => void]> = [
    ["name 없음", (s) => delete s.name],
    ["name 슬래시 없음", (s) => (s.name = "todo")],
    ["name 슬래시 둘", (s) => (s.name = "io.github.acme/a/b")],
    ["name 짧음 (minLength 3 만 걸리는 값은 없다: pattern 이 이미 3자 이상)", (s) => (s.name = "a/")],
    ["name 201자", (s) => (s.name = `io.github.acme/${"a".repeat(186)}`)],
    ["name 앞 절반 _", (s) => (s.name = "io_github.acme/todo")],
    ["name 공백", (s) => (s.name = "io.github.acme/to do")],
    ["title 빈 문자열", (s) => (s.title = "")],
    ["version 256자", (s) => (s.version = "1".repeat(256))],
    ["icon src 256자", (s) => (s.icons = [{ src: `https://a.dev/${"a".repeat(242)}` }])],
    ["remote url 공백", (s) => (s.remotes = [{ type: "streamable-http", url: "https://a.dev/m cp" }])],
    ["repository.url 누락", (s) => (s.repository = { source: "github" })],
    ["description 없음", (s) => delete s.description],
    ["description 101자", (s) => (s.description = "a".repeat(101))],
    ["description 빈 문자열", (s) => (s.description = "")],
    ["version 없음", (s) => delete s.version],
    ["version 숫자", (s) => (s.version = 1)],
    ["title 101자", (s) => (s.title = "t".repeat(101))],
    ["websiteUrl URL 아님", (s) => (s.websiteUrl = "not a url")],
    ["repository source 없음", (s) => (s.repository = { url: "https://github.com/acme/todo" })],
    ["icons 배열 아님", (s) => (s.icons = "x")],
    ["icon mimeType enum 밖", (s) => (s.icons = [{ src: "https://a.dev/i.ico", mimeType: "image/x-icon" }])],
    ["icon sizes 모양", (s) => (s.icons = [{ src: "https://a.dev/i.png", sizes: ["big"] }])],
    ["icon theme", (s) => (s.icons = [{ src: "https://a.dev/i.png", theme: "blue" }])],
    ["remote url ftp", (s) => (s.remotes = [{ type: "streamable-http", url: "ftp://a.dev/mcp" }])],
    ["remote type 모름", (s) => (s.remotes = [{ type: "websocket", url: "https://a.dev/mcp" }])],
  ]
  test("유효한 문서 = 둘 다 통과", () => {
    assert.deepEqual(schemaProblems(valid()), [])
    assert.deepEqual(registryServerProblems(valid()), [])
  })
  for (const [label, mutate] of mutations) {
    test(`위반 (${label}) = 사본 스키마도 코드도 거부`, () => {
      const s = valid()
      mutate(s)
      assert.notEqual(schemaProblems(s).length, 0, "schema fixture")
      assert.notEqual(registryServerProblems(s).length, 0, "registryServerProblems")
    })
  }
  test("스키마보다 엄격한 곳 (의도): remotes 없음 · 빈 배열 (mext 는 packages 를 만들지 않는다) · version 빈 문자열 · icon src http (스키마 설명 \"Must be an HTTPS URL\" 은 pattern 이 아니다)", () => {
    for (const mutate of [(s: Record<string, unknown>) => delete s.remotes, (s: Record<string, unknown>) => (s.remotes = []), (s: Record<string, unknown>) => (s.icons = [{ src: "http://a.dev/i.png" }]), (s: Record<string, unknown>) => (s.version = "")]) {
      const s = valid()
      mutate(s)
      assert.deepEqual(schemaProblems(s), [])
      assert.notEqual(registryServerProblems(s).length, 0)
    }
  })
})

describe("mext build --target registry", () => {
  test("plugin 전용 프로젝트: .mext/targets/registry/server.json 만 쓰고 사본 스키마 통과. 출력 줄 · 게시 안내 (실행하지 않는다)", async () => {
    const dir = project("build-ok", `{ name: "todo", version: "0.1.0", description: "Todo list with a view", repository: "https://github.com/acme/todo", mcp: { url: "https://todo.acme.dev/mcp" } }`)
    const built = await buildPlugin({ cwd: dir, target: "registry" })
    assert.deepEqual(built.files, ["targets/registry/server.json"])
    const server = JSON.parse(readFileSync(join(dir, ".mext/targets/registry/server.json"), "utf8")) as unknown
    assert.deepEqual(schemaProblems(server), [])
    const out = await run(runBuild, ["--target", "registry"], dir)
    assert.equal(out.code, 0, out.stderr)
    assert.match(out.stdout, /^Registry \(registry\): \.mext\/targets\/registry\/ \(todo@0\.1\.0, server\.json\)\nCheck: mext test --target registry · Publish \(you run it\): mcp-publisher login <github \| dns \| http> && mcp-publisher publish\n/)
  })

  test("필수 메타데이터 없음 = 빌드 오류 (exit 1), 아무것도 쓰지 않는다", async () => {
    const dir = project("build-bad", `{ name: "todo", version: "0.1.0", mcp: { url: "https://todo.acme.dev/mcp" } }`)
    const out = await run(runBuild, ["--target", "registry"], dir)
    assert.equal(out.code, 1)
    assert.match(out.stderr, /INVALID_PLUGIN/)
    assert.match(out.stderr, /plugin\.description is required/)
    assert.match(out.stderr, /needs a namespace/)
    assert.equal(existsSync(join(dir, ".mext/targets/registry")), false)
  })

  test("--target all = openai + claude 만 (registry 제외). --bundle · --archive 와 함께 = 사용법 오류. 모르는 target 안내에 registry", async () => {
    const dir = project("build-all", `{ name: "todo", version: "0.1.0", author: { name: "A" }, mcp: { url: "https://todo.acme.dev/mcp" } }`)
    const all = await buildPlugin({ cwd: dir, target: "all" })
    assert.deepEqual(all.files.filter((f) => f.startsWith("targets/registry")), [])
    assert.equal(all.files.some((f) => f.startsWith("targets/openai/")), true)
    assert.equal(all.files.some((f) => f.startsWith("targets/claude/")), true)
    for (const extra of [["--bundle", "upload"], ["--archive"]]) {
      const out = await run(runBuild, ["--target", "registry", ...extra], dir)
      assert.equal(out.code, 2, extra.join(" "))
      assert.match(out.stderr, /needs --target openai/)
    }
    const unknown = await run(runBuild, ["--target", "nope"], dir)
    assert.equal(unknown.code, 2)
    assert.match(unknown.stderr, /unknown target "nope" \(available: openai, claude, registry, all\)/)
    const noPlugin = writeProject("build-noplugin", { "package.json": "{}", "mext.config.ts": "export default {}\n" })
    assert.equal((await run(runBuild, ["--target", "registry"], noPlugin)).code, 2)
  })
})

describe("mext test --target registry", () => {
  const GOOD = `{ name: "todo", version: "0.1.0", description: "Todo list with a view", repository: "https://github.com/acme/todo", mcp: { url: "https://todo.acme.dev/mcp" } }`
  type Report = { target: string; ok: boolean; steps: { name: string; status: string; items: { status: string; message: string }[] }[] }

  test("서버 없이 통과: 산출물 pass · 수동 체크리스트 (게시는 사용자). --json 모양 · .mext 를 쓰지 않는다", async () => {
    const dir = project("test-ok", GOOD)
    const out = await run(runCli, ["test", "--target", "registry", "--json"], dir)
    assert.equal(out.code, 0, out.stderr + out.stdout)
    const report = JSON.parse(out.stdout) as Report
    assert.equal(report.target, "registry")
    assert.equal(report.ok, true)
    assert.deepEqual(report.steps.map((s) => [s.name, s.status]), [["artifacts", "pass"], ["manual", "manual"]])
    assert.deepEqual(report.steps[0]!.items, [{ status: "pass", message: "todo@0.1.0: 1 file (server.json)" }])
    assert.match(report.steps[1]!.items.map((i) => i.message).join("\n"), /mcp-publisher login[\s\S]*public address[\s\S]*https:\/\/todo\.acme\.dev\/mcp[\s\S]*packages \(npm/)
    assert.equal(existsSync(join(dir, ".mext")), false)
    const text = await run(runCli, ["test", "--target", "registry"], dir)
    assert.match(text.stdout, /^mext test --target registry: - as -\n\n1\. artifacts {2}pass\n[\s\S]*2\. manual checklist {2}manual\n/)
  })

  test("필수 메타데이터가 빠지면 실패 (exit 1): description · version · mcp.url · namespace 근거 각각", async () => {
    const cases: Array<[string, string, RegExp]> = [
      ["no-desc", `{ name: "todo", version: "0.1.0", repository: "https://github.com/acme/todo", mcp: { url: "https://todo.acme.dev/mcp" } }`, /plugin\.description is required/],
      ["no-version", `{ name: "todo", description: "d", repository: "https://github.com/acme/todo", mcp: { url: "https://todo.acme.dev/mcp" } }`, /plugin\.version is required/],
      ["no-mcp", `{ name: "todo", version: "0.1.0", description: "d", repository: "https://github.com/acme/todo" }`, /plugin\.mcp\.url is required/],
      ["no-ns", `{ name: "todo", version: "0.1.0", description: "d", mcp: { url: "https://todo.acme.dev/mcp" } }`, /needs a namespace/],
      ["long-desc", `{ name: "todo", version: "0.1.0", description: "${"d".repeat(101)}", repository: "https://github.com/acme/todo", mcp: { url: "https://todo.acme.dev/mcp" } }`, /101 characters/],
    ]
    for (const [name, plugin, pattern] of cases) {
      const dir = project(name, plugin)
      const out = await run(runCli, ["test", "--target", "registry", "--json"], dir)
      assert.equal(out.code, 1, name)
      const report = JSON.parse(out.stdout) as Report
      assert.equal(report.ok, false, name)
      assert.equal(report.steps[0]!.status, "fail", name)
      assert.match(report.steps[0]!.items.map((i) => i.message).join("\n"), new RegExp(`INVALID_PLUGIN: registry: .*${pattern.source}`), name)
      assert.deepEqual(report.steps[1], { name: "manual", status: "manual", items: [] }, name)
    }
  })

  test("loopback mcp.url = 경고 (exit 0). plugin 설정 없음 = 사용법 오류 exit 2. --target all 에 registry 단계 없음", async () => {
    const dir = project("test-warn", GOOD.replace("https://todo.acme.dev/mcp", "http://127.0.0.1:3310/mcp"))
    const out = await run(runCli, ["test", "--target", "registry", "--json"], dir)
    assert.equal(out.code, 0)
    const report = JSON.parse(out.stdout) as Report
    assert.equal(report.steps[0]!.status, "warn")
    assert.match(report.steps[0]!.items.map((i) => `${i.status} ${i.message}`).join("\n"), /warn PLUGIN_TARGET: registry: .*loopback/)
    const noPlugin = writeProject("test-noplugin", { "package.json": "{}", "mext.config.ts": "export default {}\n" })
    assert.equal((await run(runCli, ["test", "--target", "registry"], noPlugin)).code, 2)
    const all = project("test-all", `{ name: "todo", version: "0.1.0", author: { name: "A" } }`)
    const allOut = await run(runCli, ["test", "--target", "all", "--json", "--no-codex", "--no-claude", "--no-install"], all)
    const steps = (JSON.parse(allOut.stdout) as { steps: { target?: string }[] }).steps
    assert.equal(steps.some((s) => s.target === "registry"), false)
  })
})
