import { after, before, beforeEach, describe, test } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { propagation, SpanStatusCode, trace } from "@opentelemetry/api"
import { W3CTraceContextPropagator } from "@opentelemetry/core"
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base"
import {
  ANONYMOUS,
  callDispatcher,
  dispatcherTools,
  findInstrumentation,
  invoke,
  loadInstrumentation,
  loadProjectInstrumentation,
  loadRegistry,
  localPrincipal,
  runCli,
  serveMcpStdio,
  startMcpHttpServer,
  type Instrumentation,
  type McpHttpServer,
  type Registry,
} from "@obov/mext"
import { record } from "./fixtures/instrumentation/record.ts"

const VERSION = "2026-07-28"
const fixture = join(import.meta.dirname, "fixtures/instrumentation")
const META = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
}

// 전역 OpenTelemetry SDK (도입 프로젝트의 register() 가 하는 설정)
const exporter = new InMemorySpanExporter()
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
trace.setGlobalTracerProvider(provider)
propagation.setGlobalPropagator(new W3CTraceContextPropagator())

const noOtel = { importOtel: () => Promise.reject(new Error("Cannot find package '@opentelemetry/api'")) }

let registry: Registry
let instrumentation: Instrumentation
let server: McpHttpServer
before(async () => {
  instrumentation = await loadProjectInstrumentation(fixture)
  registry = await loadRegistry(join(fixture, "commands"))
  server = await startMcpHttpServer({ registry, instrumentation, server: { port: 0 } })
})
after(async () => {
  await server.close()
  await provider.shutdown()
  // 전역 등록 해제: Bun 은 모든 테스트 파일을 한 프로세스에서 실행한다. 남기면 뒤 파일의 setGlobal* 이 실패한다
  trace.disable()
  propagation.disable()
})
beforeEach(() => {
  record.errors.length = 0
  exporter.reset()
})

async function mext(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = ""
  let stderr = ""
  const code = await runCli(argv, {
    cwd: fixture,
    isTTY: false,
    env: {},
    stdin: Readable.from([]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  })
  return { code, stdout, stderr }
}

interface CallResult {
  content: { type: string; text: string }[]
  structuredContent?: unknown
  isError?: boolean
}

async function callHttp(command: string, args: Record<string, unknown>, meta: Record<string, unknown> = {}): Promise<CallResult> {
  const res = await fetch(server.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "execute",
      "Mcp-Param-Command": command,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "execute", arguments: { command, args }, _meta: { ...META, ...meta } },
    }),
  })
  assert.equal(res.status, 200, await res.clone().text())
  return ((await res.json()) as { result: CallResult }).result
}

async function callStdio(inst: Instrumentation, command: string, args: Record<string, unknown>): Promise<CallResult> {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const srv = serveMcpStdio({ registry, instrumentation: inst, stdin, stdout })
  let buffer = ""
  const response = new Promise<CallResult>((resolve) => {
    stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8")
      const line = buffer.split("\n").find((l) => l.includes('"id":7'))
      if (line) resolve((JSON.parse(line) as { result: CallResult }).result)
    })
  })
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "execute", arguments: { command, args }, _meta: META } })}\n`)
  const result = await response
  await srv.close()
  return result
}

const spanAttrs = () => exporter.getFinishedSpans().map((s) => ({ name: s.name, attributes: s.attributes }))

// ---------------------------------------------------------------- register

describe("register", () => {
  test("instrumentation.ts = 프로젝트 루트. 없으면 undefined", () => {
    assert.equal(findInstrumentation(fixture), join(fixture, "instrumentation.ts"))
    assert.equal(findInstrumentation(join(fixture, "commands")), undefined)
  })

  test("프로세스당 1회: mext run (로컬) 여러 번 · MCP HTTP 서버 · 재로드 · URL 로 로드해도 1회, 명령어 실행 전 완료", async () => {
    assert.equal((await mext(["run", "ok", "--name", "a", "--json"])).code, 0)
    assert.equal((await mext(["run", "ok", "--name", "b", "--json"])).code, 0)
    assert.equal((await callHttp("ok", { name: "c" })).isError, undefined)
    await callHttp("ok", { name: "d" })
    await loadProjectInstrumentation(fixture)
    await loadInstrumentation(new URL("./fixtures/instrumentation/instrumentation.ts", import.meta.url))
    assert.equal(record.registers, 1)
    // 비동기 register 완료 후에만 명령어 실행
    assert.ok(record.seenRegisters.length >= 4)
    assert.ok(record.seenRegisters.every((n) => n === 1))
  })

  test("모듈 객체: register 를 await 하고 1회만. export 가 함수가 아니면 TypeError", async () => {
    let calls = 0
    const mod = { register: async () => void calls++ }
    await loadInstrumentation(mod)
    await loadInstrumentation(mod)
    assert.equal(calls, 1)
    await assert.rejects(loadInstrumentation({ register: 1 } as never), /register must be a function/)
  })

  test("register 실패 = reject, 다음 호출에서 재시도", async () => {
    let calls = 0
    const mod = {
      register: () => {
        calls++
        if (calls === 1) throw new Error("sdk init failed")
      },
    }
    await assert.rejects(loadInstrumentation(mod), /sdk init failed/)
    await loadInstrumentation(mod)
    assert.equal(calls, 2)
  })
})

// ---------------------------------------------------------------- onCommandError

describe("onCommandError", () => {
  test("핸들러 오류: command · transport (local · http · stdio) · principal { id, kind }", async () => {
    const cli = await mext(["run", "boom", "--secret", "s3cr3t", "--json"])
    assert.notEqual(cli.code, 0)
    await callHttp("boom", { secret: "s3cr3t" })
    await callStdio(instrumentation, "boom", {})
    const local = localPrincipal()
    assert.deepEqual(record.errors, [
      { message: "boom failed", info: { command: "boom", transport: "local", principal: { id: local.id, kind: "local" } } },
      { message: "boom failed", info: { command: "boom", transport: "http", principal: { id: "anonymous", kind: "anonymous" } } },
      { message: "boom failed", info: { command: "boom", transport: "stdio", principal: { id: local.id, kind: "local" } } },
    ])
  })

  test("MextError (INVALID_ARGUMENT · UNKNOWN_COMMAND) 는 보고하지 않는다", async () => {
    await mext(["run", "ok", "--json"])
    await callHttp("ok", {})
    await callHttp("nope", {})
    await assert.rejects(invoke(registry, "ok", { name: 1 }, { principal: ANONYMOUS, instrumentation }), { code: "INVALID_ARGUMENT" })
    assert.deepEqual(record.errors, [])
  })

  test("onCommandError 의 예외 = onerror 보고, 응답은 그대로", async () => {
    const reported: unknown[] = []
    const inst = await loadInstrumentation(
      {
        onCommandError: () => {
          throw new Error("reporter down")
        },
      },
      { ...noOtel, onerror: (e) => reported.push(e) },
    )
    const tools = dispatcherTools(registry)
    const result = await callDispatcher(registry, tools[0]!, { command: "boom", args: {} }, { principal: ANONYMOUS, instrumentation: inst })
    assert.deepEqual((result as CallResult).structuredContent, { error: { code: "EXECUTION_ERROR", message: "boom failed" } })
    assert.equal(reported.length, 1)
    assert.match(String(reported[0]), /reporter down/)
  })
})

// ---------------------------------------------------------------- span

describe("OpenTelemetry span", () => {
  test("@opentelemetry/api 있음: mext.command <id> span · 속성 (인자 · 결과 미기록)", async () => {
    await mext(["run", "ok", "--name", "s3cr3t", "--json"])
    await callHttp("ok", { name: "s3cr3t" })
    await callStdio(instrumentation, "ok", { name: "s3cr3t" })
    assert.deepEqual(spanAttrs(), [
      { name: "mext.command ok", attributes: { "mext.command.id": "ok", "mext.transport": "local", "mext.principal.kind": "local" } },
      { name: "mext.command ok", attributes: { "mext.command.id": "ok", "mext.transport": "http", "mext.principal.kind": "anonymous" } },
      { name: "mext.command ok", attributes: { "mext.command.id": "ok", "mext.transport": "stdio", "mext.principal.kind": "local" } },
    ])
    const dump = JSON.stringify(exporter.getFinishedSpans().map((s) => [s.attributes, s.events, s.status]))
    assert.doesNotMatch(dump, /s3cr3t/)
  })

  test("핸들러 오류 = exception 이벤트 + status ERROR · MextError = status ERROR + code (exception 없음)", async () => {
    await callHttp("boom", { secret: "s3cr3t" })
    await callHttp("ok", {})
    const [boom, invalid] = exporter.getFinishedSpans()
    assert.equal(boom!.status.code, SpanStatusCode.ERROR)
    assert.equal(boom!.attributes["mext.error.code"], "EXECUTION_ERROR")
    assert.equal(boom!.events[0]?.name, "exception")
    assert.equal(boom!.events[0]?.attributes?.["exception.message"], "boom failed")
    assert.equal(invalid!.status.code, SpanStatusCode.ERROR)
    assert.equal(invalid!.attributes["mext.error.code"], "INVALID_ARGUMENT")
    assert.deepEqual(invalid!.events, [])
    assert.doesNotMatch(JSON.stringify([boom!.attributes, boom!.events]), /s3cr3t/)
  })

  test("D6: params._meta traceparent = span 부모 (trace ID · parent span ID)", async () => {
    const traceId = "0af7651916cd43dd8448eb211c80319c"
    const parentId = "b7ad6b7169203331"
    await callHttp("ok", { name: "x" }, { traceparent: `00-${traceId}-${parentId}-01` })
    const [span] = exporter.getFinishedSpans()
    assert.equal(span!.spanContext().traceId, traceId)
    assert.equal(span!.parentSpanContext?.spanId, parentId)
  })

  test("@opentelemetry/api 없음 = span 없음 · 결과 (성공 · 핸들러 오류 · 검증 오류) 동일", async () => {
    const without = await loadInstrumentation(join(fixture, "instrumentation.ts"), noOtel)
    assert.equal(without.otel, undefined)
    assert.ok(instrumentation.otel)
    const tools = dispatcherTools(registry)
    for (const call of [
      { command: "ok", args: { name: "x" } },
      { command: "boom", args: {} },
      { command: "ok", args: {} },
      { command: "nope" },
    ]) {
      const a = await callDispatcher(registry, tools[0]!, call, { principal: ANONYMOUS, instrumentation, transport: "http" })
      exporter.reset()
      const b = await callDispatcher(registry, tools[0]!, call, { principal: ANONYMOUS, instrumentation: without, transport: "http" })
      assert.deepEqual(b, a)
      assert.deepEqual(exporter.getFinishedSpans(), [])
    }
    assert.deepEqual(await callStdio(without, "ok", { name: "y" }), await callStdio(instrumentation, "ok", { name: "y" }))
  })
})
