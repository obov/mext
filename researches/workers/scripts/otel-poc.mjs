// MYA-354 OTel span 내보내기 PoC (researches/workers/otel.md). 제품 코드 · 저장소 package.json 은 바꾸지 않는다.
// 실행 (저장소 루트, npm install 뒤): node researches/workers/scripts/otel-poc.mjs   (KEEP=1 = 임시 폴더 남김)
// 1. packages/mext 를 임시 폴더에 복사해 npm pack → 임시 프로젝트에 tarball · zod · rolldown · @opentelemetry/* 설치 (임시 폴더에만) → mext build
// 2. 후보마다 설치본 dist · .mext/handler.js 를 임시 폴더 안에서만 고쳐 tests/support/workerd.ts 의 bundleWorker (wrangler 설정) → workerd 실행
// 3. MCP tools/call (hello · boom · nested, traceparent 전달) → 로컬 수신 서버 (Node http) 가 받은 span 을 요약해 출력 (판정은 출력을 읽어서 한다)
import { execFile, spawn } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { createServer as createNetServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { bundleWorker, workerdConfig, workerdInfo } from "../../../tests/support/workerd.ts"

const exec = promisify(execFile)
const root = resolve(import.meta.dirname, "../../..")
const { NODE_OPTIONS: _n, BUN_OPTIONS: _b, ...env } = process.env
const run = (cmd, args, cwd) => exec(cmd, args, { cwd, env, maxBuffer: 64 * 1024 * 1024 })
const version = (name) => JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")).version
// OTLP HTTP exporter = 저장소에 없는 의존성. sdk-trace 2.12 계열과 같은 판 (임시 프로젝트에만 설치)
const OTLP_EXPORTER = "@opentelemetry/exporter-trace-otlp-http@0.223.2"
const CONTEXT_ASYNC_HOOKS = "@opentelemetry/context-async-hooks@2.12.0"
const TOKEN = "otel-poc-token"
const TRACEPARENT = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
const LATEST = workerdInfo().compatibilityDate
const DATES = [LATEST, "2025-04-01"]

/* ---------------------------------------------------------------- 임시 프로젝트 */

const FILES = {
  "mext.config.ts": `import { defineConfig, unauthenticated } from "@obov/mext"
export default defineConfig({
  auth({ authorization }) {
    if (authorization !== "Bearer ${TOKEN}") throw unauthenticated("invalid_token")
    return { id: "poc", kind: "token", scopes: [] }
  },
})
`,
  "commands/hello.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "hello", input: z.object({}), readOnly: true, execute: () => ({ hello: "world" }) })
`,
  // 핸들러 안에서 앱이 만든 span 의 부모 = mext.command span 인지 (context manager 유무)
  "commands/nested.ts": `import { z } from "zod"
import { trace } from "@opentelemetry/api"
import { defineCommand } from "@obov/mext"
export default defineCommand({
  description: "nested", input: z.object({}), readOnly: true,
  execute: async () => {
    await Promise.resolve()
    return trace.getTracer("app").startActiveSpan("app.child", (span) => { span.end(); return { ok: true } })
  },
})
`,
  "commands/boom.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"
export default defineCommand({ description: "boom", input: z.object({}), readOnly: true, execute: () => { throw new Error("handler exploded") } })
`,
  // 도입 프로젝트의 instrumentation.ts. 설정 = Worker 텍스트 바인딩 (process.env):
  // RECEIVER · PROCESSOR (simple|batch) · EXPORTER (fetch|otlp) · CONTEXT (als = AsyncLocalStorageContextManager, nodejs_compat 의 node:async_hooks)
  "instrumentation.ts": `import * as api from "@opentelemetry/api"
import { W3CTraceContextPropagator } from "@opentelemetry/core"
import { BasicTracerProvider, BatchSpanProcessor, SimpleSpanProcessor, type ReadableSpan, type SpanExporter } from "@opentelemetry/sdk-trace-base"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks"

/** 최소 exporter: span 요약을 JSON 으로 POST (fetch). 결과 = fetch 완료 뒤 */
class FetchExporter implements SpanExporter {
  constructor(private url: string) {}
  export(spans: ReadableSpan[], done: (r: { code: number; error?: Error }) => void): void {
    const body = spans.map((s) => ({
      name: s.name,
      traceId: s.spanContext().traceId,
      spanId: s.spanContext().spanId,
      parentSpanId: s.parentSpanContext?.spanId,
      status: s.status.code,
      attributes: s.attributes,
      events: s.events.map((e) => e.name),
    }))
    fetch(this.url + "/spans", { method: "POST", body: JSON.stringify(body) }).then(
      (r) => { void r.body?.cancel(); done({ code: 0 }) },
      (error) => { console.log("POC export failed: " + String(error)); done({ code: 1, error }) },
    )
  }
  async shutdown(): Promise<void> {}
}

let provider: BasicTracerProvider | undefined

export function register(): void {
  const receiver = process.env.RECEIVER!
  const exporter = process.env.EXPORTER === "otlp" ? new OTLPTraceExporter({ url: receiver + "/v1/traces" }) : new FetchExporter(receiver)
  const processor = process.env.PROCESSOR === "batch" ? new BatchSpanProcessor(exporter) : new SimpleSpanProcessor(exporter)
  provider = new BasicTracerProvider({ spanProcessors: [processor] })
  api.trace.setGlobalTracerProvider(provider)
  api.propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  if (process.env.CONTEXT === "als") api.context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  console.log("POC register " + process.env.PROCESSOR + " " + process.env.EXPORTER + " " + (process.env.CONTEXT ?? "no-context-manager"))
}

/** 요청 끝 flush (Worker 래퍼가 ctx.waitUntil 로 넘긴다) */
export function flush(): Promise<void> {
  return provider?.forceFlush() ?? Promise.resolve()
}

/** 후보 (a): instrumentation.ts 가 OTel api 를 넘기는 export (가상 공개 계약) */
export const otel = api
`,
  // flush 래퍼 (Worker main). handler.js 와 같은 .mext/instrumentation.js 모듈 인스턴스 (esbuild 가 한 번만 묶는다)
  "worker.ts": `import handler from "./.mext/handler.js"
import { flush } from "./.mext/instrumentation.js"
export default {
  async fetch(request: Request, env: unknown, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
    const response = await handler.fetch(request, env, ctx)
    ctx.waitUntil(flush())
    return response
  },
}
`,
  // 후보 (c): Workers 내장 tracing API 가 로컬 workerd 에 있는지
  "native.ts": `import * as workers from "cloudflare:workers"
export default {
  async fetch(_request: Request, _env: unknown, ctx: Record<string, unknown>): Promise<Response> {
    const tracing = (workers as Record<string, unknown>).tracing as Record<string, unknown> | undefined
    const info: Record<string, unknown> = {
      exports: Object.keys(workers).sort(),
      tracing: tracing === undefined ? null : Object.keys(tracing).concat(Object.getOwnPropertyNames(Object.getPrototypeOf(tracing) ?? {})).sort(),
      ctxTracing: ctx.tracing === undefined ? null : typeof ctx.tracing,
    }
    if (tracing && typeof tracing.enterSpan === "function") {
      try {
        info.enterSpan = await (tracing.enterSpan as (n: string, f: (s: unknown) => unknown) => unknown)("poc", (span) => {
          const s = span as Record<string, unknown>
          return {
            span: Object.getOwnPropertyNames(Object.getPrototypeOf(s) ?? {}).sort(),
            isTraced: s.isTraced,
            spanContext: typeof s.spanContext === "function" ? (s.spanContext as () => unknown)() ?? null : "n/a",
          }
        })
      } catch (error) {
        info.enterSpan = "throws: " + String(error)
      }
    }
    return Response.json(info)
  },
}
`,
}

async function prepare(work) {
  const pkg = join(work, "pkg")
  mkdirSync(pkg)
  for (const f of ["package.json", "LICENSE", "README.md", "tsconfig.build.json", "src"]) cpSync(join(root, "packages/mext", f), join(pkg, f), { recursive: true })
  symlinkSync(join(root, "node_modules"), join(pkg, "node_modules"), "dir")
  const packed = JSON.parse((await run("npm", ["pack", "--json", "--pack-destination", work], pkg)).stdout)
  const tarball = join(work, packed[0].filename)

  const dir = join(work, "project")
  for (const [file, content] of Object.entries(FILES)) {
    mkdirSync(join(dir, file, ".."), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  // MCP SDK = 저장소 lock 과 같은 판으로 고정 (2.5.0 부터 @opentelemetry/api 가 dependencies 라 "미설치" 프로젝트를 만들 수 없다, otel.md §5 · MYA-365).
  // 고정 범위 = 직접 설치 판 · MCP SDK overrides. lockfile 이 없어 간접 의존은 범위 안에서 바뀔 수 있다
  const overrides = { "@modelcontextprotocol/server": version("@modelcontextprotocol/server") }
  const manifest = (name) => JSON.stringify({ name, private: true, type: "module", overrides })
  writeFileSync(join(dir, "package.json"), manifest("otel-poc"))
  const deps = [tarball, `zod@${version("zod")}`, `rolldown@${version("rolldown")}`]
  const otelDeps = [`@opentelemetry/api@${version("@opentelemetry/api")}`, `@opentelemetry/core@${version("@opentelemetry/core")}`, `@opentelemetry/sdk-trace-base@${version("@opentelemetry/sdk-trace-base")}`, OTLP_EXPORTER, CONTEXT_ASYNC_HOOKS]
  await run("npm", ["install", "--prefer-offline", "--no-audit", "--no-fund", ...deps, ...otelDeps], dir)
  await run("npx", ["--no-install", "mext", "build"], dir)

  // OTel 이 없는 프로젝트 (선택 peer 가 정말 선택인지): instrumentation · 래퍼 없이 같은 명령어
  const bare = join(work, "bare")
  for (const file of ["mext.config.ts", "commands/hello.ts", "commands/boom.ts"]) {
    mkdirSync(join(bare, file, ".."), { recursive: true })
    writeFileSync(join(bare, file), FILES[file])
  }
  writeFileSync(join(bare, "package.json"), manifest("otel-poc-bare"))
  await run("npm", ["install", "--prefer-offline", "--no-audit", "--no-fund", ...deps], bare)
  if (existsSync(join(bare, "node_modules/@opentelemetry/api"))) throw new Error("bare project unexpectedly has @opentelemetry/api")
  await run("npx", ["--no-install", "mext", "build"], bare)
  return { dir, bare }
}

/* ---------------------------------------------------------------- 후보별 패치 (임시 폴더의 설치본 · 생성물만) */

const dist = (dir, file) => join(dir, "node_modules/@obov/mext/dist", file)
const original = new Map()
function patch(path, from, to) {
  if (!original.has(path)) original.set(path, readFileSync(path, "utf8"))
  const text = original.get(path)
  if (!text.includes(from)) throw new Error(`patch target not found in ${path}: ${from}`)
  writeFileSync(path, text.replace(from, to))
}
function restore() {
  for (const [path, text] of original) writeFileSync(path, text)
}

const START_CALL = "const instrumentation = await loadInstrumentation("
const INSTR_OTEL = "options.importOtel ? resolveOtel(options.importOtel) : defaultOtel(),"

/** (b) handler.js 표에 정적 specifier 항목 + loadBuild 가 그 항목을 importOtel 로 넘긴다 */
function candidateB(dir, specifier = "@opentelemetry/api") {
  patch(join(dir, ".mext/handler.js"), "modules: {", `modules: {\n    "${specifier}": () => import("${specifier}"),`)
  patch(dist(dir, "start.js"), START_CALL, `const instrumentation = await (await import("./instrumentation.js")).loadInstrumentationPoc(options.modules?.["@opentelemetry/api"], `)
  patch(dist(dir, "instrumentation.js"), "export async function loadInstrumentation(", `export function loadInstrumentationPoc(importOtel, source) {
    return loadInstrumentation(source, importOtel ? { importOtel } : {});
}
export async function loadInstrumentation(`)
}

/** (a) instrumentation 모듈의 export otel 을 api 로 쓴다 (없으면 지금처럼 기본 import) */
function candidateA(dir) {
  patch(dist(dir, "instrumentation.js"), INSTR_OTEL, `source === undefined ? defaultOtel() : registerOnce(source).then((m) => m.otel ? resolveOtel(async () => m.otel) : defaultOtel()),`)
}

/** mext 가 변수 대신 리터럴 specifier 로 import (번들러가 따라간다) */
function literalSpecifier(dir) {
  // tsc 출력 = import(__rewriteRelativeImportExtension(OTEL_API)) (rewriteRelativeImportExtensions)
  patch(dist(dir, "instrumentation.js"), "import(__rewriteRelativeImportExtension(OTEL_API))", `import("@opentelemetry/api")`)
}

/* ---------------------------------------------------------------- 실행 · 수신 */

const received = []
const receiver = createServer((req, res) => {
  let body = ""
  req.on("data", (d) => (body += d))
  req.on("end", () => {
    if (req.url === "/spans") for (const s of JSON.parse(body)) received.push({ via: "fetch", ...s })
    else if (req.url === "/v1/traces") {
      const contentType = req.headers["content-type"] ?? ""
      if (contentType.includes("json")) {
        for (const rs of JSON.parse(body).resourceSpans ?? [])
          for (const ss of rs.scopeSpans ?? [])
            for (const s of ss.spans ?? []) received.push({ via: "otlp", name: s.name, traceId: s.traceId, spanId: s.spanId, parentSpanId: s.parentSpanId || undefined, status: s.status?.code ?? 0, events: (s.events ?? []).map((e) => e.name) })
      } else received.push({ via: "otlp", name: `(non-JSON ${contentType})` })
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end("{}")
  })
})
await new Promise((done) => receiver.listen(0, "127.0.0.1", done))
const RECEIVER = `http://127.0.0.1:${receiver.address().port}`

/**
 * workerd 실행. 하네스 (tests/support/workerd.ts) 의 capnp 설정 + 기본 외부 연결 서비스 "internet" 을 덮어 loopback 허용
 * (workerd 기본 = public 만 → 로컬 수신 서버로의 fetch 가 "connecting to 127.0.0.1:… is not allowed"). 실제 Workers 와 무관한 시험 조정
 */
async function startWorkerd(service) {
  const dir = mkdtempSync(join(tmpdir(), "mext-otel-poc-cfg-"))
  const config = workerdConfig([service], dir).replace(
    "services = [",
    'services = [(name = "internet", network = (allow = ["public", "local"])), ',
  )
  writeFileSync(join(dir, "config.capnp"), config)
  const port = await new Promise((done) => {
    const probe = createNetServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address()
      probe.close(() => done(port))
    })
  })
  const child = spawn(workerdInfo().bin, ["serve", join(dir, "config.capnp"), "--socket-addr", `${service.name}=127.0.0.1:${port}`], { stdio: ["ignore", "pipe", "pipe"] })
  let output = ""
  child.stdout.setEncoding("utf8").on("data", (d) => (output += d))
  child.stderr.setEncoding("utf8").on("data", (d) => (output += d))
  const url = `http://127.0.0.1:${port}`
  for (let i = 0; ; i++) {
    try {
      await fetch(`${url}/__ready`)
      break
    } catch {
      if (i > 100 || child.exitCode !== null) throw new Error(`workerd did not start\n${output}`)
      await new Promise((done) => setTimeout(done, 100))
    }
  }
  return {
    urls: { [service.name]: url },
    output: () => output,
    close: async () => {
      const exited = new Promise((done) => child.once("exit", done))
      child.kill("SIGTERM")
      await exited
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

let rpcId = 0
async function call(url, command) {
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, traceparent: TRACEPARENT }
  const res = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "execute", "Mcp-Param-Command": command, Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: "execute", arguments: { command, args: {} }, _meta: meta } }),
  })
  const text = await res.text()
  if (process.env.DEBUG === "1") console.error(text.slice(0, 400))
  return `${res.status} ${text.includes('"isError":true') ? "isError" : "ok"}`
}

/** span 요약: 이름 · 부모 (traceparent 의 원격 span = "remote", 받은 span = 그 이름, 없음 = root) · 다른 trace 여부 · status · events */
function summarize(spans) {
  const names = new Map(spans.map((s) => [s.spanId, s.name]))
  const parentOf = (s) => (s.parentSpanId === undefined ? "root" : s.parentSpanId === TRACEPARENT.slice(36, 52) ? "remote" : (names.get(s.parentSpanId) ?? s.parentSpanId))
  return spans
    .map((s) => `${s.via}:${s.name} parent=${parentOf(s)}${s.traceId === TRACEPARENT.slice(3, 35) ? "" : " (new trace)"} status=${s.status} events=[${(s.events ?? []).join(",")}]`)
    .sort()
}

async function scenario(work, project, { name, entry, date, bindings = {}, nested = false }) {
  if (process.env.ONLY !== undefined && !name.includes(process.env.ONLY)) return undefined
  const module = join(work, `${name}-${date}.mjs`)
  try {
    await bundleWorker(join(project, entry), module, { compatibilityDate: date, projectRoot: project })
  } catch (error) {
    // esbuild 오류 = "Build failed with 1 error:\n<파일>:<줄>:<열>: ERROR: <내용>" → 경로의 임시 폴더 부분을 뺀다
    const detail = String(error.message).split("\n").find((l) => l.includes("ERROR")) ?? String(error.message)
    return { name, date, bundle: `FAIL ${detail.replace(/^.*node_modules\//, "node_modules/").trim()}` }
  }
  const workerd = await startWorkerd({ name: "w", module, compatibilityDate: date, bindings: { RECEIVER, ...bindings } })
  received.length = 0
  try {
    if (entry === "native.ts") {
      const info = await (await fetch(workerd.urls.w)).json()
      return { name, date, bundle: "ok", native: info }
    }
    const calls = []
    for (const command of ["hello", "boom", ...(nested ? ["nested"] : [])]) calls.push(`${command} ${await call(workerd.urls.w, command)}`)
    await new Promise((done) => setTimeout(done, 1500))
    const log = workerd.output().split("\n").filter((l) => /POC|rror/.test(l)).map((l) => l.trim()).slice(0, 6)
    return { name, date, bundle: "ok", calls, spans: summarize(received), log }
  } finally {
    await workerd.close()
  }
}

/* ---------------------------------------------------------------- 시나리오 */

const work = mkdtempSync(join(tmpdir(), "mext-otel-poc-"))
const results = []
try {
  const { dir, bare } = await prepare(work)
  const simple = { PROCESSOR: "simple", EXPORTER: "fetch" }
  const batch = { PROCESSOR: "batch", EXPORTER: "fetch" }
  for (const date of DATES) {
    const add = async (project, options) => results.push(await scenario(work, project, { date, ...options }))
    // S0 지금 (변수 specifier): register 는 돌지만 mext span 없음
    await add(dir, { name: "S0 current (variable specifier)", entry: ".mext/handler.js", bindings: simple, nested: true })
    // (b) 표 항목 + importOtel
    candidateB(dir)
    await add(dir, { name: "B1 table entry, simple, no flush", entry: ".mext/handler.js", bindings: simple })
    await add(dir, { name: "B2 table entry, simple, waitUntil flush", entry: "worker.ts", bindings: simple })
    await add(dir, { name: "B3 table entry, batch, no flush", entry: ".mext/handler.js", bindings: batch })
    await add(dir, { name: "B4 table entry, batch, waitUntil flush", entry: "worker.ts", bindings: batch, nested: true })
    await add(dir, { name: "B5 table entry, batch, waitUntil flush, AsyncLocalStorage context", entry: "worker.ts", bindings: { ...batch, CONTEXT: "als" }, nested: true })
    await add(dir, { name: "B6 table entry, batch, OTLP http exporter, waitUntil flush", entry: "worker.ts", bindings: { ...batch, EXPORTER: "otlp" } })
    restore()
    // (a) instrumentation 의 export otel
    candidateA(dir)
    await add(dir, { name: "A1 export otel, batch, waitUntil flush", entry: "worker.ts", bindings: batch })
    restore()
    // mext 가 리터럴 specifier 로 import: OTel 설치 · 미설치 프로젝트
    literalSpecifier(dir)
    await add(dir, { name: "L1 literal specifier in mext, OTel installed, batch, flush", entry: "worker.ts", bindings: batch })
    restore()
    literalSpecifier(bare)
    await add(bare, { name: "L2 literal specifier in mext, OTel NOT installed", entry: ".mext/handler.js" })
    restore()
    // (b) 를 조건 없이 (OTel 미설치 프로젝트에도 항목) 만들면
    candidateB(bare)
    await add(bare, { name: "B7 table entry unconditional, OTel NOT installed", entry: ".mext/handler.js" })
    restore()
    // (b) 는 OTel 이 해석되지 않으면 항목을 만들지 않는다 = 지금 산출물 그대로
    await add(bare, { name: "N1 no OTel, current output", entry: ".mext/handler.js" })
    // (c) Workers 내장 tracing
    await add(dir, { name: "C1 native tracing (cloudflare:workers)", entry: "native.ts" })
  }
} finally {
  receiver.close()
  if (process.env.KEEP === "1") console.error(`kept ${work}`)
  else rmSync(work, { recursive: true, force: true })
}

// 출력 = 비교하기 쉬운 텍스트 (RAW=1 = JSON). 시각 · 포트 · 임시 경로 · span id 는 싣지 않는다 (재실행 결과가 같아야 한다)
const header = { workerd: workerdInfo().version, dates: DATES, otel: { api: version("@opentelemetry/api"), sdk: version("@opentelemetry/sdk-trace-base"), exporter: OTLP_EXPORTER, context: CONTEXT_ASYNC_HOOKS }, mcpServer: version("@modelcontextprotocol/server") }
if (process.env.RAW === "1") console.log(JSON.stringify({ ...header, results: results.filter(Boolean) }, null, 2))
else {
  console.log(JSON.stringify(header))
  for (const r of results.filter(Boolean)) {
    console.log(`\n[${r.date}] ${r.name}\n  bundle: ${r.bundle}`)
    if (r.calls) console.log(`  calls: ${r.calls.join(" · ")}`)
    if (r.spans) console.log(`  spans: ${r.spans.length === 0 ? "(none)" : r.spans.map((l) => `\n    ${l}`).join("")}`)
    if (r.log?.length) console.log(`  log: ${r.log.join(" | ")}`)
    if (r.native) console.log(`  native: ${JSON.stringify(r.native)}`)
  }
}
