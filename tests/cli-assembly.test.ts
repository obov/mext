import { after, test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { z } from "zod"
import {
  assertCliConvertible,
  createRegistry,
  defineCommand,
  image,
  runLocalCommand,
  saveContent,
  withContent,
  type CliErrorFormatter,
  type CliIo,
  type LocalRunSource,
} from "@obov/mext"

// 코드로 CLI 조립 (spec §5): 도입 프로젝트 bin 이 mext run (로컬) 과 같은 실행 코어를 부른다

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
const tmp = mkdtempSync(join(tmpdir(), "mext-cli-assembly-"))
after(() => rmSync(tmp, { recursive: true, force: true }))

const registry = createRegistry({
  commands: [
    {
      id: "greet",
      command: defineCommand({
        description: "Greet someone",
        input: z.object({ name: z.string() }),
        readOnly: true,
        positional: ["name"],
        execute: ({ name }) => ({ message: `Hello, ${name}!` }),
      }),
    },
    {
      id: "chart.render",
      command: defineCommand({
        description: "Render a chart",
        input: z.object({ id: z.string() }),
        readOnly: true,
        execute: ({ id }) => withContent({ id }, [image(PNG, "image/png")]),
      }),
    },
  ],
})
assertCliConvertible(registry)

function source(extra: Partial<LocalRunSource> = {}): LocalRunSource {
  return { prog: "pipint", load: async () => ({ registry }), ...extra }
}

async function run(argv: string[], src: LocalRunSource = source(), env: Record<string, string> = {}) {
  let stdout = ""
  let stderr = ""
  const io: Partial<CliIo> = {
    stdin: Readable.from([]),
    stdout: { write: (c: string) => (stdout += c) },
    stderr: { write: (c: string) => (stderr += c) },
    isTTY: false,
    env,
    cwd: tmp,
  }
  const code = await runLocalCommand(argv, io, src)
  return { code, stdout, stderr }
}

test("runLocalCommand: 실행 · --json · positional · help 의 prog 이름 (config · instrumentation 없이)", async () => {
  const text = await run(["greet", "Ada"])
  assert.equal(text.code, 0)
  assert.match(text.stdout, /Hello, Ada!/)
  const json = await run(["greet", "Ada", "--json"])
  assert.deepEqual(JSON.parse(json.stdout), { message: "Hello, Ada!" })
  const help = await run(["help"])
  assert.equal(help.code, 0)
  assert.match(help.stdout, /pipint/)
  assert.match(help.stdout, /greet/)
})

test("runLocalCommand: 없는 명령어 = exit 2 + UNKNOWN_COMMAND, 입력 오류 = exit 2", async () => {
  const unknown = await run(["nope", "--json"])
  assert.equal(unknown.code, 2)
  assert.equal(JSON.parse(unknown.stderr).code, "UNKNOWN_COMMAND")
  const missing = await run(["greet", "--json"])
  assert.equal(missing.code, 2)
  assert.equal(JSON.parse(missing.stderr).code, "INVALID_ARGUMENT")
})

test("runLocalCommand: 결과 콘텐츠 = <PROG>_MEDIA_DIR 에 저장 + stderr saved 줄", async () => {
  const dir = join(tmp, "media")
  const r = await run(["chart", "render", "--id", "q3", "--json"], source(), { PIPINT_MEDIA_DIR: "media" })
  assert.equal(r.code, 0)
  assert.deepEqual(JSON.parse(r.stdout), { id: "q3" })
  const file = join(dir, "chart.render-1.png")
  assert.ok(existsSync(file))
  assert.deepEqual(new Uint8Array(readFileSync(file)), PNG)
  assert.match(r.stderr, /saved image\/png \(7 B\) → .*chart\.render-1\.png/)
})

test("runLocalCommand: setFormatter 의 formatter 가 오류 출력 · exit code 를 바꾼다, load 예외 = exit 1", async () => {
  const formatter: CliErrorFormatter = (e) => ({ exitCode: 9, stderr: `custom ${e.code}\n` })
  const custom = await run(
    ["nope"],
    source({
      load: async (setFormatter) => {
        setFormatter(formatter)
        return { registry }
      },
    }),
  )
  assert.deepEqual([custom.code, custom.stderr], [9, "custom UNKNOWN_COMMAND\n"])
  const failed = await run(["greet", "Ada"], source({ load: () => Promise.reject(new Error("db down")) }))
  assert.equal(failed.code, 1)
  assert.match(failed.stderr, /db down/)
})

test("saveContent: 직접 호출 = 저장 경로 (블록 순서) · resource_link 줄", () => {
  let stderr = ""
  const blocks = [
    { type: "text", text: "ignored" },
    { type: "image", data: Buffer.from(PNG).toString("base64"), mimeType: "image/png" },
    { type: "resource_link", uri: "charts://q3", name: "q3" },
  ]
  const saved = saveContent(blocks, { command: "chart.render", bin: "pipint", env: { PIPINT_MEDIA_DIR: "direct" }, cwd: tmp, stderr: { write: (c: string) => (stderr += c) } })
  assert.deepEqual(saved, [join(tmp, "direct", "chart.render-1.png")])
  assert.match(stderr, /resource charts:\/\/q3 \(q3\)/)
})
