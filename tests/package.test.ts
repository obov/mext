// npm 패키지 = dist (컴파일된 JS · .d.ts). 저장소의 나머지 테스트는 src condition 으로 원본 .ts 실행
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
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
  const ts = files(join(pkg, "src")).filter((f) => f.endsWith(".ts"))
  assert.deepEqual(
    js.map((f) => f.slice(join(pkg, "dist").length, -".js".length)).sort(),
    ts.map((f) => f.slice(join(pkg, "src").length, -".ts".length)).sort(),
  )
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

test("npm pack: .d.ts 외 .ts 없음 · dist · package.json", async () => {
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
  assert.ok(paths.every((p) => p === "package.json" || p.startsWith("dist/")), paths.join("\n"))
  for (const p of ["package.json", "dist/index.js", "dist/index.d.ts", "dist/cli/bin.js", "dist/client/index.js", "dist/client/index.d.ts"]) assert.ok(paths.includes(p), p)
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
