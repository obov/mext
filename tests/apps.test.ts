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
import { legacyRpc, readRpc, result, rpc, StdioClient, withHttp, type RpcOptions } from "./support/boundary.ts"

// MCP Apps 화면 (specs/apps.md) 단계 1: defineCommand ui 형식 검사 (INVALID_UI) · 프로젝트 검사 (entry · 예약 접두 · dispatcher 이름) ·
// 승인 빌드 경고 · manifest commands[].ui · build 표 UI 열. 단계 3: UI 자원 (resources/list · read · expose · 캐시 힌트 · capability)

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
          command: cmd({ description: "Sales report", readOnly: true, scopes: ["sales:read"], ui: { entry: "./_report/view.html", csp: { connectDomains: ["https://api.example.com"] }, prefersBorder: true } }),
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
  const REPORT_META = { ui: { csp: { connectDomains: ["https://api.example.com"] }, prefersBorder: true } }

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
