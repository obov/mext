import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import {
  buildProject,
  canonicalServerUrl,
  createMcpFetchHandler,
  generateManifest,
  loadRegistry,
  MANIFEST_HASH_META_KEY,
  manifestHash,
  runCli,
  VERSION as MEXT_VERSION,
  type BuildResult,
  type CliIo,
  type McpFetchHandler,
} from "@obov/mext"
import { createFetchHandler } from "@obov/mext/start"

// 스키마 drift · 클라이언트 캐시 (§5): 서버 _meta["dev.mext/manifestHash"] (discover · tools/call) ·
// 고객 CLI (번들) · mext run --url 의 캐시 (<BIN>_CACHE_DIR) · 불일치 stale · 로컬 파싱 실패 재조회 · 오프라인 help.
// 서버 = 요청을 세는 HTTP 서버 + 교체 가능한 mext fetch handler (v1 = commands/, v2 = commands-v2/ = v1 + notes.archive)

const root = join(import.meta.dirname, "..")
const FIXTURE = join(import.meta.dirname, "fixtures/cache")
const BIN = "cachecli"
const VERSION = "2026-07-28"

interface Run {
  code: number
  stdout: string
  stderr: string
}

const json = (s: string): any => JSON.parse(s)

/* ------------------------------------------------------------ 요청을 세는 서버 */

interface Counts {
  list: number
  help: number
  call: number
  /** server/discover (범용 형태의 노출 방식 조회, §12.2) */
  discover: number
  other: number
}

let tmp: string
let build: BuildResult
let v1: McpFetchHandler
let v2: McpFetchHandler
let v1Hash: string
let v2Hash: string
let current: McpFetchHandler | "down"
let counts: Counts
let http: Server
let url: string

function resetCounts(): void {
  counts = { list: 0, help: 0, call: 0, discover: 0, other: 0 }
}

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), "mext-cli-cache-"))
  // 산출물의 패키지 import (@obov/mext · zod) 가 저장소 node_modules 로 해석되게
  symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
  build = await buildProject({ cwd: FIXTURE, outDir: join(tmp, "build") })
  v1 = createMcpFetchHandler({ registry: await loadRegistry(join(FIXTURE, "commands")) })
  v2 = createMcpFetchHandler({ registry: await loadRegistry(join(FIXTURE, "commands-v2")) })
  v1Hash = build.manifest.manifestHash
  v2Hash = manifestHash((await generateManifest(join(FIXTURE, "commands-v2"))).commands)
  current = v1
  resetCounts()
  http = createServer((req, res) => {
    if (current === "down") {
      req.socket.destroy()
      return
    }
    const handler = current
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8")
      const msg = JSON.parse(body) as { method?: string; params?: { arguments?: { command?: string } } }
      if (msg.method === "tools/list") counts.list++
      else if (msg.method === "server/discover") counts.discover++
      else if (msg.method === "tools/call") {
        if (msg.params?.arguments?.command === "help") counts.help++
        else counts.call++
      } else counts.other++
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v)
      const response = await handler.fetch(new Request(`http://${req.headers.host}${req.url}`, { method: "POST", headers, body }))
      res.writeHead(response.status, Object.fromEntries(response.headers))
      res.end(await response.text())
    })
  })
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done))
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`
})

after(async () => {
  await new Promise<void>((done) => http?.close(() => done()))
  await v1?.close()
  await v2?.close()
  if (tmp) rmSync(tmp, { recursive: true, force: true })
})

/** 실행 하나의 요청 수 */
async function counted<T>(fn: () => Promise<T>): Promise<{ result: T; counts: Counts }> {
  resetCounts()
  const result = await fn()
  return { result, counts: { ...counts } }
}

const cacheFile = (dir: string): string =>
  join(dir, `${createHash("sha256").update(canonicalServerUrl(url)).digest("hex").slice(0, 16)}.json`)

/* ------------------------------------------------------------ 실행 */

/** node .mext/cli/bin.js (별도 프로세스, 부모 env 미상속) */
function customer(argv: string[], env: Record<string, string>): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(build.outDir, "cli/bin.js"), ...argv], {
      env: { PATH: process.env.PATH ?? "", CACHECLI_URL: url, CACHECLI_CREDENTIALS_FILE: join(tmp, "credentials.json"), ...env },
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c))
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c))
    child.on("error", reject)
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }))
    child.stdin.end("")
  })
}

/** mext run --url <server> (같은 프로세스) */
async function mextRemote(argv: string[], env: Record<string, string>): Promise<Run> {
  let stdout = ""
  let stderr = ""
  const io: Partial<CliIo> = {
    cwd: FIXTURE,
    isTTY: false,
    env: { MEXT_CREDENTIALS_FILE: join(tmp, "credentials.json"), ...env },
    stdin: Readable.from([]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  }
  const code = await runCli(["run", "--url", url, ...argv], io)
  return { code, stdout, stderr }
}

let dirs = 0
const freshDir = (): string => join(tmp, `cache-${++dirs}`)

/* ------------------------------------------------------------ 서버 _meta */

interface RpcResult {
  _meta?: Record<string, unknown>
  [key: string]: unknown
}

async function rpc(handler: { fetch(r: Request): Promise<Response> }, method: string, params: Record<string, unknown> = {}): Promise<RpcResult> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": VERSION,
    "Mcp-Method": method,
  }
  if (method === "tools/call") {
    headers["Mcp-Name"] = String(params.name)
    headers["Mcp-Param-Command"] = String((params.arguments as { command: string }).command)
  }
  const meta = { "io.modelcontextprotocol/protocolVersion": VERSION, "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } }
  const res = await handler.fetch(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } }),
    }),
  )
  assert.equal(res.status, 200)
  return ((await res.json()) as { result: RpcResult }).result
}

const call = (command: string, args?: Record<string, unknown>) => ({
  name: "execute",
  arguments: args === undefined ? { command } : { command, args },
})

describe("서버: _meta[dev.mext/manifestHash]", () => {
  test("dev (스캔) · start (manifest.json) 의 server/discover · tools/call (성공 · 오류 · help) = 빌드 manifestHash", async () => {
    const start = createFetchHandler(build.outDir)
    for (const [name, handler] of [["dev", v1], ["start", start]] as const) {
      const discover = await rpc(handler, "server/discover")
      assert.equal(discover._meta?.[MANIFEST_HASH_META_KEY], v1Hash, `${name} discover`)
      assert.ok(discover._meta?.["io.modelcontextprotocol/serverInfo"], `${name}: SDK _meta 유지`)
      assert.equal(typeof discover.ttlMs, "number")
      const ok = await rpc(handler, "tools/call", call("ping", { name: "a" }))
      assert.deepEqual(ok.structuredContent, { pong: "a" })
      assert.equal(ok._meta?.[MANIFEST_HASH_META_KEY], v1Hash, `${name} call`)
      const unknown = await rpc(handler, "tools/call", call("nope"))
      assert.equal(unknown.isError, true)
      assert.equal(unknown._meta?.[MANIFEST_HASH_META_KEY], v1Hash, `${name} error`)
      const invalid = await rpc(handler, "tools/call", call("ping", { name: 1 }))
      assert.equal(invalid.isError, true)
      assert.equal(invalid._meta?.[MANIFEST_HASH_META_KEY], v1Hash, `${name} INVALID_ARGUMENT`)
      const help = await rpc(handler, "tools/call", call("help"))
      assert.equal(help._meta?.[MANIFEST_HASH_META_KEY], v1Hash, `${name} help`)
    }
    // 명령어가 바뀐 서버 = 다른 값
    assert.notEqual(v2Hash, v1Hash)
    assert.equal((await rpc(v2, "server/discover"))._meta?.[MANIFEST_HASH_META_KEY], v2Hash)
  })

  test("input_required 결과에도 _meta", async () => {
    const handler = createMcpFetchHandler({
      registry: await loadRegistry(join(import.meta.dirname, "fixtures/mrtr/commands")),
      auth: () => ({ id: "admin", kind: "token", scopes: ["*"] }),
    })
    try {
      const result = await rpc(handler, "tools/call", call("users.delete", { id: "u1" }))
      assert.equal(result.resultType, "input_required")
      assert.match(String(result._meta?.[MANIFEST_HASH_META_KEY]), /^[0-9a-f]{64}$/)
    } finally {
      await handler.close()
    }
  })
})

/* ------------------------------------------------------------ 번들 고객 CLI */

describe("번들 고객 CLI: 캐시 · drift", () => {
  test("일치: 첫 실행 tools/list + tools/call, ttl 안 두 번째 = tools/call 만 · help = 요청 없음 · 캐시 파일 형식", async () => {
    current = v1
    const dir = freshDir()
    const env = { CACHECLI_CACHE_DIR: dir }
    const first = await counted(() => customer(["notes", "list", "--json"], env))
    assert.equal(first.result.code, 0, first.result.stderr)
    assert.deepEqual(json(first.result.stdout), { notes: [], owner: null })
    assert.deepEqual(first.counts, { list: 1, help: 0, call: 1, discover: 0, other: 0 })

    const entry = json(readFileSync(cacheFile(dir), "utf8"))
    assert.equal(entry.format, 1)
    assert.equal(entry.url, canonicalServerUrl(url))
    assert.deepEqual(entry.client, { bin: BIN, version: "1.0.0", mext: MEXT_VERSION })
    assert.equal(entry.manifestHash, v1Hash)
    assert.equal(entry.ttlMs, 300_000)
    assert.equal(typeof entry.fetchedAt, "number")
    assert.equal(entry.stale, undefined)
    assert.deepEqual(entry.tools.map((t: { name: string }) => t.name), ["execute"])
    assert.deepEqual(entry.help, {})

    const second = await counted(() => customer(["notes", "list", "--owner", "bob", "--json"], env))
    assert.deepEqual(json(second.result.stdout), { notes: [], owner: "bob" })
    assert.deepEqual(second.counts, { list: 0, help: 0, call: 1, discover: 0, other: 0 })
    for (const argv of [["help"], ["notes", "--help"], ["ping", "--help", "--json"]]) {
      const h = await counted(() => customer(argv, env))
      assert.equal(h.result.code, 0, h.result.stderr)
      assert.deepEqual(h.counts, { list: 0, help: 0, call: 0, discover: 0, other: 0 }, argv.join(" "))
    }
    // 같은 캐시 파일 재사용 (쓰기 없음)
    assert.deepEqual(json(readFileSync(cacheFile(dir), "utf8")), entry)
  })

  test("서버에 명령어 추가: 로컬 UNKNOWN_COMMAND → 서버 help 1회 재조회 → 새 명령어 실행, 다음 실행은 tools/call 만", async () => {
    current = v1
    const dir = freshDir()
    const env = { CACHECLI_CACHE_DIR: dir }
    await customer(["ping", "--json"], env)
    current = v2
    const run = await counted(() => customer(["notes", "archive", "--id", "n1", "--json"], env))
    assert.equal(run.result.code, 0, run.result.stderr)
    assert.deepEqual(json(run.result.stdout), { archived: "n1" })
    assert.deepEqual(run.counts, { list: 0, help: 1, call: 1, discover: 0, other: 0 })
    const entry = json(readFileSync(cacheFile(dir), "utf8"))
    assert.equal(entry.manifestHash, v2Hash)
    assert.equal(entry.stale, undefined)
    assert.ok(entry.help["notes.archive"].help)

    const again = await counted(() => customer(["notes", "archive", "--id", "n2", "--json"], env))
    assert.deepEqual(json(again.result.stdout), { archived: "n2" })
    assert.deepEqual(again.counts, { list: 0, help: 0, call: 1, discover: 0, other: 0 })
    const help = await counted(() => customer(["notes", "archive", "--help"], env))
    assert.match(help.result.stdout, /Archive a note/)
    assert.deepEqual(help.counts, { list: 0, help: 0, call: 0, discover: 0, other: 0 })

    // 서버에도 없는 명령어 = 재조회 후 서버의 UNKNOWN_COMMAND (exit 2)
    const unknown = await counted(() => customer(["notes", "nope"], env))
    assert.equal(unknown.result.code, 2)
    assert.match(unknown.result.stderr, /unknown command "notes nope"/)
    assert.ok(unknown.counts.help >= 1)
    assert.equal(unknown.counts.call, 0)
  })

  test("불일치: tools/call 결과의 manifestHash ≠ 내장 = 결과 그대로 + stale, 다음 실행 서버 help 재조회 후 다시 캐시", async () => {
    current = v2
    const dir = freshDir()
    const env = { CACHECLI_CACHE_DIR: dir }
    const first = await counted(() => customer(["notes", "list", "--json"], env))
    assert.deepEqual(json(first.result.stdout), { notes: [], owner: null })
    assert.deepEqual(first.counts, { list: 1, help: 0, call: 1, discover: 0, other: 0 })
    const stale = json(readFileSync(cacheFile(dir), "utf8"))
    assert.equal(stale.stale, true)
    assert.equal(stale.manifestHash, v2Hash)

    const second = await counted(() => customer(["notes", "list", "--json"], env))
    assert.deepEqual(json(second.result.stdout), { notes: [], owner: null })
    assert.deepEqual(second.counts, { list: 1, help: 1, call: 1, discover: 0, other: 0 })
    const refreshed = json(readFileSync(cacheFile(dir), "utf8"))
    assert.equal(refreshed.stale, undefined)
    assert.equal(refreshed.manifestHash, v2Hash)
    assert.ok(refreshed.help["notes.list"].help)

    const third = await counted(() => customer(["notes", "list", "--json"], env))
    assert.deepEqual(third.counts, { list: 0, help: 0, call: 1, discover: 0, other: 0 })
  })

  test("수명 지남 · 클라이언트 버전 변경 = 캐시 무효 (tools/list 재조회)", async () => {
    current = v1
    const dir = freshDir()
    const env = { CACHECLI_CACHE_DIR: dir }
    await customer(["ping", "--json"], env)
    const entry = json(readFileSync(cacheFile(dir), "utf8"))
    writeFileSync(cacheFile(dir), JSON.stringify({ ...entry, fetchedAt: Date.now() - 300_001 }))
    const expired = await counted(() => customer(["ping", "--json"], env))
    assert.deepEqual(expired.counts, { list: 1, help: 0, call: 1, discover: 0, other: 0 })
    assert.ok(json(readFileSync(cacheFile(dir), "utf8")).fetchedAt > entry.fetchedAt)

    writeFileSync(cacheFile(dir), JSON.stringify({ ...entry, fetchedAt: Date.now(), client: { ...entry.client, version: "0.9.0" } }))
    const upgraded = await counted(() => customer(["ping", "--json"], env))
    assert.deepEqual(upgraded.counts, { list: 1, help: 0, call: 1, discover: 0, other: 0 })
    assert.equal(json(readFileSync(cacheFile(dir), "utf8")).client.version, "1.0.0")
  })

  test("오프라인: 캐시 · 내장 manifest 로 help, 실행 = 연결 오류", async () => {
    current = v1
    const dir = freshDir()
    const env = { CACHECLI_CACHE_DIR: dir }
    current = v2
    await customer(["notes", "archive", "--id", "x"], env)
    const online = await customer(["notes", "archive", "--help"], env)
    const onlineRoot = await customer(["help"], env)
    current = "down"
    try {
      // 캐시에 있는 help = 요청 없이 같은 출력
      const cached = await counted(() => customer(["notes", "archive", "--help"], env))
      assert.deepEqual(cached.result, online)
      assert.deepEqual(cached.counts, { list: 0, help: 0, call: 0, discover: 0, other: 0 })
      assert.deepEqual(await customer(["help"], env), onlineRoot)
      // 캐시에 없는 help (서버 해시 ≠ 내장) = 연결 실패 → 내장 manifest (stderr 경고)
      const builtin = await customer(["ping", "--help"], env)
      assert.equal(builtin.code, 0, builtin.stderr)
      assert.match(builtin.stderr, /^warning: Cannot reach .* Showing built-in help\.\n$/)
      assert.match(builtin.stdout, /Ping/)
      // 실행 = 연결 오류 (exit 1, REMOTE_ERROR)
      const exec = await customer(["notes", "archive", "--id", "x", "--json"], env)
      assert.equal(exec.code, 1)
      assert.equal(json(exec.stderr).code, "REMOTE_ERROR")
      assert.match(json(exec.stderr).message, /Cannot reach/)
      // 캐시 없는 번들 = 내장 manifest help, 경고 없음
      const bare = await customer(["notes", "list", "--help"], { CACHECLI_CACHE_DIR: freshDir() })
      assert.equal(bare.code, 0)
      assert.equal(bare.stderr, "")
    } finally {
      current = v1
    }
  })

  test("캐시 위치: <BIN>_CACHE_DIR → $XDG_CACHE_HOME/<bin> → $HOME/.cache/<bin>", async () => {
    current = v1
    const xdg = join(tmp, "xdg")
    await customer(["ping"], { XDG_CACHE_HOME: xdg, HOME: join(tmp, "home-a") })
    assert.ok(existsSync(cacheFile(join(xdg, BIN))))
    assert.ok(!existsSync(join(tmp, "home-a")))
    const home = join(tmp, "home-b")
    await customer(["ping"], { HOME: home })
    assert.ok(existsSync(cacheFile(join(home, ".cache", BIN))))
  })
})

/* ------------------------------------------------------------ mext run --url */

describe("mext run --url: 캐시 (bin = mext, 내장 manifest 없음)", () => {
  test("첫 실행 tools/list + server/discover + help + tools/call, 두 번째 = tools/call 만 · 같은 출력", async () => {
    current = v1
    const env = { MEXT_CACHE_DIR: freshDir() }
    const first = await counted(() => mextRemote(["notes", "list", "--json"], env))
    assert.equal(first.result.code, 0, first.result.stderr)
    assert.deepEqual(first.counts, { list: 1, help: 1, call: 1, discover: 1, other: 0 })
    const second = await counted(() => mextRemote(["notes", "list", "--json"], env))
    assert.deepEqual(second.result, first.result)
    assert.deepEqual(second.counts, { list: 0, help: 0, call: 1, discover: 0, other: 0 })
    const entry = json(readFileSync(cacheFile(env.MEXT_CACHE_DIR), "utf8"))
    assert.deepEqual(entry.client, { bin: "mext", version: MEXT_VERSION, mext: MEXT_VERSION })
    assert.equal(entry.manifestHash, v1Hash)

    // help: 처음 보는 대상만 서버, 이후 캐시
    const help = await counted(() => mextRemote(["help"], env))
    assert.deepEqual(help.counts, { list: 0, help: 1, call: 0, discover: 0, other: 0 })
    const helpAgain = await counted(() => mextRemote(["help"], env))
    assert.deepEqual(helpAgain.result, help.result)
    assert.deepEqual(helpAgain.counts, { list: 0, help: 0, call: 0, discover: 0, other: 0 })
  })

  test("서버 변경: 새 명령어 = 캐시 miss 로 서버 help, 기존 명령어 결과 해시 불일치 = stale → 다음 실행 재조회", async () => {
    current = v1
    const env = { MEXT_CACHE_DIR: freshDir() }
    await mextRemote(["notes", "list"], env)
    current = v2
    const archive = await counted(() => mextRemote(["notes", "archive", "--id", "a", "--json"], env))
    assert.equal(archive.result.code, 0, archive.result.stderr)
    assert.deepEqual(json(archive.result.stdout), { archived: "a" })
    assert.deepEqual(archive.counts, { list: 0, help: 1, call: 1, discover: 0, other: 0 })
    assert.equal(json(readFileSync(cacheFile(env.MEXT_CACHE_DIR), "utf8")).stale, true)
    const next = await counted(() => mextRemote(["notes", "list", "--json"], env))
    assert.deepEqual(next.counts, { list: 1, help: 1, call: 1, discover: 1, other: 0 })
    const after = await counted(() => mextRemote(["notes", "list", "--json"], env))
    assert.deepEqual(after.counts, { list: 0, help: 0, call: 1, discover: 0, other: 0 })
    current = v1
  })

  test("캐시 위치 없음 (HOME · XDG_CACHE_HOME · MEXT_CACHE_DIR 없음) = 매 실행 tools/list + help (기존 동작)", async () => {
    current = v1
    for (let i = 0; i < 2; i++) {
      const run = await counted(() => mextRemote(["notes", "list"], {}))
      assert.deepEqual(run.counts, { list: 1, help: 1, call: 1, discover: 1, other: 0 })
    }
  })
})
