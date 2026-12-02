// npm 패키지 = dist (컴파일된 JS · .d.ts). 저장소의 나머지 테스트는 src condition 으로 원본 .ts 실행
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)
const root = join(import.meta.dirname, "..")
const pkg = join(root, "packages/mext")
const srcBin = join(pkg, "src/cli/bin.ts")
const distBin = join(pkg, "dist/cli/bin.js")
const example = join(root, "examples/01-minimal")

// NODE_OPTIONS · BUN_OPTIONS=--conditions=src (npm test · npm run test:bun) 를 빼서 레지스트리 설치와 같은 해석 (default = dist)
const { NODE_OPTIONS: _node, BUN_OPTIONS: _bun, ...distEnv } = process.env

const built = exec("npm", ["run", "build", "-w", "@obov/mext"], { cwd: root, env: distEnv })
built.catch(() => {}) // 각 test 의 await 에서 실패 보고

function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
}

test("dist: 소스 1:1 미러 · .ts import 없음 · bin shebang · 실행 권한", async () => {
  await built
  const js = files(join(pkg, "dist")).filter((f) => f.endsWith(".js"))
  // src = .ts (컴파일) + 브라우저 원본 .js (빌드 단계 없이 복사: inspect/apps-panel.js · host-resource.js). .d.ts = 그 .js 의 타입 (출력 없음)
  const ts = files(join(pkg, "src")).filter((f) => (f.endsWith(".ts") && !f.endsWith(".d.ts")) || f.endsWith(".js"))
  assert.deepEqual(
    js.map((f) => f.slice(join(pkg, "dist").length, -".js".length)).sort(),
    ts.map((f) => f.slice(join(pkg, "src").length, -".ts".length)).sort(),
  )
  assert.equal(readFileSync(join(pkg, "dist/inspect/apps-panel.js"), "utf8"), readFileSync(join(pkg, "src/inspect/apps-panel.js"), "utf8"))
  assert.equal(readFileSync(join(pkg, "dist/inspect/host-resource.js"), "utf8"), readFileSync(join(pkg, "src/inspect/host-resource.js"), "utf8"))
  for (const f of js) {
    assert.doesNotMatch(readFileSync(f, "utf8"), /(?:from |import\()\s*["']\.{1,2}\/[^"']*\.ts["']/, f)
  }
  assert.match(readFileSync(distBin, "utf8"), /^#!\/usr\/bin\/env node\n/)
  assert.ok(statSync(distBin).mode & 0o111)
})

test("dist bin: examples/01 mext run --json = src 실행 결과, @obov/mext = dist", async () => {
  await built
  const args = ["run", "greet", "Ada", "--excited", "--json"]
  const src = await exec(process.execPath, ["--conditions=src", srcBin, ...args], { cwd: example })
  const dist = await exec(process.execPath, [distBin, ...args], { cwd: example, env: distEnv })
  assert.deepEqual(JSON.parse(dist.stdout), JSON.parse(src.stdout))
  assert.deepEqual(JSON.parse(dist.stdout), { message: "Hello, Ada!" })

  const resolved = await exec(process.execPath, ["--input-type=module", "-e", "console.log(import.meta.resolve('@obov/mext'))"], {
    cwd: example,
    env: distEnv,
  })
  assert.match(resolved.stdout.trim(), /\/packages\/mext\/dist\/index\.js$/)
})

test("npm pack: .d.ts 외 .ts 없음 · dist · package.json · LICENSE · README.md", async () => {
  await built
  const { stdout } = await exec("npm", ["pack", "--dry-run", "--json", "--ignore-scripts", "-w", "@obov/mext"], {
    cwd: root,
    env: distEnv,
  })
  const [packed] = JSON.parse(stdout) as { files: { path: string }[] }[]
  const paths = packed!.files.map((f) => f.path)
  assert.deepEqual(
    paths.filter((p) => p.endsWith(".ts") && !p.endsWith(".d.ts")),
    [],
  )
  assert.ok(paths.every((p) => ["package.json", "LICENSE", "README.md"].includes(p) || p.startsWith("dist/")), paths.join("\n"))
  for (const p of ["package.json", "LICENSE", "README.md", "dist/index.js", "dist/index.d.ts", "dist/cli/bin.js", "dist/client/index.js", "dist/client/index.d.ts", "dist/action/index.js", "dist/action/index.d.ts", "dist/react/index.js", "dist/react/index.d.ts", "dist/inspect/index.js", "dist/inspect/ui.html", "dist/inspect/apps-panel.js"]) assert.ok(paths.includes(p), p)
})

// Release PR (release-please-config.json) 이 함께 올리는 파일. 하나라도 빠지면 다음 Release PR 병합 후 검증에서 실패
test("버전: package.json = package-lock.json packages/mext = .release-please-manifest.json = VERSION 상수", () => {
  const version = (JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as { version: string }).version
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as { packages: Record<string, { version?: string }> }
  const manifest = JSON.parse(readFileSync(join(root, ".release-please-manifest.json"), "utf8")) as Record<string, string>
  assert.equal(lock.packages["packages/mext"]?.version, version, "package-lock.json")
  assert.equal(manifest["packages/mext"], version, ".release-please-manifest.json")
  assert.match(readFileSync(join(pkg, "src/version-constant.ts"), "utf8"), new RegExp(`VERSION = "${version.replaceAll(".", "\\.")}"`))
})

test("dist: @obov/mext/client = dist/client/index.js (타입 client, specs/client.md §1)", async () => {
  await built
  const script = [
    "const m = await import(\"@obov/mext/client\")",
    "console.log(JSON.stringify({ url: import.meta.resolve(\"@obov/mext/client\"), exports: Object.keys(m).sort() }))",
  ].join("\n")
  const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", script], { cwd: example, env: distEnv })
  const loaded = JSON.parse(stdout) as { url: string; exports: string[] }
  assert.match(loaded.url, /\/packages\/mext\/dist\/client\/index\.js$/)
  assert.deepEqual(loaded.exports, ["APPROVAL_META_KEY", "CallError", "createClient", "isCallError"])
})

test("dist: @obov/mext/action · @obov/mext/react (specs/http.md §12)", async () => {
  await built
  const script = [
    "const out = {}",
    "for (const m of [\"@obov/mext/action\", \"@obov/mext/react\"]) out[m] = { url: import.meta.resolve(m), exports: Object.keys(await import(m)).sort() }",
    "console.log(JSON.stringify(out))",
  ].join("\n")
  const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", script], { cwd: example, env: distEnv })
  const loaded = JSON.parse(stdout) as Record<string, { url: string; exports: string[] }>
  assert.match(loaded["@obov/mext/action"]!.url, /\/packages\/mext\/dist\/action\/index\.js$/)
  assert.deepEqual(loaded["@obov/mext/action"]!.exports, ["createAction"])
  assert.match(loaded["@obov/mext/react"]!.url, /\/packages\/mext\/dist\/react\/index\.js$/)
  assert.deepEqual(loaded["@obov/mext/react"]!.exports, ["useAction"])
})

test("dist: @obov/mext 의 코드로 CLI 조립 export (runLocalCommand · saveContent, specs/mext.md §5)", async () => {
  await built
  const script = "const m = await import('@obov/mext'); console.log(JSON.stringify([typeof m.runLocalCommand, typeof m.saveContent]))"
  const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", script], { cwd: example, env: distEnv })
  assert.deepEqual(JSON.parse(stdout), ["function", "function"])
})

test("dist: @obov/mext/inspect = dist/inspect/index.js. 기본 entry · mext bin 의 정적 import 그래프에 inspector 코드가 없다 (specs/inspector.md §1)", async () => {
  await built
  const script = [
    "const m = await import(\"@obov/mext/inspect\")",
    "console.log(JSON.stringify({ url: import.meta.resolve(\"@obov/mext/inspect\"), exports: Object.keys(m).sort() }))",
  ].join("\n")
  const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", script], { cwd: example, env: distEnv })
  const loaded = JSON.parse(stdout) as { url: string; exports: string[] }
  assert.match(loaded.url, /\/packages\/mext\/dist\/inspect\/index\.js$/)
  for (const name of ["createInspector", "loadProfiles", "runScenario"]) assert.ok(loaded.exports.includes(name), name)

  // 정적 import 만 따라간다 (import("./inspect.js") = 실행할 때만 읽는다)
  const dist = join(root, "packages/mext/dist")
  const reach = (entry: string): string[] => {
    const seen = new Set<string>()
    const walk = (file: string): void => {
      if (seen.has(file)) return
      seen.add(file)
      for (const m of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s[^"']*?["'](\.{1,2}\/[^"']+)["']/gm)) walk(join(file, "..", m[1]!))
    }
    walk(join(dist, entry))
    return [...seen].map((f) => f.slice(dist.length + 1))
  }
  for (const entry of ["index.js", "start.js", "cli/bin.js", "client/main.js", "client/index.js"]) {
    const files = reach(entry)
    assert.ok(files.length > 1, entry)
    assert.deepEqual(
      files.filter((f) => f.startsWith("inspect/") || f === "cli/inspect.js"),
      [],
      `${entry} imports inspector code`,
    )
    // 감사 tap (서버 자식 쪽) = mext dev 가 fork 하는 cli/dev-server.js 만 읽는다 (mext.md §10)
    assert.ok(!files.includes("cli/dev-tap.js") && !files.includes("cli/dev-server.js"), `${entry} imports the dev audit tap`)
  }
  // mext inspect 는 inspector 코드를 읽는다 (같은 방법으로 확인)
  assert.ok(reach("cli/inspect.js").includes("inspect/inspector.js"))
})

test("dist: mext inspect ui 가 페이지 (dist/inspect/ui.html) 를 제공한다 (specs/inspector.md §5)", async () => {
  await built
  // 대상 서버는 닿지 않아도 된다 (페이지 제공만 확인)
  const child = spawn(process.execPath, [distBin, "inspect", "ui", "--port", "0", "--url", "http://127.0.0.1:9/mcp"], { cwd: example, env: distEnv })
  let stderr = ""
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
  const exited = new Promise((resolve) => child.on("exit", resolve))
  try {
    const deadline = Date.now() + 15_000
    let url: string | undefined
    while (!(url = /mext inspect: (http:\/\/127\.0\.0\.1:\d+\/)/.exec(stderr)?.[1])) {
      if (Date.now() > deadline) throw new Error(`mext inspect ui did not start\n${stderr}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const response = await fetch(url)
    const html = await response.text()
    assert.equal(response.status, 200)
    assert.match(response.headers.get("content-type") ?? "", /^text\/html/)
    assert.equal(html, readFileSync(join(pkg, "dist/inspect/ui.html"), "utf8").replaceAll("__MEXT_INSPECT_NONCE__", /nonce-([A-Za-z0-9+/=_-]+)/.exec(response.headers.get("content-security-policy") ?? "")?.[1] ?? "").replaceAll("__MEXT_INSPECT_TOKEN__", /name="mext-inspect-token" content="([^"]+)"/.exec(html)?.[1] ?? ""))
    assert.equal(readFileSync(join(pkg, "dist/inspect/ui.html"), "utf8"), readFileSync(join(pkg, "src/inspect/ui.html"), "utf8"))
  } finally {
    child.kill("SIGINT")
    await exited
  }
})
