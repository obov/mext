import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { cp, symlink } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { runCli, type CliIo } from "@obov/mext"
import { DEMO_TOKENS } from "../examples/10-apps/demo-tokens.ts"
import { DEMO_TOKENS as TODO_TOKENS } from "../examples/11-todo-app/demo-tokens.ts"

// MCP Apps (specs/apps.md §10.7) 단계 6: mext inspect app = 화면 명령어 CLI 점검 (브라우저 없음).
// examples/10-apps (mext dev) = 문제 없음 · 화면 전용 목록. 가짜 MCP 서버 (mext 아님) = mimeType · URI · read 실패 (exit 1) ·
// csp origin 형식 · csp 밖 외부 URL (경고, --strict = exit 1) · 클라이언트의 MCP Apps 선언 · resources/read Mcp-Name

const root = join(import.meta.dirname, "..")
const bin = join(root, "packages/mext/src/cli/bin.ts")
const MIME = "text/html;profile=mcp-app"

let cwd: string
before(() => {
  cwd = mkdtempSync(join(tmpdir(), "mext-inspect-app-"))
})
after(() => rmSync(cwd, { recursive: true, force: true }))

interface Run {
  code: number
  stdout: string
  stderr: string
}

async function inspect(argv: string[], env: Record<string, string> = {}): Promise<Run> {
  let stdout = ""
  let stderr = ""
  const io: Partial<CliIo> = {
    cwd,
    isTTY: false,
    env,
    stdin: Readable.from([]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  }
  const code = await runCli(["inspect", "app", ...argv], io)
  return { code, stdout, stderr }
}

/** 프로젝트 폴더의 mext dev --port 0 → { child, url } */
async function startDev(dir: string, env: Record<string, string> = {}): Promise<{ child: ChildProcessWithoutNullStreams; url: string }> {
  const child = spawn(process.execPath, [...process.execArgv.filter((a) => !a.startsWith("--test")), bin, "dev", "--port", "0"], {
    cwd: dir,
    env: { ...process.env, ...env },
  })
  let stderr = ""
  child.stderr.setEncoding("utf8")
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for mext dev\n${stderr}`)), 20_000)
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
      const m = /listening on (\S+)/.exec(stderr)
      if (m) {
        clearTimeout(timer)
        resolve(m[1]!)
      }
    })
  })
  return { child, url }
}

describe("examples/10-apps (mext dev)", () => {
  let child: ChildProcessWithoutNullStreams
  let url: string
  const host = { MEXT_TOKEN: DEMO_TOKENS.host }
  before(async () => {
    ;({ child, url } = await startDev(join(root, "examples/10-apps")))
  })
  after(() => child.kill())

  test("문제 없음 = exit 0: resourceUri · visibility · UI 자원 (mimeType · 크기 · _meta.ui) · 화면 전용 목록", async () => {
    const r = await inspect(["--url", url], host)
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^sales\.report\n {2}resourceUri {2}ui:\/\/shop\/sales\.report\n {2}visibility +model, app \(default\)\n {2}resource +text\/html;profile=mcp-app, \d+ bytes\n/m)
    assert.match(r.stdout, /^refunds\.request\n {2}visibility {2}app\n/m)
    assert.match(r.stdout, /App-only \(hidden from the model\): feedback\.view, refunds\.request/)
    assert.match(r.stdout, /3 view commands: 0 errors, 0 warnings\n$/)

    const json = JSON.parse((await inspect(["--url", url, "--json", "--strict"], host)).stdout)
    assert.equal(json.ok, true)
    assert.deepEqual(json.appOnly, ["feedback.view", "refunds.request"])
    const report = json.views.find((v: { tool: string }) => v.tool === "sales.report")
    assert.equal(report.resource.mimeType, MIME)
    assert.ok(report.resource.size > 1000)
    assert.deepEqual([report.errors, report.warnings], [[], []])
  })

  test("명령어 ID 하나: 화면 명령어 = 0 · 없는 도구 = 1", async () => {
    const one = JSON.parse((await inspect(["--url", url, "--json", "sales.report"], host)).stdout)
    assert.deepEqual(one.views.map((v: { tool: string }) => v.tool), ["sales.report"])
    const missing = await inspect(["--url", url, "sales.nope"], host)
    assert.equal(missing.code, 1)
    assert.match(missing.stdout, /^ {2}error +no tool named sales\.nope in tools\/list \(for this profile\)$/m)
    assert.doesNotMatch(missing.stdout, /visibility/)
  })
})

// examples/11-todo-app (L1): 화면 명령어 3개 (같은 HTML) · 화면 전용 2개 = 문제 없음. viewer (scopes 없음) 도 같은 목록 (UI 자원은 scopes 를 보지 않는다)
describe("examples/11-todo-app (mext dev)", () => {
  let child: ChildProcessWithoutNullStreams
  let url: string
  before(async () => {
    // 임시 복사본: 같은 예제의 mext dev (tests/examples.test.ts) 와 dev 잠금 (.mext/dev/lock) 이 겹치지 않게
    const dir = join(cwd, "11-todo-app")
    await cp(join(root, "examples/11-todo-app"), dir, { recursive: true, filter: (src) => !/[/\\](node_modules|\.mext|logs)$/.test(src) })
    await symlink(join(root, "node_modules"), join(dir, "node_modules"), "dir")
    ;({ child, url } = await startDev(dir, { TODO_LOG_DIR: join(cwd, "todo-logs") }))
  })
  after(() => child.kill())

  test("--strict exit 0: 화면 명령어 4 · App-only toggle · remove, 프로필 (host · viewer) 같은 결과", async () => {
    for (const token of [TODO_TOKENS.host, TODO_TOKENS.viewer]) {
      const r = await inspect(["--url", url, "--strict"], { MEXT_TOKEN: token })
      assert.equal(r.code, 0, r.stdout + r.stderr)
      for (const id of ["todos.add", "todos.clear-done", "todos.import", "todos.list"]) {
        assert.match(r.stdout, new RegExp(`^${id.replace(".", "\\.")}\\n {2}resourceUri +ui://todo/${id.replace(".", "\\.")}\\n {2}visibility +model, app \\(default\\)\\n(?: {2}entrypoints +(?:global, thread|file \\(\\.txt, \\.md\\))\\n)? {2}resource +text/html;profile=mcp-app, \\d+ bytes\\n`, "m"))
      }
      // 표시 방식 = todos.list UI 자원 content item
      assert.match(r.stdout, /^ {2}_meta\["openai\/ui"\] \(resource\) +\{"availableDisplayModes":\["inline","fullscreen"\],"preferredDisplayMode":"inline"\}\n/m)
      assert.match(r.stdout, /App-only \(hidden from the model\): todos\.remove, todos\.toggle/)
      assert.match(r.stdout, /6 view commands: 0 errors, 0 warnings\n$/)
    }
    const json = JSON.parse((await inspect(["--url", url, "--json"], { MEXT_TOKEN: TODO_TOKENS.host })).stdout)
    assert.deepEqual(json.appOnly, ["todos.remove", "todos.toggle"])
    assert.deepEqual(json.views.filter((v: { entrypoints?: string[] }) => v.entrypoints).map((v: { tool: string; entrypoints: string[] }) => [v.tool, v.entrypoints]), [
      ["todos.import", ["file (.txt, .md)"]],
      ["todos.list", ["global", "thread"]],
    ])
    // 네 화면 = 같은 HTML (같은 크기)
    assert.equal(new Set(json.views.filter((v: { resource?: unknown }) => v.resource).map((v: { resource: { size: number } }) => v.resource.size)).size, 1)
  })
})

/* ---------------------------------------------------------------- 가짜 MCP Apps 서버 (mext 아님) */

interface Fake {
  tools: Record<string, unknown>[]
  resources: Record<string, Record<string, unknown>>
}

describe("가짜 서버: 오류 · 경고 · --strict", () => {
  let server: Server
  let url: string
  let fake: Fake = { tools: [], resources: {} }
  const seen: { method: string; params: Record<string, unknown>; mcpName: string | undefined }[] = []
  before(async () => {
    server = createServer((req, res) => {
      let body = ""
      req.setEncoding("utf8")
      req.on("data", (chunk: string) => (body += chunk))
      req.on("end", () => {
        const message = JSON.parse(body) as { id: number; method: string; params: Record<string, unknown> }
        seen.push({ method: message.method, params: message.params, mcpName: req.headers["mcp-name"] as string | undefined })
        let reply: Record<string, unknown>
        if (message.method === "tools/list") reply = { result: { tools: fake.tools } }
        else if (message.method === "resources/read") {
          const content = fake.resources[message.params.uri as string]
          reply = content ? { result: { contents: [content] } } : { error: { code: -32_002, message: "Resource not found" } }
        } else reply = { error: { code: -32_601, message: "Method not found" } }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
  })
  after(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const view = (name: string, ui: Record<string, unknown>): Record<string, unknown> => ({ name, inputSchema: { type: "object" }, _meta: { ui } })

  test("mimeType 불일치 · ui:// 아닌 URI · read 실패 = exit 1. 클라이언트는 MCP Apps 를 선언하고 read 에 Mcp-Name 을 싣는다", async () => {
    fake = {
      tools: [view("plain", { resourceUri: "ui://fake/plain" }), view("web", { resourceUri: "https://fake.example.com/view" }), view("gone", { resourceUri: "ui://fake/gone" }), { name: "other" }],
      resources: { "ui://fake/plain": { uri: "ui://fake/plain", mimeType: "text/html", text: "<p>hi</p>" } },
    }
    seen.length = 0
    const r = await inspect(["--url", url])
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^plain\n[^]*?resource +text\/html, 9 bytes\n[^]*?error +mimeType is "text\/html" \(expected "text\/html;profile=mcp-app"\)/m)
    assert.match(r.stdout, /error +_meta\.ui\.resourceUri must be a ui:\/\/ URI \(got "https:\/\/fake\.example\.com\/view"\)/)
    assert.match(r.stdout, /error +resources\/read ui:\/\/fake\/gone failed \(-32002\): Resource not found/)
    assert.doesNotMatch(r.stdout, /^other$/m)
    assert.match(r.stdout, /3 view commands: 3 errors, 0 warnings\n$/)

    const list = seen.find((s) => s.method === "tools/list")!
    const capabilities = (list.params._meta as Record<string, any>)["io.modelcontextprotocol/clientCapabilities"]
    assert.deepEqual(capabilities.extensions["io.modelcontextprotocol/ui"], { mimeTypes: [MIME] })
    assert.deepEqual(seen.filter((s) => s.method === "resources/read").map((s) => s.mcpName), ["ui://fake/plain", "ui://fake/gone"])
  })

  test("csp origin 형식 · csp 밖 외부 URL (script · @import · img · iframe) = 경고만 exit 0, --strict = exit 1", async () => {
    const html = `<!doctype html><html><head>
<script src="https://cdn.blocked.com/lib.js"></script>
<style>@import url("https://fonts.blocked.com/a.css"); body { background: url(https://img.allowed.com/bg.png) }</style>
</head><body>
<img src="https://img.allowed.com/a.png"><img src="https://cdn.blocked.com/b.png">
<iframe src="https://frame.example.com/embed"></iframe>
<!-- <script src="https://comment.example.com/x.js"></script> -->
<script type="module">const s = '<img src="https://inline.example.com/x.png">'</script>
</body></html>`
    const meta = { csp: { resourceDomains: ["https://img.allowed.com"], connectDomains: ["api.example.com"] } }
    fake = {
      tools: [view("report", { resourceUri: "ui://fake/report", visibility: ["model", "app"] }), view("helper", { visibility: ["app"] })],
      resources: { "ui://fake/report": { uri: "ui://fake/report", mimeType: MIME, text: html, _meta: { ui: meta } } },
    }
    const r = await inspect(["--url", url])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const warnings = [...r.stdout.matchAll(/^ {2}warning +(.*)$/gm)].map((m) => m[1])
    assert.deepEqual(warnings, [
      'ui.csp.connectDomains: "api.example.com" is not an origin (scheme://host[:port])',
      "https://cdn.blocked.com is not in ui.csp.resourceDomains; hosts block https://cdn.blocked.com/lib.js",
      "https://fonts.blocked.com is not in ui.csp.resourceDomains; hosts block https://fonts.blocked.com/a.css",
      "https://frame.example.com is not in ui.csp.frameDomains; hosts block https://frame.example.com/embed",
    ])
    assert.match(r.stdout, /_meta\.ui +\{"csp":\{"resourceDomains":\["https:\/\/img\.allowed\.com"\],"connectDomains":\["api\.example\.com"\]\}\}/)
    assert.match(r.stdout, /App-only \(hidden from the model\): helper/)
    assert.match(r.stdout, /2 view commands: 0 errors, 4 warnings\n$/)

    const strict = await inspect(["--url", url, "--strict"])
    assert.equal(strict.code, 1)
    assert.match(strict.stdout, /0 errors, 4 warnings \(--strict\)\n$/)
    const json = JSON.parse((await inspect(["--url", url, "--strict", "--json"])).stdout)
    assert.deepEqual([json.ok, json.errors, json.warnings], [false, 0, 4])
  })

  test("entrypoints (§5.1): 정상 = 경고 없음 · entrypoints 행. 형식 · 모르는 type · 두 키 불일치 · 필수 입력 · readOnly · visibility · resourceUri 없음 = 경고", async () => {
    const resource = (uri: string) => ({ uri, mimeType: MIME, text: "<!doctype html><p>x</p>" })
    const ep = [{ type: "global" }, { type: "thread" }]
    fake = {
      tools: [
        { name: "good", inputSchema: { type: "object" }, annotations: { readOnlyHint: true }, _meta: { ui: { resourceUri: "ui://fake/good", entrypoints: ep }, "openai/ui": { entrypoints: ep } } },
        {
          name: "bad",
          inputSchema: { type: "object", required: ["text"] },
          _meta: { ui: { resourceUri: "ui://fake/bad", visibility: ["app"], entrypoints: [{ type: "global" }, "thread", { type: "sidebar" }] }, "openai/ui": { entrypoints: [{ type: "thread" }] } },
        },
        { name: "noview", inputSchema: { type: "object" }, annotations: { readOnlyHint: true }, _meta: { ui: { visibility: ["model", "app"] }, "openai/ui": { entrypoints: [{ type: "global" }] } } },
      ],
      resources: { "ui://fake/good": resource("ui://fake/good"), "ui://fake/bad": resource("ui://fake/bad") },
    }
    const r = await inspect(["--url", url])
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^good\n {2}resourceUri +ui:\/\/fake\/good\n {2}visibility +model, app \(default\)\n {2}entrypoints +global, thread\n {2}entrypoints \(draft key\) +global, thread\n/m)
    const json = JSON.parse((await inspect(["--url", url, "--json"])).stdout)
    const byTool = Object.fromEntries(json.views.map((v: { tool: string }) => [v.tool, v]))
    assert.deepEqual([byTool.good.entrypoints, byTool.good.draftEntrypoints, byTool.good.warnings], [["global", "thread"], ["global", "thread"], []])
    assert.deepEqual([byTool.bad.entrypoints, byTool.bad.draftEntrypoints], [["thread"], ["global", "sidebar"]])
    assert.deepEqual(byTool.bad.warnings, [
      '_meta.ui.entrypoints: "thread" is not { type: string } (hosts skip it)',
      '_meta.ui.entrypoints: unknown type "sidebar"',
      '_meta.ui.entrypoints and _meta["openai/ui"].entrypoints differ (global, sidebar vs thread)',
      "entrypoints: hosts call the tool with {}, but inputSchema requires text",
      "entrypoints: opening the view should not change anything (annotations.readOnlyHint is not true)",
      'entrypoints: visibility has no "model"; hosts that open entrypoints through the agent cannot open it',
    ])
    assert.deepEqual(byTool.noview.warnings, ["entrypoints without _meta.ui.resourceUri (there is no view to open)"])
  })

  test("UI 자원 _meta[\"openai/ui\"] (표시 방식) = 행 + 기능 checks 경고 (pip · preferred 밖)", async () => {
    const resource = (uri: string, openai: unknown) => ({ uri, mimeType: MIME, text: "<!doctype html><p>x</p>", _meta: { "openai/ui": openai } })
    fake = {
      tools: [view("modes", { resourceUri: "ui://fake/modes" }), view("bad", { resourceUri: "ui://fake/bad" })],
      resources: {
        "ui://fake/modes": resource("ui://fake/modes", { availableDisplayModes: ["inline", "fullscreen"], preferredDisplayMode: "inline" }),
        "ui://fake/bad": resource("ui://fake/bad", { availableDisplayModes: ["pip"], preferredDisplayMode: "fullscreen" }),
      },
    }
    const r = await inspect(["--url", url])
    assert.match(r.stdout, /^modes\n(?: {2}.+\n)* {2}_meta\["openai\/ui"\] \(resource\) +\{"availableDisplayModes":\["inline","fullscreen"\],"preferredDisplayMode":"inline"\}\n/m)
    const json = JSON.parse((await inspect(["--url", url, "--json"])).stdout)
    const byTool = Object.fromEntries(json.views.map((v: { tool: string }) => [v.tool, v]))
    assert.deepEqual(byTool.modes.warnings, [])
    assert.deepEqual(byTool.bad.warnings, [
      'displayModes: "pip" is not a ChatGPT display mode (inline · fullscreen)',
      'displayModes: preferredDisplayMode "fullscreen" is not in availableDisplayModes',
    ])
  })

  test("file entrypoint: 행 = file (.stl, .step). FileInput 이 아닌 inputSchema · 확장자 형식 · 중복 · file 외 필수 입력 = 경고. {} 필수 입력 경고는 global · thread 만", async () => {
    const resource = (uri: string) => ({ uri, mimeType: MIME, text: "<!doctype html><p>x</p>" })
    const fileSchema = { type: "object", properties: { file: { type: "object", properties: { name: { type: "string" }, resourceUri: { type: "string" } } } }, required: ["file"] }
    const tool = (name: string, inputSchema: Record<string, unknown>, extensions: unknown) => ({
      name,
      inputSchema,
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: `ui://fake/${name}` }, "openai/ui": { entrypoints: [{ type: "file", extensions }] } },
    })
    fake = {
      tools: [tool("viewer", fileSchema, [".stl", ".step"]), tool("broken", { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, ["stl", ".A", ".a"])],
      resources: { "ui://fake/viewer": resource("ui://fake/viewer"), "ui://fake/broken": resource("ui://fake/broken") },
    }
    const r = await inspect(["--url", url])
    assert.match(r.stdout, /^viewer\n {2}resourceUri +ui:\/\/fake\/viewer\n {2}visibility +model, app \(default\)\n {2}entrypoints +file \(\.stl, \.step\)\n/m)
    const json = JSON.parse((await inspect(["--url", url, "--json"])).stdout)
    const byTool = Object.fromEntries(json.views.map((v: { tool: string }) => [v.tool, v]))
    assert.deepEqual(byTool.viewer.warnings, [])
    const at = '_meta["openai/ui"].entrypoints'
    assert.deepEqual(byTool.broken.warnings, [
      `${at}: file extension "stl" must start with "." (e.g. ".stl")`,
      `${at}: file extensions have duplicates (case-insensitive)`,
      `${at}: file entrypoint hosts call the tool with { file: { name, resourceUri } }, but inputSchema has no file.name · file.resourceUri`,
      `${at}: file entrypoint hosts send only { file }, but inputSchema requires path`,
    ])
  })

  test("화면 도구 없음 = exit 0 · 사용법: 다른 하위 명령의 플래그 = exit 2", async () => {
    fake = { tools: [{ name: "plain" }], resources: {} }
    const r = await inspect(["--url", url])
    assert.equal(r.code, 0)
    assert.match(r.stdout, /No view commands \(no tool in tools\/list has _meta\.ui\)\./)
    const usage = await inspect(["--url", url, "--bail"])
    assert.equal(usage.code, 2)
    assert.match(usage.stderr, /--bail is not a flag of "mext inspect app"/)
  })
})
