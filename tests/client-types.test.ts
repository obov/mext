import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { z } from "zod"
import { buildProject, defineCommand, image, loadRegistry, renderTypes, runCli, startMcpHttpServer, withContent, writeTypes, type CliIo } from "@obov/mext"
import { createClient, type CommandTypes, type Jsonify, type MextClient } from "@obov/mext/client"
import type { Commands } from "./fixtures/client/mext.gen.ts"

// 명령어 타입 (specs/client.md §3 · §4): 타입 단언은 npm run typecheck 가 검사한다 (실행 시에는 아무 일도 하지 않는다).
// 생성 = fixture 프로젝트 (tests/fixtures/client) 의 mext.gen.ts. 커밋한 파일이 최신인지도 여기서 확인

const root = join(import.meta.dirname, "..")
const FIXTURE = join(import.meta.dirname, "fixtures/client")
const bin = join(root, "packages/mext/src/cli/bin.ts")

/* ---------------------------------------------------------------- 타입 단언 (컴파일 시) */

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
function expectType<_T extends true>(): void {}

// input = z.input (기본값 필드 = 선택), ID = 파일 경로 (index.ts = 네임스페이스 ID, private 파일 · 별칭 없음)
expectType<Equal<keyof Commands, "reports.build" | "users" | "users.get" | "users.list">>()
expectType<Equal<Commands["users.get"]["input"], { id: string }>>()
expectType<Equal<Commands["users.list"]["input"], { limit?: number | undefined; role?: "admin" | "member" | undefined }>>()
expectType<Equal<Commands["reports.build"]["input"], { month: string; sections: ("sales" | "costs")[] }>>()

// output 스키마가 있으면 z.output (스키마 밖 필드 passwordHash 없음, 기본값 필드 = 필수)
expectType<Equal<Commands["users.get"]["output"], { id: string; name: string; tags: string[] }>>()
// 없으면 execute 반환 타입을 JSON 모양으로: Date → string, undefined 속성 → 선택, 함수 제거, Promise 벗김
expectType<Equal<Commands["users.list"]["output"], { total: number; limit: number; items: { id: string; createdAt: string; nickname?: string }[] }>>()
expectType<Equal<Commands["users"]["output"], number>>()
// 반환 없음 = null
expectType<Equal<Commands["reports.build"]["output"], null>>()

// Jsonify
expectType<Equal<Jsonify<{ a: Date; b?: number; c: undefined; d: () => void; e: [Date, undefined]; [Symbol.iterator]: 1 }>, { a: string; b?: number; e: [string, null] }>>()
expectType<Equal<Jsonify<unknown>, unknown>>()
expectType<Equal<Jsonify<Map<string, number> | null>, Record<string, never> | null>>()
expectType<Equal<Jsonify<readonly string[]>, string[]>>()
expectType<Equal<Jsonify<Record<string, Date>>, { [x: string]: string }>>()

// CommandTypes: defineCommand 결과에서 직접
const inline = defineCommand({
  description: "x",
  input: z.object({ n: z.coerce.number() }),
  output: z.object({ doubled: z.number() }).transform((v) => ({ value: String(v.doubled) })),
  execute: ({ n }) => ({ doubled: n * 2 }),
})
expectType<Equal<CommandTypes<typeof inline>["output"], { value: string }>>()
expectType<Equal<CommandTypes<typeof inline>["input"], { n: unknown }>>()

// 결과 콘텐츠 (mext.md §4): withContent = 값 타입, 콘텐츠만 = null
const withChart = defineCommand({
  description: "x",
  input: z.object({}),
  execute: async () => withContent({ id: "c1", at: new Date() }, [image(new Uint8Array([1]), "image/png")]),
})
expectType<Equal<CommandTypes<typeof withChart>["output"], { id: string; at: string }>>()
const chartOnly = defineCommand({ description: "x", input: z.object({}), execute: () => image(new Uint8Array([1]), "image/png") })
expectType<Equal<CommandTypes<typeof chartOnly>["output"], null>>()

/** createClient<Commands> 의 call 타입. 호출하지 않는다 (타입 검사만) */
export async function typedCalls(client: MextClient<Commands>): Promise<void> {
  const user = await client.call("users.get", { id: "usr_1" })
  expectType<Equal<typeof user, { id: string; name: string; tags: string[] }>>()
  // 입력이 전부 선택 필드 = 입력 생략 가능
  const list = await client.call("users.list")
  expectType<Equal<(typeof list)["items"][number]["createdAt"], string>>()
  await client.call("users.list", { limit: 5 }, { confirmed: true, onProgress: (u) => void u.message })
  await client.call("users")

  // @ts-expect-error 없는 명령어 ID
  await client.call("users.nope", {})
  // @ts-expect-error 필수 입력 생략
  await client.call("users.get")
  // @ts-expect-error 입력 타입 불일치
  await client.call("users.get", { id: 1 })
  // @ts-expect-error 모르는 입력 필드
  await client.call("users.get", { id: "a", extra: true })
  // @ts-expect-error enum 밖의 값
  await client.call("reports.build", { month: "2026-01", sections: ["profit"] })

  const safe = await client.safeCall("users.get", { id: "a" })
  if (safe.ok) expectType<Equal<typeof safe.value, { id: string; name: string; tags: string[] }>>()
  else expectType<Equal<typeof safe.error.code, string>>()

  // 타입 인자 없음 = ID string, 반환 unknown
  const loose = createClient({ url: "http://127.0.0.1:9/mcp" })
  expectType<Equal<Awaited<ReturnType<typeof loose.call>>, unknown>>()
  await loose.call("anything.at-all", { free: "form" })
  await loose.call("anything")
}

/* ---------------------------------------------------------------- 실행 */

let tmp: string

/** fixture 사본 (node_modules 연결). config = mext.config.ts 내용 (없으면 fixture 그대로) */
function project(name: string, config?: string): string {
  const dir = join(tmp, name)
  cpSync(FIXTURE, dir, { recursive: true })
  rmSync(join(dir, "mext.gen.ts"), { force: true })
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir")
  if (config !== undefined) writeFileSync(join(dir, "mext.config.ts"), config)
  return dir
}

const PLAIN_CONFIG = 'import { defineConfig } from "@obov/mext"\nexport default defineConfig({})\n'

async function mext(cwd: string, argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = ""
  let stderr = ""
  const io: Partial<CliIo> = {
    cwd,
    isTTY: false,
    env: {},
    stdin: Readable.from([]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  }
  return { code: await runCli(argv, io), stdout, stderr }
}

before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-client-types-"))
})
after(() => rmSync(tmp, { recursive: true, force: true }))

describe("명령어 타입 생성", () => {
  test("커밋한 fixture 생성 파일이 최신 (renderTypes · --check)", async () => {
    assert.equal(readFileSync(join(FIXTURE, "mext.gen.ts"), "utf8"), renderTypes(join(FIXTURE, "commands"), join(FIXTURE, "mext.gen.ts")))
    assert.equal(writeTypes(join(FIXTURE, "commands"), join(FIXTURE, "mext.gen.ts"), { check: true }).changed, false)
  })

  test("내용: 정식 ID 순 · 상대 .ts 경로 · private 파일 · 별칭 제외 · 모듈 import 없음", () => {
    const text = renderTypes(join(FIXTURE, "commands"), join(FIXTURE, "mext.gen.ts"))
    assert.deepEqual(
      [...text.matchAll(/^ {2}"([^"]+)": CommandTypes<typeof import\("([^"]+)"\)\.default>$/gm)].map((m) => [m[1], m[2]]),
      [
        ["reports.build", "./commands/reports/build.ts"],
        ["users", "./commands/users/index.ts"],
        ["users.get", "./commands/users/get.ts"],
        ["users.list", "./commands/users/list.ts"],
      ],
    )
    assert.match(text, /^import type \{ CommandTypes \} from "@obov\/mext\/client"$/m)
    assert.ok(!text.includes("_shared") && !text.includes("reports.make"))
    // 생성 파일이 다른 폴더면 그 위치 기준 경로
    assert.match(renderTypes(join(FIXTURE, "commands"), join(FIXTURE, "src/gen/commands.ts")), /import\("\.\.\/\.\.\/commands\/users\/get\.ts"\)/)
  })

  test("mext types: 생성 · Unchanged (mtime 유지) · --check · --out · 설정 없이 동작", async () => {
    const dir = project("types-cli", PLAIN_CONFIG)
    const out = join(dir, "mext.gen.ts")
    assert.equal((await mext(dir, ["types", "--check"])).code, 1)
    assert.ok(!existsSync(out), "--check 는 쓰지 않는다")

    const first = await mext(dir, ["types"])
    assert.deepEqual({ code: first.code, stdout: first.stdout }, { code: 0, stdout: "Wrote mext.gen.ts (4 commands)\n" })
    assert.equal(readFileSync(out, "utf8"), readFileSync(join(FIXTURE, "mext.gen.ts"), "utf8"))
    const mtime = statSync(out).mtimeMs
    assert.equal((await mext(dir, ["types"])).stdout, "Unchanged mext.gen.ts (4 commands)\n")
    assert.equal(statSync(out).mtimeMs, mtime)
    assert.equal((await mext(dir, ["types", "--check"])).code, 0)

    // 명령어 파일 추가 = 오래된 생성 파일
    writeFileSync(join(dir, "commands/users/ping.ts"), readFileSync(join(dir, "commands/users/index.ts"), "utf8"))
    const stale = await mext(dir, ["types", "--check"])
    assert.equal(stale.code, 1)
    assert.match(stale.stderr, /mext\.gen\.ts is out of date/)

    const custom = await mext(dir, ["types", "--out", "src/commands.gen.ts"])
    assert.equal(custom.stdout, "Wrote src/commands.gen.ts (5 commands)\n")
    assert.match(readFileSync(join(dir, "src/commands.gen.ts"), "utf8"), /"users\.ping": CommandTypes<typeof import\("\.\.\/commands\/users\/ping\.ts"\)\.default>/)

    assert.equal((await mext(dir, ["types", "--nope"])).code, 2)
    assert.match((await mext(dir, ["types", "--help"])).stdout, /--check/)
  })

  test("mext build: types 설정이 있을 때만 생성 (없으면 새 파일 없음)", async () => {
    const off = project("build-off", PLAIN_CONFIG)
    const offResult = await buildProject({ cwd: off })
    assert.equal(offResult.types, undefined)
    assert.ok(!existsSync(join(off, "mext.gen.ts")))

    const on = project("build-on")
    const onResult = await buildProject({ cwd: on })
    assert.equal(onResult.types, join(on, "mext.gen.ts"))
    assert.equal(readFileSync(join(on, "mext.gen.ts"), "utf8"), readFileSync(join(FIXTURE, "mext.gen.ts"), "utf8"))
    assert.ok(!onResult.files.some((f) => f.includes("gen")), "산출 폴더 (.mext) 에는 쓰지 않는다")

    const custom = project("build-custom", 'import { defineConfig } from "@obov/mext"\nexport default defineConfig({ types: "./types/commands.ts" })\n')
    await buildProject({ cwd: custom })
    assert.match(readFileSync(join(custom, "types/commands.ts"), "utf8"), /import\("\.\.\/commands\/users\/get\.ts"\)/)
  })

  test("mext.config.ts types 형식 오류", async () => {
    const dir = project("bad-config", 'export default { types: "./commands.json" }\n')
    const result = await mext(dir, ["types"])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /types must be true or a \.ts file path/)
  })

  test("mext dev: 시작 · 명령어 파일 추가 시 다시 생성, types 설정 없으면 생성 안 함", async () => {
    const dir = project("dev-on")
    const child = spawn(process.execPath, [...process.execArgv.filter((a) => !a.startsWith("--test")), bin, "dev", "--port", "0"], { cwd: dir })
    let stderr = ""
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c))
    const exited = new Promise((resolve) => child.on("exit", resolve))
    try {
      // 생성 = 자식이 명령어를 읽은 뒤 (listening 출력보다 늦을 수 있다)
      await until(() => stderr.includes("mext dev: wrote mext.gen.ts") && stderr.includes("ready ("), () => stderr)
      assert.equal(readFileSync(join(dir, "mext.gen.ts"), "utf8"), readFileSync(join(FIXTURE, "mext.gen.ts"), "utf8"))
      writeFileSync(join(dir, "commands/users/ping.ts"), readFileSync(join(dir, "commands/users/index.ts"), "utf8"))
      await until(() => readFileSync(join(dir, "mext.gen.ts"), "utf8").includes('"users.ping"'), () => stderr)
    } finally {
      child.kill("SIGINT")
      await exited
    }

    const off = project("dev-off", PLAIN_CONFIG)
    const plain = spawn(process.execPath, [...process.execArgv.filter((a) => !a.startsWith("--test")), bin, "dev", "--port", "0"], { cwd: off })
    let plainErr = ""
    plain.stderr.setEncoding("utf8").on("data", (c: string) => (plainErr += c))
    const plainExited = new Promise((resolve) => plain.on("exit", resolve))
    try {
      await until(() => plainErr.includes("ready ("), () => plainErr)
      assert.ok(!existsSync(join(off, "mext.gen.ts")))
    } finally {
      plain.kill("SIGINT")
      await plainExited
    }
  })
})

describe("생성 타입과 실제 서버 응답", () => {
  test("fixture 서버의 반환값이 생성 타입과 같은 모양 (output 스키마 파싱 · JSON 직렬화)", async () => {
    const server = await startMcpHttpServer({ registry: await loadRegistry(join(FIXTURE, "commands")), server: { port: 0 } })
    try {
      const client = createClient<Commands>({ url: server.url })
      const user = await client.call("users.get", { id: "usr_1" })
      assert.deepEqual(user, { id: "usr_1", name: "Ada", tags: [] })
      const list = await client.call("users.list")
      assert.deepEqual(list, { total: 1, limit: 10, items: [{ id: "usr_1", createdAt: "1970-01-01T00:00:00.000Z" }] })
      assert.equal(await client.call("users"), 3)
    } finally {
      await server.close()
    }
  })
})

async function until(condition: () => boolean, detail: () => string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`condition not met in time\n${detail()}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
