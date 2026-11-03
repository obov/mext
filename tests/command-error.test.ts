import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { Readable } from "node:stream"
import {
  ANONYMOUS,
  callDispatcher,
  CommandError,
  dispatcherTools,
  loadInstrumentation,
  loadRegistry,
  runCli,
  startMcpHttpServer,
  type McpHttpServer,
  type Registry,
} from "@obov/mext"

// 핸들러 정의 오류 CommandError (§4): code · details 가 MCP · CLI (로컬 · 원격) 까지 그대로

const FIXTURE = join(import.meta.dirname, "fixtures/command-error")
const REASONS = [
  { task: "a", file: "a.json", path: "file", code: "missing", reason: "file is required" },
  { task: "b", file: "b.json", path: "file", code: "missing", reason: "file is required" },
]
const BODY = { code: "SUBMIT_REJECTED", message: "2 task(s) failed validation", reasons: REASONS }

async function mext(argv: string[], cwd: string, env: Record<string, string> = {}) {
  let stdout = ""
  let stderr = ""
  const code = await runCli(argv, {
    cwd,
    isTTY: false,
    env,
    stdin: Readable.from([]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  })
  return { code, stdout, stderr }
}

describe("CommandError", () => {
  let registry: Registry
  let server: McpHttpServer
  before(async () => {
    registry = await loadRegistry(join(FIXTURE, "commands"))
    server = await startMcpHttpServer({ registry, server: { port: 0 } })
  })
  after(() => server.close())

  test("code 형식 · 예약 code · details 형식 = TypeError", () => {
    assert.throws(() => new CommandError("bad-code", "x"), TypeError)
    assert.throws(() => new CommandError("INVALID_ARGUMENT", "x"), /reserved/)
    assert.throws(() => new CommandError("EXECUTION_ERROR", "x"), /reserved/)
    assert.throws(() => new CommandError("OK", "x", [] as never), TypeError)
    assert.deepEqual(new CommandError("OK", "m", { code: "X", message: "Y", n: 1 }).toJSON(), { code: "OK", message: "m", n: 1 })
  })

  test("MCP: isError + structuredContent.error = { code, message, ...details }", async () => {
    const tool = dispatcherTools(registry)[0]!
    const result = await callDispatcher(registry, tool, { command: "submit", args: { tasks: ["a", "b", "c:1"] } }, { principal: ANONYMOUS })
    const r = result as { isError?: boolean; structuredContent?: { error: unknown } }
    assert.equal(r.isError, true)
    assert.deepEqual(r.structuredContent?.error, BODY)
  })

  test("mext run (로컬) + cli.errors: code · message · details 전달", async () => {
    const r = await mext(["run", "submit", "--tasks", "a", "--tasks", "b", "--json"], FIXTURE)
    assert.equal(r.code, 3, r.stderr)
    const out = JSON.parse(r.stderr)
    assert.equal(out.code, "SUBMIT_REJECTED")
    assert.equal(out.error, BODY.message)
    assert.deepEqual(out.details, { reasons: REASONS })
  })

  test("mext run --url (cli.errors 미적용): 사람용 error: <message> · exit 1 · --json = 서버 본문 그대로", async () => {
    const cwd = FIXTURE
    const plain = await mext(["run", "--url", server.url, "submit", "--tasks", "a", "--tasks", "b"], cwd)
    assert.equal(plain.code, 1, plain.stderr)
    assert.match(plain.stderr, /^error: 2 task\(s\) failed validation/)
    const json = await mext(["run", "--url", server.url, "submit", "--tasks", "a", "--tasks", "b", "--json"], cwd)
    assert.equal(json.code, 1)
    assert.deepEqual(JSON.parse(json.stderr), BODY)
  })

  test("성공 경로 영향 없음", async () => {
    const r = await mext(["run", "submit", "--tasks", "a:1", "--json"], FIXTURE)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout), { submitted: 1 })
  })

  test("onCommandError 미보고 · span = ERROR + code", async () => {
    const reported: unknown[] = []
    const ended: { status: unknown; attrs: Record<string, unknown> }[] = []
    const otel = fakeOtel(ended)
    const instrumentation = await loadInstrumentation({ onCommandError: (e: unknown) => void reported.push(e) }, { importOtel: async () => otel })
    const tool = dispatcherTools(registry)[0]!
    await callDispatcher(registry, tool, { command: "submit", args: { tasks: ["a"] } }, { principal: ANONYMOUS, instrumentation })
    assert.deepEqual(reported, [])
    assert.equal(ended.length, 1)
    assert.equal(ended[0]!.attrs["mext.error.code"], "SUBMIT_REJECTED")
    assert.deepEqual(ended[0]!.status, { code: 2, message: "SUBMIT_REJECTED" })
  })
})

/** observeCommand 가 쓰는 OtelApi 최소 구현 */
function fakeOtel(ended: { status: unknown; attrs: Record<string, unknown> }[]) {
  const ctx = {}
  return {
    SpanStatusCode: { UNSET: 0, OK: 1, ERROR: 2 },
    context: { active: () => ctx },
    propagation: { extract: () => ctx },
    trace: {
      getTracer: () => ({
        startActiveSpan: (_name: string, _opts: unknown, _ctx: unknown, fn: (span: unknown) => unknown) => {
          const attrs: Record<string, unknown> = {}
          let status: unknown
          return fn({
            setAttribute: (k: string, v: unknown) => void (attrs[k] = v),
            setStatus: (s: unknown) => void (status = s),
            recordException: () => {},
            end: () => void ended.push({ status, attrs }),
          })
        },
      }),
    },
  }
}
