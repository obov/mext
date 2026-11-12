import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { z } from "zod"
import { buildProject, defineVersion, loadConfig, loadRegistry, runCli } from "@obov/mext"
import type { VersionTypes } from "@obov/mext/client"
import type { Commands, CommandsByVersion } from "./fixtures/http-types/mext.gen.ts"
import { schemas } from "./fixtures/http-types/mext.schemas.gen.ts"
import { registryManifestHash } from "../packages/mext/src/mcp/server.ts"

// 버전별 타입 · 클라이언트 검사용 스키마 생성 (specs/http.md §10). 타입 단언 = npm run typecheck (실행 시에는 아무 일도 하지 않는다).
// 생성 = fixture 프로젝트 (tests/fixtures/http-types) 의 mext.gen.ts · mext.schemas.gen.ts. 커밋한 파일이 최신인지도 여기서 확인

const root = join(import.meta.dirname, "..")
const FIXTURE = join(import.meta.dirname, "fixtures/http-types")

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
function expectType<_T extends true>(): void {}

// 활성 버전만 (retired v1 없음). 버전마다 그 버전에 있는 명령어 (since · until · http: false)
expectType<Equal<keyof CommandsByVersion, "v2" | "v3">>()
expectType<Equal<keyof Commands, "users.find" | "users.get">>()
expectType<Equal<keyof Commands<"v2">, "legacy.ping" | "users.get">>()
// current = 명령어 타입
expectType<Equal<Commands["users.get"]["input"], { userId: string }>>()
expectType<Equal<Commands["users.get"]["output"], { userId: string; displayName: string; email: string }>>()
expectType<Equal<Commands["users.find"]["input"], { q: string; limit?: number | undefined }>>()
// 이전 버전 = 변환 파일 input · output
expectType<Equal<Commands<"v2">["users.get"]["input"], { id: string }>>()
expectType<Equal<Commands<"v2">["users.get"]["output"], { id: string; name: string; email: string }>>()
// 변환 파일 없음 · 다음 버전에 없음 = 명령어 타입
expectType<Equal<Commands<"v2">["legacy.ping"]["output"], "pong">>()

// VersionTypes: 변환 파일에 없는 쪽 = 다음 버전 타입
const outputOnly = defineVersion({ output: z.object({ a: z.string() }), down: (o: { b: number }) => ({ a: String(o.b) }) })
expectType<Equal<VersionTypes<typeof outputOnly, { input: { x: number }; output: { b: number } }>, { input: { x: number }; output: { a: string } }>>()
const inputOnly = defineVersion({ input: z.object({ y: z.coerce.number() }), up: ({ y }) => ({ x: y }) })
expectType<Equal<VersionTypes<typeof inputOnly, { input: { x: number }; output: { b: number } }>, { input: { y: unknown }; output: { b: number } }>>()
const httpOnly = defineVersion({ http: { path: "/old" } })
expectType<Equal<VersionTypes<typeof httpOnly, { input: { x: number }; output: { b: number } }>, { input: { x: number }; output: { b: number } }>>()

let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-http-types-"))
  symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
})
after(() => rmSync(tmp, { recursive: true, force: true }))

async function mext(argv: string[], cwd: string) {
  let stdout = ""
  let stderr = ""
  const code = await runCli(argv, {
    cwd,
    env: {},
    isTTY: false,
    stdin: Readable.from([]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  })
  return { code, stdout, stderr }
}

describe("mext types (api · schemas)", () => {
  test("커밋한 mext.gen.ts · mext.schemas.gen.ts = 최신 (mext types --check)", async () => {
    const r = await mext(["types", "--check"], FIXTURE)
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, "mext.gen.ts is up to date (3 commands)\nmext.schemas.gen.ts is up to date (4 commands)\n")
  })

  test("스키마 파일: import 없음 · manifestHash = 서버 값 · contract = 버전 문서 · output 없는 명령어 = output 없음", async () => {
    const text = readFileSync(join(FIXTURE, "mext.schemas.gen.ts"), "utf8")
    assert.doesNotMatch(text, /^\s*import\b/m)
    const registry = await loadRegistry(join(FIXTURE, "commands"))
    assert.equal(schemas.manifestHash, registryManifestHash(registry))
    for (const version of ["v2", "v3"] as const) {
      const doc = JSON.parse((await mext(["openapi", "--version", version], FIXTURE)).stdout)
      assert.equal(schemas.versions[version].contract, doc["x-mext"].contract)
    }
    assert.deepEqual(Object.keys(schemas.commands), ["internal", "legacy.ping", "users.find", "users.get"])
    assert.deepEqual(Object.keys(schemas.versions.v2.commands), ["legacy.ping", "users.get"])
    assert.deepEqual(Object.keys(schemas.versions.v3.commands), ["users.find", "users.get"])
    // v2 = 변환 파일 모양, $schema 없음
    assert.deepEqual(schemas.versions.v2.commands["users.get"].input, { type: "object", properties: { id: { type: "string" } }, required: ["id"] })
    assert.equal("output" in schemas.commands["users.find"], false)
    assert.equal("$schema" in schemas.commands["users.get"].input, false)
  })

  test("다르면 --check exit 1 (두 파일 각각), mext build = 같은 내용", async () => {
    const dir = join(tmp, "project")
    cpSync(FIXTURE, dir, { recursive: true })
    writeFileSync(join(dir, "mext.schemas.gen.ts"), "// stale\n")
    const stale = await mext(["types", "--check"], dir)
    assert.equal(stale.code, 1)
    assert.match(stale.stderr, /^error: mext.schemas.gen.ts is out of date/)
    await buildProject({ cwd: dir, outDir: join(dir, ".mext") })
    assert.equal(readFileSync(join(dir, "mext.schemas.gen.ts"), "utf8"), readFileSync(join(FIXTURE, "mext.schemas.gen.ts"), "utf8"))
    assert.equal(readFileSync(join(dir, "mext.gen.ts"), "utf8"), readFileSync(join(FIXTURE, "mext.gen.ts"), "utf8"))
  })

  test("types 설정 형식 검사", async () => {
    for (const [value, message] of [
      [`{ file: "./x.js" }`, /types\.file must be a \.ts file path/],
      [`{ schemas: 1 }`, /types\.schemas must be a \.ts file path/],
      [`{ files: "./x.ts" }`, /types: unknown key: files/],
      [`"x.js"`, /types must be true, a \.ts file path/],
    ] as const) {
      const dir = join(tmp, `bad-${Math.random().toString(36).slice(2)}`)
      cpSync(FIXTURE, dir, { recursive: true })
      writeFileSync(join(dir, "mext.config.ts"), `export default { types: ${value} }\n`)
      await assert.rejects(loadConfig(dir), message)
    }
  })
})
