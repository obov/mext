import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  buildProject,
  loadRegistry,
  MextBuildError,
  requireRolldown,
  RolldownUnavailableError,
  sourceUiViews,
  type RolldownModule,
} from "@obov/mext"
import { loadBuild } from "@obov/mext/start"

// MCP Apps 화면 (specs/apps.md §9) 단계 2: 화면 번들 (단일 HTML · 결정적) · .mext/ui/ · manifest ui.file · csp 경고 ·
// mext serve (시작 시 번들) · mext dev (첫 요청 번들 · commands/ 밖 입력 파일 감시) · mext start (.mext/ui/ 읽기) · rolldown 없음 안내

const root = join(import.meta.dirname, "..")
let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-apps-build-"))
})
after(() => rmSync(tmp, { recursive: true, force: true }))

/** 프로젝트 node_modules = 실제 폴더 (화면용 패키지 view-lib) + 저장소 패키지 symlink (@obov · zod) */
function writeProject(name: string, files: Record<string, string | Buffer>): string {
  const dir = join(tmp, name)
  const all: Record<string, string | Buffer> = {
    "node_modules/view-lib/package.json": JSON.stringify({ name: "view-lib", type: "module", exports: { ".": "./index.js", "./theme.css": "./theme.css" } }),
    "node_modules/view-lib/index.js": "/** greeting */\nexport function greet(name) {\n  return `hello ${name}`\n}\n",
    "node_modules/view-lib/theme.css": ".lib { color: teal }\n",
    ...files,
  }
  for (const [file, content] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  for (const pkg of ["@obov", "zod"]) symlinkSync(join(root, "node_modules", pkg), join(dir, "node_modules", pkg), "dir")
  return dir
}

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")

const command = (ui: string): string => `import { defineCommand } from "@obov/mext"
import { z } from "zod"
export default defineCommand({ description: "Sales report", readOnly: true, input: z.object({}), ui: ${ui}, execute: () => ({ ok: true }) })
`

/** fixture: ts · css (link · JS import · node_modules · @import) · 이미지 · 외부 URL (허용 1 · 밖 2, 같은 origin) */
const APP: Record<string, string | Buffer> = {
  "mext.config.ts": `import { defineConfig } from "@obov/mext"\nexport default defineConfig({ mcp: { name: "shop" } })\n`,
  "commands/sales/report.ts": command(`{ entry: "./_report/index.html", csp: { resourceDomains: ["https://cdn.allowed.com"] } }`),
  "commands/sales/summary.ts": command(`"./_report/index.html"`),
  "commands/sales/_report/index.html": `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <link rel="stylesheet" href="./style.css">
  <!-- <script type="module" src="./missing.ts"></script> -->
  <script src="https://cdn.allowed.com/lib.js"></script>
</head>
<body>
  <img src="./logo.png" alt="logo">
  <img src="https://images.blocked.com/a.png">
  <img src='https://images.blocked.com/b.png'/>
  <script type="module" src="./main.ts"></script>
</body>
</html>
`,
  "commands/sales/_report/style.css": `@import "./base.css";\nbody { background: url(./logo.png) }\n`,
  "commands/sales/_report/base.css": `.base { margin: 0 }\n`,
  "commands/sales/_report/widget.css": `.widget { padding: 1px }\n`,
  "commands/sales/_report/logo.png": PNG,
  "commands/sales/_report/main.ts": `import "view-lib/theme.css"
import "./widget.css"
import { greet } from "view-lib"
import { label } from "./label.ts"
const text: string = greet(label)
document.body.append(text, "</script>")
`,
  "commands/sales/_report/label.ts": `export const label: string = "sales"\n`,
}

/** rolldown 호출 수 (화면 번들 = input.view) */
function countingRolldown(): { importRolldown: () => Promise<RolldownModule>; views: () => number } {
  let views = 0
  return {
    importRolldown: async () => {
      const real = await requireRolldown(root)
      return {
        build(options) {
          if ((options.input as Record<string, string>).view !== undefined) views++
          return real.build(options)
        },
      }
    },
    views: () => views,
  }
}

describe("mext build 화면 번들", () => {
  test("단일 HTML: 로컬 script src · link href 없음, CSS · 이미지 인라인, manifest ui.file, csp 경고 1줄", async () => {
    const dir = writeProject("app", APP)
    const counting = countingRolldown()
    const result = await buildProject({ cwd: dir, outDir: join(dir, ".mext"), importRolldown: counting.importRolldown })
    assert.ok(result.files.includes("ui/sales/report.html"))
    assert.ok(result.files.includes("ui/sales/summary.html"))
    const report = result.manifest.commands.find((c) => c.id === "sales.report")!
    assert.deepEqual(report.ui, {
      uri: "ui://shop/sales.report",
      entry: "./_report/index.html",
      file: "ui/sales/report.html",
      csp: { resourceDomains: ["https://cdn.allowed.com"] },
    })
    const html = readFileSync(join(dir, ".mext/ui/sales/report.html"), "utf8")
    const code = html.replace(/<!--[\s\S]*?-->/g, "")
    assert.doesNotMatch(code, /src="\.\//)
    assert.doesNotMatch(code, /href="\.\//)
    assert.match(html, /<script type="module">/)
    for (const css of [".base { margin: 0 }", ".lib { color: teal }", ".widget { padding: 1px }"]) assert.ok(html.includes(css), css)
    assert.match(html, /background: url\("data:image\/png;base64,/)
    assert.match(html, /<img src="data:image\/png;base64,[^"]+" alt="logo">/)
    assert.match(html, /hello \$\{name\}/)
    assert.ok(html.includes("<\\/script>"), "인라인 스크립트의 </script 이스케이프")
    assert.ok(html.includes(`<script src="https://cdn.allowed.com/lib.js"></script>`), "외부 URL 은 그대로")
    assert.ok(html.includes(`<!-- <script type="module" src="./missing.ts"></script> -->`), "주석 안은 건드리지 않는다")
    // CSS 순서 = 모듈 실행 순서 (node_modules → widget)
    assert.ok(html.indexOf(".lib {") < html.indexOf(".widget {"))
    // 경로 주석 · 절대 경로 없음
    assert.ok(!html.includes(dir), "절대 경로 없음")
    assert.doesNotMatch(html, /\/\/ (?:node_modules|commands)\//)
    // 같은 entry 의 두 명령어 = 번들 1번 (D3), 같은 HTML
    assert.equal(counting.views(), 1)
    assert.equal(readFileSync(join(dir, ".mext/ui/sales/summary.html"), "utf8"), html)

    const external = result.warnings.filter((w) => w.code === "UI_EXTERNAL_URL")
    assert.deepEqual(
      external.map((w) => w.message),
      [
        "sales.report: https://images.blocked.com is not in ui.csp.resourceDomains; hosts block https://images.blocked.com/a.png",
        "sales.summary: https://cdn.allowed.com is not in ui.csp.resourceDomains; hosts block https://cdn.allowed.com/lib.js",
        "sales.summary: https://images.blocked.com is not in ui.csp.resourceDomains; hosts block https://images.blocked.com/a.png",
      ],
    )
  })

  test("결정적: 두 번 빌드 · 다른 폴더로 복사한 프로젝트 = 바이트 동일", async () => {
    const dir = writeProject("det", APP)
    await buildProject({ cwd: dir, outDir: join(dir, ".mext") })
    const first = readFileSync(join(dir, ".mext/ui/sales/report.html"))
    await buildProject({ cwd: dir, outDir: join(dir, ".mext") })
    assert.ok(readFileSync(join(dir, ".mext/ui/sales/report.html")).equals(first))
    const copy = join(tmp, "elsewhere", "deeper", "det-copy")
    cpSync(dir, copy, { recursive: true, verbatimSymlinks: true, filter: (src) => !src.includes(".mext") })
    await buildProject({ cwd: copy, outDir: join(copy, ".mext") })
    assert.ok(readFileSync(join(copy, ".mext/ui/sales/report.html")).equals(first))
  })

  test("mext serve (시작 시 번들) · mext dev (첫 요청 번들) · mext start (.mext/ui/) = 같은 HTML", async () => {
    const dir = writeProject("modes", APP)
    await buildProject({ cwd: dir, outDir: join(dir, ".mext") })
    const built = readFileSync(join(dir, ".mext/ui/sales/report.html"), "utf8")
    const registry = await loadRegistry(join(dir, "commands"))
    const options = { commandsDir: join(dir, "commands"), cwd: dir, importRolldown: () => requireRolldown(dir, "mext serve") }
    const warned: string[] = []
    const serve = await sourceUiViews(registry, { ...options, mode: "eager", warn: (line) => warned.push(line) })
    assert.equal(await serve!.html("sales.report"), built)
    assert.equal(warned.length, 3)
    const inputs: string[][] = []
    const dev = await sourceUiViews(registry, { ...options, mode: "lazy", warn: () => {}, onInputs: (files) => inputs.push([...files]) })
    assert.equal(inputs.length, 0, "dev = 요청 전 번들 없음")
    assert.equal(await dev!.html("sales.report"), built)
    assert.equal(await dev!.html("sales.summary"), built)
    assert.equal(inputs.length, 1, "같은 entry = 번들 1번")
    const real = realpathSync(dir)
    const rel = inputs[0]!.map((f) => f.slice(real.length + 1).split("\\").join("/"))
    for (const f of ["commands/sales/_report/index.html", "commands/sales/_report/main.ts", "commands/sales/_report/base.css", "commands/sales/_report/logo.png", "node_modules/view-lib/theme.css"]) {
      assert.ok(rel.includes(f), f)
    }
    assert.equal(await dev!.html("missing"), undefined)
    const start = await loadBuild(join(dir, ".mext"))
    assert.equal(await start.registry.views!.html("sales.report"), built)
  })

  test("mext dev 번들 오류 = 그 요청만 실패 · 고친 뒤 다시 번들", async () => {
    const dir = writeProject("dev-error", APP)
    const registry = await loadRegistry(join(dir, "commands"))
    const warned: string[] = []
    const dev = await sourceUiViews(registry, {
      commandsDir: join(dir, "commands"),
      cwd: dir,
      mode: "lazy",
      importRolldown: () => requireRolldown(dir, "mext dev"),
      warn: (line) => warned.push(line),
    })
    writeFileSync(join(dir, "commands/sales/_report/label.ts"), "export const label: string = (\n")
    await assert.rejects(dev!.html("sales.report"), /sales\.report: ui\.entry \.\/_report\/index\.html: cannot bundle commands\/sales\/_report\/main\.ts: Build failed/)
    assert.equal(warned.length, 1)
    writeFileSync(join(dir, "commands/sales/_report/label.ts"), `export const label: string = "fixed"\n`)
    assert.match((await dev!.html("sales.report"))!, /"fixed"/)
  })

  test("번들 실패 = INVALID_UI (다른 issue 와 함께 한 번에)", async () => {
    const dir = writeProject("bad", {
      "commands/a.ts": command(`"./a.html"`),
      "commands/a.html": `<script type="module" src="./nope.ts"></script>`,
      "commands/b.ts": command(`"./b.html"`),
      "commands/b.html": `<script src="./classic.js"></script>`,
      "commands/classic.js": "",
      "commands/c.ts": command(`"./c.html"`),
      "commands/c.html": `<img src="./data.bin">`,
      "commands/data.bin": "x",
      "commands/d.ts": command(`"./d.html"`),
      "commands/d.html": `<div class="x`,
      "commands/e.ts": command(`"./missing.html"`),
      "commands/f.ts": command(`"./f.html"`),
      "commands/f.html": `<script type="module" src="./_f/view.ts"></script>`,
      "commands/_f/view.ts": `import { x } from "not-installed-pkg"\nconsole.log(x)\n`,
    })
    const error = await buildProject({ cwd: dir, outDir: join(dir, ".mext") }).then(
      () => assert.fail("build should fail"),
      (e: unknown) => e,
    )
    assert.ok(error instanceof MextBuildError)
    assert.deepEqual(
      error.issues.map((i) => [i.code, i.id, i.message]),
      [
        ["INVALID_UI", "e", "ui.entry ./missing.html not found (commands/missing.html)"],
        ["INVALID_UI", "a", "ui.entry ./a.html: ./nope.ts not found (referenced by commands/a.html)"],
        ["INVALID_UI", "b", `ui.entry ./b.html: <script src="./classic.js"> must be type="module" (local scripts are bundled as ES modules)`],
        ["INVALID_UI", "c", `ui.entry ./c.html: cannot inline ./data.bin (referenced by commands/c.html): supported files are ${[".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".svg", ".ico", ".bmp", ".woff", ".woff2", ".ttf", ".otf", ".mp3", ".wav", ".mp4", ".webm"].join(" ")}`],
        ["INVALID_UI", "d", "ui.entry ./d.html: commands/d.html:1: cannot parse <div> attributes"],
        ["INVALID_UI", "f", "ui.entry ./f.html: cannot bundle commands/_f/view.ts: [UNRESOLVED_IMPORT] Could not resolve 'not-installed-pkg' in commands/_f/view.ts (install the package in the project)"],
      ],
    )
  })

  test("rolldown 없음 = ui entry 프로젝트만 설치 안내 (mext serve · mext dev)", async () => {
    const notFound = (): Promise<RolldownModule> =>
      Promise.reject(Object.assign(new Error("Cannot find package 'rolldown' imported from x"), { code: "ERR_MODULE_NOT_FOUND" }))
    const dir = writeProject("no-rolldown", APP)
    const registry = await loadRegistry(join(dir, "commands"))
    const options = { commandsDir: join(dir, "commands"), cwd: dir, mode: "eager" as const, warn: () => {} }
    await assert.rejects(
      sourceUiViews(registry, { ...options, importRolldown: () => requireRolldown(dir, "mext serve", notFound) }),
      (e: unknown) => e instanceof RolldownUnavailableError && /^mext serve requires rolldown .* Install it: /.test(e.message),
    )
    // entry 없는 ui (visibility 만) · ui 없는 프로젝트 = rolldown 을 찾지 않는다
    const plain = writeProject("no-views", {
      "commands/a.ts": command(`{ visibility: ["app"] }`),
      "commands/b.ts": `import { defineCommand } from "@obov/mext"\nimport { z } from "zod"\nexport default defineCommand({ description: "b", input: z.object({}), execute: () => 1 })\n`,
    })
    const views = await sourceUiViews(await loadRegistry(join(plain, "commands")), {
      ...options,
      commandsDir: join(plain, "commands"),
      cwd: plain,
      importRolldown: () => requireRolldown(plain, "mext serve", notFound),
    })
    assert.equal(views, undefined)
  })
})

/* ---------------------------------------------------------------- mext dev (프로세스) */

describe("mext dev 화면 (UI 자원 read)", () => {
  const bin = join(root, "packages/mext/src/cli/bin.ts")

  test("첫 read 에서 번들 · commands/ 밖 entry 입력 파일 변경 = 재시작 후 read 가 새 내용 · ttlMs 0", async () => {
    const dir = writeProject("dev-views", {
      "mext.config.ts": `import { defineConfig } from "@obov/mext"\nexport default defineConfig({ mcp: { name: "shop" } })\n`,
      "commands/report.ts": command(`"../views/report.html"`),
      "views/report.html": `<!doctype html><script type="module" src="./main.ts"></script>`,
      "views/main.ts": `import { label } from "./label.ts"\ndocument.title = label\n`,
      "views/label.ts": `export const label: string = "v1"\n`,
    })
    const proc = spawn(process.execPath, [...process.execArgv.filter((a) => !a.startsWith("--test")), bin, "dev", "--port", "0"], { cwd: dir })
    let stderr = ""
    proc.stderr.setEncoding("utf8")
    proc.stderr.on("data", (chunk: string) => (stderr += chunk))
    const until = async <T>(check: () => T | undefined, what: string): Promise<T> => {
      const deadline = Date.now() + 20_000
      for (;;) {
        const value = check()
        if (value !== undefined) return value
        if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}\n${stderr}`)
        await new Promise((r) => setTimeout(r, 25))
      }
    }
    const count = (text: string): number => stderr.split(text).length - 1
    try {
      const url = await until(() => /listening on (\S+)/.exec(stderr)?.[1], "url")
      await until(() => (count("mext dev: ready") > 0 ? true : undefined), "ready")
      const read = async (): Promise<{ text: string; ttlMs: number }> => {
        const uri = "ui://shop/report"
        const response = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": "2026-07-28",
            "Mcp-Method": "resources/read",
            "Mcp-Name": uri,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "resources/read",
            params: { uri, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
          }),
        })
        const body = (await response.json()) as { result?: { contents: { text: string }[]; ttlMs: number }; error?: unknown }
        assert.equal(body.error, undefined, JSON.stringify(body))
        return { text: body.result!.contents[0]!.text, ttlMs: body.result!.ttlMs }
      }
      const first = await read()
      assert.match(first.text, /"v1"/)
      assert.equal(first.ttlMs, 0)
      // 입력 파일 보고 (번들 후) → 감독 프로세스 감시 추가. 보고가 닿을 시간
      await new Promise((r) => setTimeout(r, 300))
      const reloads = count("mext dev: reloaded")
      writeFileSync(join(dir, "views/label.ts"), `export const label: string = "v2"\n`)
      await until(() => (count("mext dev: reloaded") > reloads ? true : undefined), "reload after views/label.ts change")
      assert.match((await read()).text, /"v2"/)
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL")
      await new Promise((r) => (proc.exitCode !== null || proc.signalCode !== null ? r(undefined) : proc.once("exit", r)))
    }
  })
})
