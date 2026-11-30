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
  createResourceSet,
  defineCommand,
  defineResource,
  formatBuildSummary,
  localPrincipal,
  manifestHash,
  MextBuildError,
  serveMcpStdio,
  uiApprovalWarnings,
  uiProjectIssues,
  withResources,
  withViews,
  type BuildManifest,
  type Command,
  type Principal,
  type Registry,
  type UiViews,
} from "@obov/mext"
import { loadBuild } from "@obov/mext/start"
import { CLIENT_CAPABILITIES_KEY, errorOf, exec, legacyRpc, readRpc, result, rpc, StdioClient, withHttp, type RpcOptions } from "./support/boundary.ts"

// MCP Apps 화면 (specs/apps.md) 단계 1: defineCommand ui 형식 검사 (INVALID_UI) · 프로젝트 검사 (entry · 예약 접두 · dispatcher 이름) ·
// 승인 빌드 경고 · manifest commands[].ui · build 표 UI 열. 단계 3: UI 자원 (resources/list · read · expose · 캐시 힌트 · capability).
// 단계 4: 도구 연결 (execute · split 의 ui 명령어 도구 · _meta.ui · help 제외) · 확장 협상 (선언 · 클라이언트 판정 3경우)

const root = join(import.meta.dirname, "..")
let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-apps-"))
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

/** Registry 형식 검사 결과: [code, message] */
function issuesOf(ui: unknown): [string, string][] {
  const { issues } = collectRegistry({ commands: [{ id: "a.b", file: "a/b.ts", command: cmd({ ui }) }] })
  return issues.map((i) => [i.code, i.message])
}

describe("ui 형식 (INVALID_UI)", () => {
  const bad: [string, unknown, RegExp][] = [
    ["값 종류", 42, /ui must be an entry path/],
    ["빈 객체", {}, /ui needs entry or visibility/],
    ["entry 확장자", "./view.htm", /ui\.entry must be an \.html file/],
    ["entry 절대 경로", "/abs/view.html", /ui\.entry must be relative/],
    ["visibility 빈 배열", { visibility: [] }, /ui\.visibility must be a non-empty array/],
    ["visibility 값", { visibility: ["user"] }, /ui\.visibility: unknown value "user"/],
    ["visibility 중복", { visibility: ["app", "app"] }, /ui\.visibility has duplicates/],
    ["csp origin 형식", { entry: "./v.html", csp: { connectDomains: ["api.example.com"] } }, /ui\.csp\.connectDomains: "api\.example\.com" is not an origin/],
    ["csp 경로 포함", { entry: "./v.html", csp: { resourceDomains: ["https://cdn.example.com/x"] } }, /is not an origin/],
    ["와일드카드 = resourceDomains 만", { entry: "./v.html", csp: { connectDomains: ["https://*.example.com"] } }, /ui\.csp\.connectDomains: "https:\/\/\*\.example\.com"/],
    ["csp 모르는 키", { entry: "./v.html", csp: { scriptDomains: [] } }, /unknown ui\.csp key: scriptDomains/],
    ["permissions 값", { entry: "./v.html", permissions: ["clipboard"] }, /ui\.permissions: unknown permission "clipboard"/],
    ["prefersBorder", { entry: "./v.html", prefersBorder: "yes" }, /ui\.prefersBorder must be a boolean/],
    ["domain", { entry: "./v.html", domain: "" }, /ui\.domain must be a non-empty string/],
    ["entry 없는 csp", { visibility: ["app"], csp: { connectDomains: ["https://api.example.com"] } }, /ui\.csp needs ui\.entry/],
    ["entry 없는 permissions · prefersBorder", { visibility: ["app"], permissions: ["camera"], prefersBorder: true }, /ui\.permissions · ui\.prefersBorder need ui\.entry/],
    ["모르는 키", { entry: "./v.html", view: "x" }, /unknown ui key: view/],
    ["entrypoints 빈 배열", { entry: "./v.html", entrypoints: [] }, /ui\.entrypoints must be a non-empty array of "global" · "thread"/],
    ["entrypoints 값 (file = 범위 밖)", { entry: "./v.html", entrypoints: ["file"] }, /ui\.entrypoints: unknown value "file"/],
    ["entrypoints 중복", { entry: "./v.html", entrypoints: ["global", "global"] }, /ui\.entrypoints has duplicates/],
    ["entry 없는 entrypoints", { visibility: ["app"], entrypoints: ["global"] }, /ui\.entrypoints needs ui\.entry/],
  ]
  for (const [name, ui, message] of bad) {
    test(name, () => {
      const got = issuesOf(ui)
      assert.ok(got.length > 0 && got.every(([code]) => code === "INVALID_UI"), JSON.stringify(got))
      assert.ok(got.some(([, m]) => message.test(m)), JSON.stringify(got))
    })
  }

  test("통과: 문자열 · 객체 전부 · 와일드카드 resourceDomains · 정규형 (얼린 사본 · 키 순서)", () => {
    const declared = {
      domain: "abc.example.com",
      prefersBorder: false,
      permissions: ["clipboardWrite", "camera"],
      csp: { resourceDomains: ["https://*.cdn.example.com"], connectDomains: ["https://api.example.com", "wss://rt.example.com:8443"] },
      visibility: ["app", "model"],
      entry: "./_view/index.html",
    }
    const c = cmd({ ui: declared })
    declared.permissions.push("microphone")
    const { registry, issues } = collectRegistry({ commands: [{ id: "a.b", file: "a/b.ts", command: c }, { id: "a.c", file: "a/c.ts", command: cmd({ ui: "./v.html" }) }] })
    assert.deepEqual(issues, [])
    const ui = registry.commands.get("a.b")!.ui!
    assert.deepEqual(Object.keys(ui), ["entry", "visibility", "csp", "permissions", "prefersBorder", "domain"])
    assert.deepEqual(Object.keys(ui.csp!), ["connectDomains", "resourceDomains"])
    assert.deepEqual(ui.permissions, ["clipboardWrite", "camera"])
    assert.ok(Object.isFrozen(ui) && Object.isFrozen(ui.csp))
    assert.deepEqual(registry.commands.get("a.c")!.ui, { entry: "./v.html" })
  })

  test("entrypoints: 입력 {} 를 받지 못하는 명령어 = INVALID_EXTENSION (필수 입력 이름). optional · default = 통과 · 별칭 = extensions 로 옮긴다", () => {
    const message = 'extensions["com.openai"].entrypoints: hosts open the view with input {}, but the input requires text (make it optional or give it a default)'
    for (const declared of [{ ui: { entry: "./v.html", entrypoints: ["global"] } }, { ui: "./v.html", extensions: { "com.openai": { entrypoints: ["global"] } } }]) {
      const required = defineCommand({ description: "x", input: z.object({ text: z.string(), n: z.number().optional() }), execute, ...declared } as never)
      const { issues } = collectRegistry({ commands: [{ id: "a.b", file: "a/b.ts", command: required }] })
      assert.deepEqual(issues.map((i) => [i.code, i.message]), [["INVALID_EXTENSION", message]])
    }
    const fine = defineCommand({ description: "x", input: z.object({ q: z.string().optional(), page: z.number().default(1) }), execute, ui: { entry: "./v.html", entrypoints: ["thread", "global"] } })
    const ok = collectRegistry({ commands: [{ id: "a.c", file: "a/c.ts", command: fine }] })
    assert.deepEqual(ok.issues, [])
    const c = ok.registry.commands.get("a.c")!
    assert.deepEqual(c.ui, { entry: "./v.html" })
    assert.deepEqual(c.extensions, { "com.openai": { entrypoints: ["thread", "global"] } })
    assert.deepEqual(c.deprecatedAliases, [["ui.entrypoints", "com.openai/entrypoints"]])
  })

  test("extensions entrypoints: 형식 · ui.entry 없음 · 별칭과 함께 = INVALID_EXTENSION", () => {
    const of = (extra: Record<string, unknown>) => collectRegistry({ commands: [{ id: "a.b", file: "a/b.ts", command: cmd(extra) }] }).issues.map((i) => [i.code, i.message])
    const ext = (value: unknown) => ({ extensions: { "com.openai": { entrypoints: value } } })
    assert.deepEqual(of({ ui: "./v.html", ...ext([]) }), [
      ["INVALID_EXTENSION", 'extensions["com.openai"].entrypoints: must be a non-empty array of "global" · "thread" · { type: "file", extensions }'],
    ])
    assert.match(of({ ui: "./v.html", ...ext(["file"]) })[0]![1]!, /^extensions\["com\.openai"\]\.entrypoints\.0: Invalid input/)
    assert.deepEqual(of({ ui: "./v.html", ...ext(["global", "global"]) }), [
      ["INVALID_EXTENSION", 'extensions["com.openai"].entrypoints: has the same entrypoint type twice (one each of global · thread · file)'],
    ])
    assert.deepEqual(of({ ui: { visibility: ["app"] }, ...ext(["global"]) }), [["INVALID_EXTENSION", 'extensions["com.openai"].entrypoints: needs ui.entry (there is no view to open)']])
    assert.deepEqual(of({ ...ext(["global"]) }), [["INVALID_EXTENSION", 'extensions["com.openai"].entrypoints: needs ui.entry (there is no view to open)']])
    assert.deepEqual(of({ ui: { entry: "./v.html", entrypoints: ["global"] }, ...ext(["global"]) }), [
      ["INVALID_EXTENSION", 'ui.entrypoints and extensions["com.openai"].entrypoints declare the same thing; keep extensions["com.openai"].entrypoints'],
    ])
  })

  test("file entrypoint: 확장자 형식 · 종류별 1개 · FileInput 판정 = INVALID_EXTENSION. global + file (file optional) = 통과", () => {
    const of = (input: z.ZodType, value: unknown) =>
      collectRegistry({
        commands: [{ id: "cad.open", file: "cad/open.ts", command: defineCommand({ description: "x", input, readOnly: true, execute, ui: "./v.html", extensions: { "com.openai": { entrypoints: value } } } as never) }],
      }).issues.map((i) => i.message)
    const fileInput = z.object({ file: z.object({ name: z.string(), resourceUri: z.string() }) })
    const at = 'extensions["com.openai"].entrypoints'
    const file = (...extensions: string[]) => ({ type: "file", extensions })
    assert.deepEqual(of(fileInput, [file(".stl", ".step")]), [])
    assert.match(of(fileInput, [file()])[0]!, /entrypoints\.0\.extensions: must list at least one file extension/)
    assert.match(of(fileInput, [file("stl")])[0]!, /entrypoints\.0\.extensions\.0: must be a file extension starting with "\."/)
    assert.match(of(fileInput, [file(".a b")])[0]!, /must be a file extension starting with "\."/)
    assert.match(of(fileInput, [file(".stl", ".STL")])[0]!, /entrypoints\.0\.extensions: has duplicates \(case-insensitive\)/)
    assert.match(of(fileInput, [{ type: "file", extensions: [".stl"], label: "x" }])[0]!, /Invalid input|Unrecognized key/)
    assert.deepEqual(of(fileInput, [file(".stl"), file(".obj")]), [`${at}: has the same entrypoint type twice (one each of global · thread · file)`])
    // FileInput 불일치 = 오류 (호스트가 늘 이 모양으로 부른다)
    assert.deepEqual(of(z.object({ path: z.string() }), [file(".stl")]), [
      `${at}: file entrypoint: hosts call the tool with { file: { name, resourceUri } }, but the input rejects it at path`,
    ])
    assert.deepEqual(of(z.object({}), [file(".stl")]), [
      `${at}: file entrypoint: the input drops file.name or file.resourceUri (declare file: z.object({ name: z.string(), resourceUri: z.string() }))`,
    ])
    // 표본 name = 첫 확장자 (확장자 refine 통과)
    const stlOnly = z.object({ file: z.object({ name: z.string().endsWith(".stl"), resourceUri: z.string() }) })
    assert.deepEqual(of(stlOnly, [file(".stl")]), [])
    // global + file: {} · FileInput 둘 다
    assert.deepEqual(of(fileInput, ["global", file(".stl")]), [
      `${at}: hosts open the view with input {}, but the input requires file (make it optional or give it a default)`,
    ])
    assert.deepEqual(of(fileInput.partial(), ["global", "thread", file(".stl")]), [])
  })

  test("ui 없는 명령어 = RegisteredCommand.ui 없음", () => {
    const { registry } = collectRegistry({ commands: [{ id: "a", command: cmd() }] })
    assert.equal("ui" in registry.commands.get("a")!, false)
    assert.equal("ui" in cmd(), false)
  })
})

describe("프로젝트 검사 · 승인 경고", () => {
  const registryOf = (commands: Record<string, Command>) =>
    collectRegistry({ commands: Object.entries(commands).map(([id, command]) => ({ id, file: `${id.split(".").join("/")}.ts`, command })) }).registry

  test("entry 파일 없음 · 프로젝트 밖 · dispatcher 이름 (execute · split) · 예약 접두 자원", () => {
    const dir = writeProject("checks", { "commands/sales/_view/report.html": "<!doctype html>" })
    const registry = registryOf({
      "sales.report": cmd({ ui: "./_view/report.html" }),
      "sales.missing": cmd({ ui: "./_view/missing.html" }),
      "sales.outside": cmd({ ui: "../../../outside.html" }),
      execute: cmd({ ui: { visibility: ["app"] } }),
      query: cmd({ ui: { visibility: ["app"] } }),
    })
    const options = { commandsDir: join(dir, "commands"), cwd: dir, resourceUris: ["ui://mext/custom", "ui://other/x", "docs://readme"] }
    const got = uiProjectIssues(registry, options).map((i) => [i.code, i.id ?? "-", i.message])
    assert.deepEqual(
      got.map(([code, id]) => [code, id]),
      [
        ["INVALID_UI", "execute"],
        ["INVALID_UI", "sales.missing"],
        ["INVALID_UI", "sales.outside"],
        ["INVALID_UI", "-"],
      ],
    )
    assert.match(got[1]![2]!, /ui\.entry \.\/_view\/missing\.html not found/)
    assert.match(got[2]![2]!, /outside the project directory/)
    assert.match(got[3]![2]!, /resource ui:\/\/mext\/custom: ui:\/\/mext\/ is reserved/)
    const split = uiProjectIssues(registry, { ...options, tools: "split", resourceUris: [] }).map((i) => i.id)
    assert.ok(split.includes("query") && !split.includes("execute"))
    assert.deepEqual(uiProjectIssues(registry, { ...options, tools: "command", resourceUris: [] }).map((i) => i.id), ["sales.missing", "sales.outside"])
    // mcp.name 이 접두를 정한다
    assert.deepEqual(uiProjectIssues(registry, { ...options, tools: "command", serverName: "shop", resourceUris: ["ui://mext/custom", "ui://shop/x"] }).at(-1)?.message.includes("ui://shop/x"), true)
  })

  test("ui 명령어가 없으면 검사하지 않는다 (예약 접두 자원도 통과)", () => {
    const registry = registryOf({ execute: cmd() })
    assert.deepEqual(uiProjectIssues(registry, { commandsDir: "/nowhere", cwd: "/nowhere", resourceUris: ["ui://mext/custom"] }), [])
  })

  test("승인 경고 = visibility 에 app 포함 (없음 = 기본 둘 다) + needsApproval · requiresConfirmation", () => {
    const registry = registryOf({
      "a.default": cmd({ ui: "./v.html", needsApproval: true }),
      "a.app": cmd({ ui: { visibility: ["app"] }, requiresConfirmation: true }),
      "a.conditional": cmd({ ui: { visibility: ["model", "app"] }, needsApproval: () => true }),
      "a.model": cmd({ ui: { entry: "./v.html", visibility: ["model"] }, needsApproval: true }),
      "a.plain": cmd({ ui: "./v.html" }),
      "a.no-ui": cmd({ needsApproval: true }),
    })
    const warnings = uiApprovalWarnings(registry)
    assert.deepEqual(
      warnings.map((w) => w.split(":")[0]),
      ["a.app", "a.conditional", "a.default"],
    )
    assert.match(warnings[0]!, /prefer domain-state approval \(specs\/apps\.md §8\)/)
  })
})

describe("mext build", () => {
  const VIEW = `<!doctype html><html><body>view</body></html>\n`
  const COMMANDS: Record<string, string> = {
    "commands/sales/report.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "Report", input: z.object({ quarter: z.string() }), readOnly: true,
  ui: { entry: "./_report/view.html", csp: { connectDomains: ["https://api.example.com"] }, prefersBorder: true },
  execute: () => ({ rows: [] }) })
`,
    "commands/sales/_report/view.html": VIEW,
    "commands/sales/refresh.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "Refresh", input: z.object({}), readOnly: true, ui: { visibility: ["app"] },
  authorize: () => true, execute: () => ({ rows: [] }) })
`,
    "commands/sales/publish.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "Publish", input: z.object({}), ui: "./_report/view.html", needsApproval: true, execute: () => null })
`,
    "commands/ping.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "Ping", input: z.object({}), readOnly: true, execute: () => "pong" })
`,
  }

  test("manifest commands[].ui (uri = ui://<mcp.name>/<ID>) · 경고 UI_APPROVAL · build 표 UI 열 · 고객 CLI 내장 manifest 에 ui 없음 · manifestHash 불변", async () => {
    const dir = writeProject("build-ok", {
      "mext.config.ts": `export default { mcp: { name: "shop" }, cli: { bin: "demo", url: "https://example.com/mcp" } }\n`,
      ...COMMANDS,
    })
    const result = await buildProject({ cwd: dir, outDir: join(dir, ".mext") })
    const onDisk = JSON.parse(readFileSync(join(dir, ".mext/manifest.json"), "utf8")) as BuildManifest
    const byId = Object.fromEntries(onDisk.commands.map((c) => [c.id, c]))
    assert.deepEqual(byId["sales.report"]!.ui, {
      uri: "ui://shop/sales.report",
      entry: "./_report/view.html",
      file: "ui/sales/report.html",
      csp: { connectDomains: ["https://api.example.com"] },
      prefersBorder: true,
    })
    assert.deepEqual(byId["sales.refresh"]!.ui, { visibility: ["app"] })
    assert.equal("ui" in byId["ping"]!, false)
    assert.deepEqual(
      result.warnings.filter((w) => w.code === "UI_APPROVAL").map((w) => w.message.split(":")[0]),
      ["sales.publish"],
    )
    const summary = formatBuildSummary(result, dir)
    assert.match(summary, /Command +Safety +Scopes +UI/)
    assert.match(summary, /sales\.report +readOnly +- +view · model · app/)
    assert.match(summary, /sales\.refresh +readOnly +- +app/)
    assert.match(summary, /ping +readOnly +- +-/)
    assert.ok(!readFileSync(join(dir, ".mext/cli/bin.js"), "utf8").includes("ui://shop"), "고객 CLI 내장 manifest 에 ui 가 없다")
    // ui 는 manifestHash 입력이 아니다
    const plain = onDisk.commands.map(({ ui: _ui, module: _m, ...c }) => c)
    assert.equal(onDisk.manifestHash, manifestHash(plain))
    // mext start (lazy Registry) = 소스 Registry 와 같은 정규형
    const { registry } = await loadBuild(join(dir, ".mext"))
    assert.deepEqual(registry.commands.get("sales.report")!.ui, {
      entry: "./_report/view.html",
      csp: { connectDomains: ["https://api.example.com"] },
      prefersBorder: true,
    })
    assert.deepEqual(registry.commands.get("sales.refresh")!.ui, { visibility: ["app"] })
    assert.equal("ui" in registry.commands.get("ping")!, false)
  })

  test("ui 없는 프로젝트 = manifest 에 ui 없음 · build 표 UI 열 없음", async () => {
    const dir = writeProject("build-plain", { "commands/ping.ts": COMMANDS["commands/ping.ts"]! })
    const result = await buildProject({ cwd: dir, outDir: join(dir, ".mext") })
    assert.ok(result.manifest.commands.every((c) => !("ui" in c)))
    assert.doesNotMatch(formatBuildSummary(result, dir), /UI/)
    assert.deepEqual(result.warnings.filter((w) => w.code === "UI_APPROVAL"), [])
  })

  test("빌드 오류 = 형식 · entry · 예약 접두 · dispatcher 이름을 다른 issue 와 함께 한 번에", async () => {
    const dir = writeProject("build-bad", {
      ...COMMANDS,
      "commands/sales/broken.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "Broken", input: z.object({}), ui: { visibility: ["user"] }, execute: () => null })
`,
      "commands/sales/lost.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "Lost", input: z.object({}), ui: "./_lost.html", execute: () => null })
`,
      "commands/execute.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "Execute", input: z.object({}), ui: { visibility: ["app"] }, execute: () => null })
`,
      "resources/custom.ts": `import { defineResource } from "@obov/mext"
export default defineResource({ uri: "ui://mext/custom", description: "Custom view", read: () => "<html></html>" })
`,
      "commands/Bad.ts": "export default 1\n",
    })
    const error = await buildProject({ cwd: dir, outDir: join(dir, ".mext") }).then(
      () => assert.fail("build succeeded"),
      (e: unknown) => e,
    )
    assert.ok(error instanceof MextBuildError)
    assert.deepEqual(
      error.issues.map((i) => [i.code, i.id ?? i.file ?? "-"]).sort((a, b) => (a.join(" ") < b.join(" ") ? -1 : 1)),
      [
        ["INVALID_SEGMENT", "Bad.ts"],
        ["INVALID_UI", "-"],
        ["INVALID_UI", "execute"],
        ["INVALID_UI", "sales.broken"],
        ["INVALID_UI", "sales.lost"],
      ],
    )
  })
})

/* ---------------------------------------------------------------- 단계 3: UI 자원 */

describe("UI 자원 (resources/list · read)", () => {
  const view = (html: string) => `<!doctype html><title>${html}</title>`
  const commands = (extra: { expose?: boolean } = {}) =>
    createRegistry({
      commands: [
        {
          id: "sales.report",
          file: "sales/report.ts",
          command: cmd({
            description: "Sales report",
            readOnly: true,
            scopes: ["sales:read"],
            ui: { entry: "./_report/view.html", csp: { connectDomains: ["https://api.example.com"] }, permissions: ["clipboardWrite", "camera"], prefersBorder: true },
          }),
        },
        { id: "sales.chart", file: "sales/chart.ts", command: cmd({ description: "Chart", readOnly: true, ui: "./_chart.html" }) },
        // 화면 없는 ui (visibility 만) = UI 자원 없음
        { id: "sales.refresh", file: "sales/refresh.ts", command: cmd({ description: "Refresh", ui: { visibility: ["app"] } }) },
        {
          id: "admin.panel",
          file: "admin/panel.ts",
          command: cmd({ description: "Admin panel", readOnly: true, ui: "./_panel.html", ...(extra.expose ? { expose: { mcp: false } } : {}) }),
        },
        { id: "ping", file: "ping.ts", command: cmd({ description: "Ping", readOnly: true }) },
      ],
    })
  const views = (ttlMs?: number): UiViews => ({
    ...(ttlMs !== undefined ? { ttlMs } : {}),
    async html(id) {
      return id === "ping" || id === "sales.refresh" ? undefined : view(id)
    },
  })
  const TOKENS: Record<string, Principal> = {
    web: { id: "u1", kind: "token", scopes: [], surface: "web" },
    bot: { id: "b1", kind: "token", scopes: [] },
  }
  const auth = ({ authorization }: { authorization: string | undefined }): Principal => TOKENS[(authorization ?? "").replace(/^Bearer\s+/i, "")] ?? (() => { throw new Error("unknown token") })()
  /** 2026-07-28 resources/read (Mcp-Name = uri 헤더) */
  const readUi = (url: string, uri: string, who: RpcOptions = {}) => rpc(url, "resources/read", { uri }, { ...who, headers: { "Mcp-Name": uri } })
  // permissions = 사양 모양 { <이름>: {} } (defineCommand 의 배열을 바꾼다)
  const REPORT_META = { ui: { csp: { connectDomains: ["https://api.example.com"] }, permissions: { clipboardWrite: {}, camera: {} }, prefersBorder: true } }

  test("목록 = 화면 있는 ui 명령어 (name = ID · mimeType · _meta.ui) · read = HTML · 캐시 public 300000 · scopes 없음 (anonymous) · capability", async () => {
    const registry = withViews(commands(), views())
    await withHttp({ registry, name: "shop" }, async (server) => {
      const list = await result<{ resources: unknown[]; ttlMs: number; cacheScope: string }>(await rpc(server.url, "resources/list"))
      assert.deepEqual(list.resources, [
        { uri: "ui://shop/admin.panel", name: "admin.panel", description: "Admin panel", mimeType: "text/html;profile=mcp-app" },
        { uri: "ui://shop/sales.chart", name: "sales.chart", description: "Chart", mimeType: "text/html;profile=mcp-app" },
        { uri: "ui://shop/sales.report", name: "sales.report", description: "Sales report", mimeType: "text/html;profile=mcp-app", _meta: REPORT_META },
      ])
      // 목록 캐시 = mext.md §12.3 그대로
      assert.deepEqual([list.ttlMs, list.cacheScope], [300_000, "private"])
      const read = await result<{ contents: unknown[]; ttlMs: number; cacheScope: string }>(await readUi(server.url, "ui://shop/sales.report"))
      assert.deepEqual(read.contents, [{ uri: "ui://shop/sales.report", mimeType: "text/html;profile=mcp-app", text: view("sales.report"), _meta: REPORT_META }])
      assert.deepEqual([read.ttlMs, read.cacheScope], [300_000, "public"])
      const discover = await result<{ capabilities: Record<string, unknown> }>(await rpc(server.url, "server/discover"))
      assert.deepEqual(discover.capabilities.resources, { subscribe: false, listChanged: false })
      // 화면 없는 명령어 · 모르는 uri = 없는 자원 (-32602)
      for (const uri of ["ui://shop/sales.refresh", "ui://shop/ping", "ui://shop/nope", "ui://mext/sales.report"]) {
        const body = await readRpc(await readUi(server.url, uri))
        assert.equal(body.error?.code, -32602, uri)
      }
    })
  })

  test("expose 로 숨긴 명령어 = 목록 없음 · read -32602. 보이는 호출자 = 읽음. expose 를 쓰면 read 캐시 private", async () => {
    const registry = withViews(commands({ expose: true }), views())
    await withHttp({ registry, name: "shop", auth }, async (server) => {
      const uris = async (who: RpcOptions) =>
        (await result<{ resources: { uri: string }[] }>(await rpc(server.url, "resources/list", {}, who))).resources.map((r) => r.uri)
      assert.deepEqual(await uris({ token: "bot" }), ["ui://shop/sales.chart", "ui://shop/sales.report"])
      assert.deepEqual(await uris({ token: "web" }), ["ui://shop/admin.panel", "ui://shop/sales.chart", "ui://shop/sales.report"])
      const hidden = await readRpc(await readUi(server.url, "ui://shop/admin.panel", { token: "bot" }))
      assert.equal(hidden.error?.code, -32602)
      assert.equal(JSON.stringify(hidden).includes("Admin panel"), false)
      const seen = await result<{ contents: { text: string }[]; cacheScope: string }>(await readUi(server.url, "ui://shop/admin.panel", { token: "web" }))
      assert.equal(seen.contents[0]!.text, view("admin.panel"))
      assert.equal(seen.cacheScope, "private")
    })
  })

  test("mext dev 공급 (ttlMs 0) = read ttlMs 0. 2025 요청 = 캐시 필드 없음", async () => {
    await withHttp({ registry: withViews(commands(), views(0)), name: "shop" }, async (server) => {
      const read = await result<{ ttlMs: number; cacheScope: string }>(await readUi(server.url, "ui://shop/sales.chart"))
      assert.deepEqual([read.ttlMs, read.cacheScope], [0, "public"])
      const legacy = await readRpc(await legacyRpc(server.url, "resources/read", { uri: "ui://shop/sales.chart" }))
      assert.deepEqual(legacy.result, { contents: [{ uri: "ui://shop/sales.chart", mimeType: "text/html;profile=mcp-app", text: view("sales.chart") }] })
    })
  })

  test("resources/ 자원과 함께: 목록 uri 순 · 자원 read 는 그대로 (ttlMs 0 · private)", async () => {
    const resources = createResourceSet([{ resource: defineResource({ uri: "config://app", description: "App config", read: () => "cfg" }) }])
    await withHttp({ registry: withViews(withResources(commands(), resources), views()), name: "shop" }, async (server) => {
      const list = await result<{ resources: { uri: string }[] }>(await rpc(server.url, "resources/list"))
      assert.deepEqual(list.resources.map((r) => r.uri), ["config://app", "ui://shop/admin.panel", "ui://shop/sales.chart", "ui://shop/sales.report"])
      const read = await result<{ contents: { text: string }[]; ttlMs: number; cacheScope: string }>(await readUi(server.url, "config://app"))
      assert.deepEqual([read.contents[0]!.text, read.ttlMs, read.cacheScope], ["cfg", 0, "private"])
    })
  })

  test("stdio = HTTP 와 같은 목록 · read", async () => {
    const registry = withViews(commands(), views())
    let http: { list: unknown; read: unknown } | undefined
    await withHttp({ registry, name: "shop" }, async (server) => {
      http = {
        list: await result(await rpc(server.url, "resources/list")),
        read: await result(await readUi(server.url, "ui://shop/sales.report")),
      }
    })
    const client = new StdioClient()
    const server = serveMcpStdio({ registry, name: "shop", principal: localPrincipal("tester"), stdin: client.stdin, stdout: client.stdout })
    try {
      assert.deepEqual(await client.request("resources/list"), http!.list)
      assert.deepEqual(await client.request("resources/read", { uri: "ui://shop/sales.report" }), http!.read)
    } finally {
      client.stdin.end()
      await server.closed
    }
  })

  test("화면 있는 ui 명령어가 없으면 resources 핸들러 없음 (지금과 같다)", async () => {
    const registry: Registry = withViews(createRegistry({ commands: [{ id: "ping", file: "ping.ts", command: cmd({ description: "Ping", ui: { visibility: ["app"] } }) }] }), views())
    await withHttp({ registry, name: "shop" }, async (server) => {
      const discover = await result<{ capabilities: Record<string, unknown> }>(await rpc(server.url, "server/discover"))
      assert.equal(discover.capabilities.resources, undefined)
    })
  })
})

/* ---------------------------------------------------------------- 단계 4: 도구 연결 · 확장 협상 */

describe("도구 연결 · 확장 협상", () => {
  const UI_CLIENT = { [CLIENT_CAPABILITIES_KEY]: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } } }
  const ran: string[] = []
  const registryOf = (extra: { expose?: boolean } = {}): Registry =>
    withViews(
      createRegistry({
        commands: [
          { id: "ping", file: "ping.ts", command: cmd({ description: "Ping", readOnly: true, execute: () => (ran.push("ping"), "pong") }) },
          {
            id: "sales.report",
            file: "sales/report.ts",
            command: cmd({ description: "Sales report", readOnly: true, ui: "./_report.html", execute: () => (ran.push("report"), { total: 3 }), ...(extra.expose ? { expose: { mcp: false } } : {}) }),
          },
          {
            id: "sales.refresh",
            file: "sales/refresh.ts",
            command: defineCommand({
              description: "Refresh (view only)",
              input: z.object({ ok: z.boolean() }),
              readOnly: true,
              ui: { visibility: ["app"] },
              ...(extra.expose ? { expose: { mcp: false } } : {}),
              // 화면 전용도 모델이 부를 수 있다고 보고 지킨다 (§6)
              authorize: (input) => input.ok,
              execute: () => (ran.push("refresh"), { refreshed: true }),
            }),
          },
        ],
      }),
      { html: async (id) => `<p>${id}</p>` },
    )
  const list = async (url: string, options: RpcOptions = {}) =>
    (await result<{ tools: { name: string; description: string; _meta?: Record<string, any> }[] }>(await rpc(url, "tools/list", {}, options))).tools
  const names = (tools: { name: string }[]) => tools.map((t) => t.name)

  test("execute · split · command 의 tools/list (지원 클라이언트): ui 명령어 도구 · _meta.ui · dispatcher 설명에 화면 전용 없음", async () => {
    for (const [mode, expected] of [
      ["execute", ["execute", "sales.refresh", "sales.report"]],
      ["split", ["query", "mutate", "sales.refresh", "sales.report"]],
      ["command", ["ping", "sales.refresh", "sales.report"]],
    ] as const) {
      await withHttp({ registry: registryOf(), name: "shop", tools: mode }, async (server) => {
        const tools = await list(server.url, { meta: UI_CLIENT })
        assert.deepEqual(names(tools), expected, mode)
        const byName = Object.fromEntries(tools.map((t) => [t.name, t]))
        assert.deepEqual(byName["sales.report"]!._meta!.ui, { resourceUri: "ui://shop/sales.report" }, mode)
        assert.deepEqual(byName["sales.refresh"]!._meta!.ui, { visibility: ["app"] }, mode)
        assert.ok(byName["sales.report"]!._meta!["dev.mext/command"], mode)
        for (const d of tools.filter((t) => ["execute", "query", "mutate"].includes(t.name))) {
          assert.equal(d._meta?.ui, undefined, d.name)
          assert.ok(!d.description.includes("sales.refresh"), d.name)
        }
        if (mode === "execute") assert.match(byName.execute!.description, /- sales\.report: Sales report/)
        if (mode === "command") assert.equal(byName.ping!._meta!.ui, undefined)
        const discover = await result<{ capabilities: { extensions?: Record<string, unknown> } }>(await rpc(server.url, "server/discover", {}, { meta: UI_CLIENT }))
        assert.deepEqual(discover.capabilities.extensions?.["io.modelcontextprotocol/ui"], {}, mode)
      })
    }
  })

  test("미지원 (선언 없음) = _meta.ui · 화면 전용 도구 · 더한 도구 없음, 이름으로 부르면 실행. 판정 불가 (2025 HTTP) = 지원과 같다", async () => {
    await withHttp({ registry: registryOf(), name: "shop", tools: "execute" }, async (server) => {
      assert.deepEqual(names(await list(server.url)), ["execute"])
      ran.length = 0
      const called = await result<{ structuredContent: unknown }>(
        await rpc(server.url, "tools/call", { name: "sales.report", arguments: {} }, { headers: { "Mcp-Name": "sales.report" } }),
      )
      assert.deepEqual([called.structuredContent, ran], [{ total: 3 }, ["report"]])
      const legacy = await readRpc(await legacyRpc(server.url, "tools/list", {}))
      assert.deepEqual(names(legacy.result.tools), ["execute", "sales.refresh", "sales.report"])
      assert.deepEqual(legacy.result.tools.find((t: { name: string }) => t.name === "sales.report")._meta.ui, { resourceUri: "ui://shop/sales.report" })
    })
    await withHttp({ registry: registryOf(), name: "shop", tools: "command" }, async (server) => {
      const tools = await list(server.url)
      assert.deepEqual(names(tools), ["ping", "sales.report"])
      assert.ok(tools.every((t) => t._meta?.ui === undefined && t._meta?.["dev.mext/command"] !== undefined))
    })
  })

  test("2025 stdio = initialize capabilities 로 판정", async () => {
    for (const [capabilities, expected] of [
      [UI_CLIENT[CLIENT_CAPABILITIES_KEY], ["execute", "sales.refresh", "sales.report"]],
      [{}, ["execute"]],
    ] as const) {
      const client = new StdioClient()
      const server = serveMcpStdio({ registry: registryOf(), name: "shop", principal: localPrincipal("tester"), stdin: client.stdin, stdout: client.stdout })
      try {
        const init = await client.legacy("initialize", { protocolVersion: "2025-11-25", capabilities, clientInfo: { name: "host", version: "1" } })
        assert.deepEqual(init.capabilities.extensions?.["io.modelcontextprotocol/ui"], {})
        client.send({ method: "notifications/initialized" })
        assert.deepEqual(names((await client.legacy("tools/list")).tools), expected)
      } finally {
        client.stdin.end()
        await server.closed
      }
    }
  })

  test("화면 전용 명령어: help 목록 · 대상에 없음, dispatcher 호출 = 실행, authorize 거부 = PERMISSION_DENIED", async () => {
    await withHttp({ registry: registryOf(), name: "shop" }, async (server) => {
      const root = await exec(server.url, "help", {}, { meta: UI_CLIENT })
      assert.ok(!JSON.stringify(root.structuredContent).includes("sales.refresh"))
      const sales = await exec(server.url, "help", { target: "sales" }, { meta: UI_CLIENT })
      assert.deepEqual((sales.structuredContent as { commands: { id: string }[] }).commands.map((c) => c.id), ["sales.report"])
      assert.equal(errorOf(await exec(server.url, "help", { target: "sales.refresh" })).code, "UNKNOWN_COMMAND")
      ran.length = 0
      assert.deepEqual((await exec(server.url, "sales.refresh", { ok: true })).structuredContent, { refreshed: true })
      assert.deepEqual(ran, ["refresh"])
      assert.equal(errorOf(await exec(server.url, "sales.refresh", { ok: false })).code, "PERMISSION_DENIED")
      const direct = await result<{ isError?: boolean; structuredContent: { error: { code: string } } }>(
        await rpc(server.url, "tools/call", { name: "sales.refresh", arguments: { ok: false } }, { meta: UI_CLIENT, headers: { "Mcp-Name": "sales.refresh" } }),
      )
      assert.equal(direct.structuredContent.error.code, "PERMISSION_DENIED")
    })
  })

  test("expose 로 ui 명령어가 모두 숨겨진 호출자 = 확장 선언 없음 · 더한 도구 없음", async () => {
    await withHttp({ registry: registryOf({ expose: true }), name: "shop" }, async (server) => {
      const discover = await result<{ capabilities: { extensions?: Record<string, unknown> } }>(await rpc(server.url, "server/discover", {}, { meta: UI_CLIENT }))
      assert.equal(discover.capabilities.extensions?.["io.modelcontextprotocol/ui"], undefined)
      assert.deepEqual(names(await list(server.url, { meta: UI_CLIENT })), ["execute"])
    })
  })
})

describe("entrypoints (§5.1): 도구 _meta[\"openai/ui\"] (draft 키 _meta.ui.entrypoints 없음)", () => {
  const UI_CLIENT = { [CLIENT_CAPABILITIES_KEY]: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } } }
  const registry = (): Registry =>
    withViews(
      createRegistry({
        commands: [
          { id: "todos.list", file: "todos/list.ts", command: cmd({ readOnly: true, ui: "./_v.html", extensions: { "com.openai": { entrypoints: ["global", "thread"] } } }) },
          { id: "todos.old", file: "todos/old.ts", command: cmd({ readOnly: true, ui: { entry: "./_v.html", entrypoints: ["global", "thread"] } }) },
          { id: "todos.add", file: "todos/add.ts", command: cmd({ ui: "./_v.html" }) },
        ],
      }),
      { html: async (id) => `<p>${id}</p>` },
    )
  const toolsOf = async (url: string, options: RpcOptions = {}) =>
    Object.fromEntries((await result<{ tools: { name: string; _meta?: Record<string, any> }[] }>(await rpc(url, "tools/list", {}, options))).tools.map((t) => [t.name, t._meta]))

  test("openai/ui = 선언 순서. _meta.ui 에 entrypoints 없음. ui.entrypoints 별칭 = 같은 출력. 미지원 클라이언트 = 없음. 2025 HTTP (판정 불가) = 있음", async () => {
    const entrypoints = [{ type: "global" }, { type: "thread" }]
    for (const mode of ["execute", "command"] as const) {
      await withHttp({ registry: registry(), name: "todo", tools: mode }, async (server) => {
        const meta = await toolsOf(server.url, { meta: UI_CLIENT })
        for (const id of ["todos.list", "todos.old"]) {
          assert.deepEqual(meta[id]!.ui, { resourceUri: `ui://todo/${id}` }, mode)
          assert.deepEqual(meta[id]!["openai/ui"], { entrypoints }, mode)
        }
        assert.deepEqual(meta["todos.add"]!.ui, { resourceUri: "ui://todo/todos.add" }, mode)
        assert.equal("openai/ui" in meta["todos.add"]!, false, mode)
        if (mode === "command") {
          const plain = await toolsOf(server.url)
          assert.ok(Object.values(plain).every((m) => m!.ui === undefined && m!["openai/ui"] === undefined), mode)
        }
        const legacy = await readRpc(await legacyRpc(server.url, "tools/list", {}))
        assert.deepEqual(legacy.result.tools.find((t: { name: string }) => t.name === "todos.list")._meta["openai/ui"], { entrypoints }, mode)
      })
    }
  })

  test("file entrypoint 출력 = { type: \"file\", extensions } (적은 그대로, 선언 순서). 서버 handler 추가 없음 (host-resource:// read = 자원 없음)", async () => {
    const input = z.object({ file: z.object({ name: z.string(), resourceUri: z.string() }).optional() })
    const reg = withViews(
      createRegistry({
        commands: [
          {
            id: "cad.open",
            file: "cad/open.ts",
            command: defineCommand({ description: "x", input, readOnly: true, execute, ui: "./_v.html", extensions: { "com.openai": { entrypoints: ["global", { type: "file", extensions: [".stl", ".STEP"] }] } } } as never),
          },
        ],
      }),
      { html: async (id) => `<p>${id}</p>` },
    )
    await withHttp({ registry: reg, name: "cad", tools: "command" }, async (server) => {
      const meta = await toolsOf(server.url, { meta: UI_CLIENT })
      assert.deepEqual(meta["cad.open"]!["openai/ui"], { entrypoints: [{ type: "global" }, { type: "file", extensions: [".stl", ".STEP"] }] })
      const read = await rpc(server.url, "resources/read", { uri: "host-resource://hex-bolt" }, { meta: UI_CLIENT, headers: { "Mcp-Name": "host-resource://hex-bolt" } })
      assert.ok((await readRpc(read)).error, "host-resource:// is not served by mext")
    })
  })

  test("UI 자원 _meta.ui 에 entrypoints 없음 (자원 키만)", async () => {
    await withHttp({ registry: registry(), name: "todo", tools: "command" }, async (server) => {
      const { resources } = await result<{ resources: { uri: string; _meta?: Record<string, unknown> }[] }>(await rpc(server.url, "resources/list", {}, { meta: UI_CLIENT }))
      assert.ok(resources.every((r) => r._meta === undefined), JSON.stringify(resources))
    })
  })

  test("manifest commands[].extensions (별칭도 옮겨 싣는다) · mext start (manifest) = 같은 _meta · EXTENSION_ALIAS 경고", async () => {
    const dir = writeProject("entrypoints", {
      "package.json": JSON.stringify({ name: "ep", type: "module", dependencies: { "@obov/mext": "*", zod: "*" } }),
      "commands/todos/list.ts": `import { z } from "zod"\nimport { defineCommand } from "@obov/mext"\nexport default defineCommand({ description: "List", input: z.object({}), readOnly: true, ui: { entry: "./_v.html", entrypoints: ["global"] }, execute: () => [] })\n`,
      "commands/todos/_v.html": "<!doctype html><p>todos</p>\n",
    })
    const built = await buildProject({ cwd: dir })
    assert.deepEqual(built.warnings.filter((w) => w.code === "EXTENSION_ALIAS").map((w) => w.message), ['todos.list: ui.entrypoints is deprecated; use extensions["com.openai"].entrypoints'])
    const manifest = JSON.parse(readFileSync(join(dir, ".mext/manifest.json"), "utf8")) as BuildManifest
    assert.equal("entrypoints" in manifest.commands[0]!.ui!, false)
    assert.deepEqual(manifest.commands[0]!.extensions, { "com.openai": { entrypoints: ["global"] } })
    const { registry: loaded } = await loadBuild(join(dir, ".mext"))
    await withHttp({ registry: loaded, name: "mext", tools: "execute" }, async (server) => {
      const meta = await toolsOf(server.url, { meta: UI_CLIENT })
      assert.deepEqual(meta["todos.list"]!["openai/ui"], { entrypoints: [{ type: "global" }] })
      assert.equal("entrypoints" in meta["todos.list"]!.ui, false)
    })
  })
})
