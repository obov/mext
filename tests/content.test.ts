import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { z } from "zod"
import {
  audio,
  createRegistry,
  defineCommand,
  image,
  loadRegistry,
  memoryState,
  resourceLink,
  runCli,
  serveMcpStdio,
  TASKS_EXTENSION,
  withContent,
  type AuditEvent,
  type McpHttpServer,
  type Registry,
} from "@obov/mext"
import { createClient } from "@obov/mext/client"
import { CLIENT_CAPABILITIES_KEY, exec, result, rpc, StdioClient, withHttp } from "./support/boundary.ts"

// 결과 콘텐츠 (spec §4): image · audio · resourceLink · withContent → MCP content 블록 · CLI 파일 저장 · 타입 client onContent

const root = join(import.meta.dirname, "..")
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 250, 251])
const PNG_B64 = Buffer.from(PNG).toString("base64")
const WAV = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 9, 8, 7])

const IMAGE_BLOCK = { type: "image", data: PNG_B64, mimeType: "image/png" }
const LINK_BLOCK = { type: "resource_link", uri: "charts://c1", name: "chart.png", mimeType: "image/png" }

describe("헬퍼", () => {
  test("image · audio = MCP 블록 모양 (Uint8Array · ArrayBuffer · base64). JSON = 블록 그대로", () => {
    assert.deepEqual({ ...image(PNG, "image/png") }, IMAGE_BLOCK)
    assert.deepEqual({ ...image(PNG.buffer.slice(0), "image/png") }, IMAGE_BLOCK)
    assert.deepEqual({ ...image(PNG_B64, "image/png") }, IMAGE_BLOCK)
    assert.deepEqual({ ...image(Buffer.from(PNG), "image/png") }, IMAGE_BLOCK)
    assert.deepEqual(JSON.parse(JSON.stringify(image(PNG, "image/png"))), IMAGE_BLOCK)
    assert.deepEqual({ ...audio(WAV, "audio/wav") }, { type: "audio", data: Buffer.from(WAV).toString("base64"), mimeType: "audio/wav" })
    assert.deepEqual(
      { ...resourceLink({ uri: "charts://c1", name: "chart.png", mimeType: "image/png", size: 14, title: "Chart" }) },
      { type: "resource_link", uri: "charts://c1", name: "chart.png", title: "Chart", mimeType: "image/png", size: 14 },
    )
  })

  test("형식 오류 = TypeError", () => {
    assert.throws(() => image(new Uint8Array(0), "image/png"), /image: data is empty/)
    assert.throws(() => image("not base64!", "image/png"), /image: data string must be base64/)
    assert.throws(() => image("", "image/png"), /base64/)
    assert.throws(() => image(PNG, "audio/wav"), /image: mimeType must be image\/<subtype>/)
    assert.throws(() => audio(WAV, "wav"), /audio: mimeType must be audio\/<subtype>/)
    assert.throws(() => image(42 as never, "image/png"), /Uint8Array, ArrayBuffer or base64/)
    assert.throws(() => resourceLink({ uri: "relative/path", name: "x" }), /absolute URI/)
    assert.throws(() => resourceLink({ uri: "https://x.test/a", name: "" }), /name must be a non-empty string/)
    assert.throws(() => resourceLink({ uri: "https://x.test/a", name: "a", size: -1 }), /size must be a non-negative integer/)
    assert.throws(() => withContent({}, [IMAGE_BLOCK as never]), /content\[0\] is not image\(\)/)
  })
})

/* ---------------------------------------------------------------- 명령어 */

const events: AuditEvent[] = []

function contentRegistry(): Registry {
  const commands = {
    "chart.render": defineCommand({
      description: "Render a chart",
      input: z.object({ id: z.string() }),
      readOnly: true,
      audit: { target: (input, result) => ({ type: "chart", id: input.id, result }) },
      execute: ({ id }) =>
        withContent({ id, width: 2 }, [image(PNG, "image/png"), resourceLink({ uri: `charts://${id}`, name: "chart.png", mimeType: "image/png" })]),
    }),
    "chart.only": defineCommand({ description: "Image only", input: z.object({}), readOnly: true, execute: () => image(PNG, "image/png") }),
    "chart.plain": defineCommand({ description: "No content", input: z.object({}), readOnly: true, execute: () => withContent({ ok: true }, []) }),
    "chart.typed": defineCommand({
      description: "Output schema = value only",
      input: z.object({ id: z.string() }),
      output: z.object({ id: z.string() }),
      readOnly: true,
      execute: ({ id }) => withContent({ id, extra: 1 }, [image(PNG, "image/png")]),
    }),
    "chart.bad": defineCommand({
      description: "Content only with output schema",
      input: z.object({}),
      output: z.object({ id: z.string() }),
      readOnly: true,
      execute: () => image(PNG, "image/png"),
    }),
    "chart.job": defineCommand({
      description: "Task with content",
      input: z.object({ id: z.string() }),
      readOnly: true,
      task: true,
      execute: ({ id }) => withContent({ id }, [audio(WAV, "audio/wav")]),
    }),
  }
  return createRegistry({ commands: Object.entries(commands).map(([id, command]) => ({ id, command })) })
}

const audit = {
  includeReadOnly: true,
  sink: (event: AuditEvent) => void events.push(event),
}

describe("MCP 결과", () => {
  let registry: Registry
  before(() => {
    registry = contentRegistry()
  })

  test("HTTP: content = 값 text + 콘텐츠 블록 (반환 순서), structuredContent = 값. 감사 result = 값", async () => {
    events.length = 0
    await withHttp({ registry, audit }, async (server) => {
      const res = await exec(server.url, "chart.render", { id: "c1" })
      assert.deepEqual(res.structuredContent, { id: "c1", width: 2 })
      assert.deepEqual(res.content, [{ type: "text", text: JSON.stringify({ id: "c1", width: 2 }, null, 2) }, IMAGE_BLOCK, LINK_BLOCK])
      assert.deepEqual(events.map((e) => e.target), [{ type: "chart", id: "c1", result: { id: "c1", width: 2 } }])

      const only = await exec(server.url, "chart.only")
      assert.deepEqual([only.content, only.structuredContent], [[IMAGE_BLOCK], undefined])
      const plain = await exec(server.url, "chart.plain")
      assert.deepEqual([plain.content.length, plain.structuredContent], [1, { ok: true }])
    })
  })

  test("output 스키마 = 값만 검증 (스키마 밖 키 제거). 콘텐츠만 + output = EXECUTION_ERROR", async () => {
    await withHttp({ registry }, async (server) => {
      const typed = await exec(server.url, "chart.typed", { id: "t1" })
      assert.deepEqual(typed.structuredContent, { id: "t1" })
      assert.deepEqual(typed.content.slice(1), [IMAGE_BLOCK])
      const bad = await exec(server.url, "chart.bad")
      assert.equal(bad.isError, true)
      assert.equal((bad.structuredContent as { error: { code: string } }).error.code, "EXECUTION_ERROR")
    })
    // tools: "command" (outputSchema 도구) 도 같다
    await withHttp({ registry, tools: "command" }, async (server) => {
      const typed = await result<{ content: unknown[]; structuredContent: unknown }>(
        await rpc(server.url, "tools/call", { name: "chart.typed", arguments: { id: "t2" } }),
      )
      assert.deepEqual([typed.structuredContent, typed.content.slice(1)], [{ id: "t2" }, [IMAGE_BLOCK]])
    })
  })

  test("stdio = HTTP 와 같은 결과", async () => {
    const client = new StdioClient()
    const server = serveMcpStdio({ registry, stdin: client.stdin, stdout: client.stdout })
    try {
      const res = await client.request("tools/call", { name: "execute", arguments: { command: "chart.render", args: { id: "c1" } } })
      assert.deepEqual(res.structuredContent, { id: "c1", width: 2 })
      assert.deepEqual(res.content.slice(1), [IMAGE_BLOCK, LINK_BLOCK])
    } finally {
      await server.close()
    }
  })

  test("task 완료 결과 (tasks/get) = 동기 결과와 같은 content", async () => {
    await withHttp({ registry, state: memoryState() }, async (server) => {
      const tasks = { meta: { [CLIENT_CAPABILITIES_KEY]: { extensions: { [TASKS_EXTENSION]: {} } } } }
      const created = (await exec(server.url, "chart.job", { id: "j1" }, tasks)) as unknown as { resultType: string; taskId: string }
      assert.equal(created.resultType, "task")
      let done: { status: string; result?: { content: unknown[]; structuredContent: unknown } } | undefined
      for (let i = 0; i < 300 && done?.status !== "completed"; i++) {
        done = await result(await rpc(server.url, "tasks/get", { taskId: created.taskId }, tasks))
        if (done!.status !== "completed") await new Promise((resolve) => setTimeout(resolve, 10))
      }
      const sync = await exec(server.url, "chart.job", { id: "j1" })
      assert.deepEqual(done!.result!.content, sync.content)
      assert.deepEqual(done!.result!.content.at(-1), { type: "audio", data: Buffer.from(WAV).toString("base64"), mimeType: "audio/wav" })
    })
  })
})

/* ---------------------------------------------------------------- CLI · 타입 client */

const COMMANDS = {
  "commands/chart/render.ts": `import { z } from "zod"
import { defineCommand, image, resourceLink, withContent } from "@obov/mext"

export default defineCommand({
  description: "Render a chart",
  input: z.object({ id: z.string() }),
  readOnly: true,
  execute: ({ id }) => withContent({ id, width: 2 }, [
    image(Uint8Array.from(${JSON.stringify([...PNG])}), "image/png"),
    resourceLink({ uri: \`charts://\${id}\`, name: "chart.png", mimeType: "image/png" }),
  ]),
})
`,
  "commands/chart/only.ts": `import { z } from "zod"
import { audio, defineCommand, image } from "@obov/mext"

export default defineCommand({
  description: "Image only",
  input: z.object({}),
  readOnly: true,
  execute: () => image(Uint8Array.from(${JSON.stringify([...PNG])}), "image/png"),
})
`,
}

describe("CLI: 파일 저장 · stderr 줄 (로컬 · 원격 같음)", () => {
  let tmp: string
  let project: string
  let server: McpHttpServer
  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "mext-content-"))
    symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
    project = join(tmp, "project")
    for (const [file, text] of Object.entries(COMMANDS)) {
      mkdirSync(dirname(join(project, file)), { recursive: true })
      writeFileSync(join(project, file), text)
    }
    writeFileSync(join(project, "package.json"), `${JSON.stringify({ name: "content-fixture", private: true, type: "module" })}\n`)
    const { startMcpHttpServer } = await import("@obov/mext")
    server = await startMcpHttpServer({ registry: await loadRegistry(join(project, "commands")), server: { port: 0 } })
  })
  after(async () => {
    await server?.close()
    rmSync(tmp, { recursive: true, force: true })
  })

  async function mext(argv: string[], media: string) {
    let stdout = ""
    let stderr = ""
    const code = await runCli(argv, {
      cwd: project,
      isTTY: false,
      env: { MEXT_MEDIA_DIR: media, MEXT_CACHE_DIR: join(tmp, "cache"), MEXT_NO_KEYRING: "1" },
      stdin: Readable.from([]),
      stdout: { write: (s: string) => (stdout += s) },
      stderr: { write: (s: string) => (stderr += s) },
    })
    return { code, stdout, stderr }
  }

  test("mext run (로컬): stdout = 값, image = <MEXT_MEDIA_DIR>/<id>-1.png, resource_link = stderr 줄", async () => {
    const media = join(tmp, "local")
    const run = await mext(["run", "chart", "render", "--id", "c1", "--json"], media)
    assert.equal(run.code, 0, run.stderr)
    assert.deepEqual(JSON.parse(run.stdout), { id: "c1", width: 2 })
    const file = join(media, "chart.render-1.png")
    assert.deepEqual(new Uint8Array(readFileSync(file)), PNG)
    assert.equal(run.stderr, `saved image/png (14 B) → ${file}\nresource charts://c1 (chart.png)\n`)
  })

  test("mext run --url (원격) = 로컬과 같은 stdout · 파일 · stderr", async () => {
    const local = await mext(["run", "chart", "render", "--id", "c1", "--json"], join(tmp, "a"))
    const remote = await mext(["run", "--url", server.url, "chart", "render", "--id", "c1", "--json"], join(tmp, "b"))
    assert.equal(remote.code, 0, remote.stderr)
    assert.equal(remote.stdout, local.stdout)
    assert.equal(remote.stderr, local.stderr.replaceAll(join(tmp, "a"), join(tmp, "b")))
    assert.deepEqual(new Uint8Array(readFileSync(join(tmp, "b", "chart.render-1.png"))), PNG)
  })

  test("콘텐츠만: --json = null (structuredContent). 폴더 없음 = 임시 폴더", async () => {
    const run = await mext(["run", "chart", "only", "--json"], "")
    assert.equal(run.code, 0, run.stderr)
    assert.equal(run.stdout, "null\n")
    const saved = /→ (\S+)\n$/.exec(run.stderr)?.[1]
    assert.ok(saved, run.stderr)
    assert.match(saved, /mext-media-[^/]+\/chart\.only-1\.png$/)
    assert.deepEqual(new Uint8Array(readFileSync(saved)), PNG)
    rmSync(dirname(saved), { recursive: true, force: true })
    const remote = await mext(["run", "--url", server.url, "chart", "only", "--json"], join(tmp, "c"))
    assert.equal(remote.stdout, "null\n")
    assert.deepEqual(readdirSync(join(tmp, "c")), ["chart.only-1.png"])
  })

  test("타입 client: call 반환 = 값, onContent = 블록 (값 text 제외)", async () => {
    const client = createClient({ url: server.url })
    const blocks: unknown[] = []
    const value = await client.call("chart.render", { id: "c9" }, { onContent: (content) => blocks.push(...content) })
    assert.deepEqual(value, { id: "c9", width: 2 })
    assert.deepEqual(blocks, [IMAGE_BLOCK, { ...LINK_BLOCK, uri: "charts://c9" }])
    let called = false
    assert.equal(await client.call("chart.only", {}, { onContent: () => (called = true) }), null)
    assert.equal(called, true)
  })
})
