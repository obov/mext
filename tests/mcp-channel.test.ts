import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildProject, loadConfig } from "@obov/mext"

// mext.config.ts mcp: name · instructions · capabilities (모든 transport) · onConnect 서버 발신 알림 (stdio)

const MODERN = "2026-07-28"
const LEGACY = "2025-06-18"
const root = join(import.meta.dirname, "..")
const bin = join(root, "packages/mext/src/cli/bin.ts")
const fixture = join(import.meta.dirname, "fixtures/channel")
const META = { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} }

interface Message {
  id?: number
  method?: string
  params?: Record<string, unknown>
  result?: Record<string, any>
  error?: unknown
}

class Child {
  readonly proc: ChildProcessWithoutNullStreams
  readonly lines: string[] = []
  stderr = ""
  readonly exited: Promise<number | null>
  private buffer = ""

  constructor(cwd: string, args: string[], env: Record<string, string> = {}) {
    this.proc = spawn(process.execPath, [bin, ...args], { cwd, env: { ...process.env, ...env } })
    this.proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      this.buffer += chunk
      let i: number
      while ((i = this.buffer.indexOf("\n")) >= 0) {
        this.lines.push(this.buffer.slice(0, i))
        this.buffer = this.buffer.slice(i + 1)
      }
    })
    this.proc.stderr.setEncoding("utf8").on("data", (chunk: string) => (this.stderr += chunk))
    this.exited = new Promise((resolve) => this.proc.on("exit", (code) => resolve(code)))
  }

  messages(): Message[] {
    return this.lines.map((l) => JSON.parse(l) as Message)
  }

  async until<T>(check: () => T | undefined, what: string, ms = 15_000): Promise<T> {
    const deadline = Date.now() + ms
    for (;;) {
      const value = check()
      if (value !== undefined) return value
      if (this.proc.exitCode !== null || Date.now() > deadline) {
        throw new Error(`${this.proc.exitCode !== null ? "exited" : "timeout"} waiting for ${what}\nstdout:\n${this.lines.join("\n")}\nstderr:\n${this.stderr}`)
      }
      await new Promise((r) => setTimeout(r, 10))
    }
  }

  send(message: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
  }

  response(id: number): Promise<Message> {
    return this.until(() => this.messages().find((m) => m.id === id && ("result" in m || "error" in m)), `response ${id}`)
  }

  channel(): Promise<Message> {
    return this.until(() => this.messages().find((m) => m.method === "notifications/claude/channel"), "channel notification")
  }

  /** stdin EOF → 종료 코드 */
  async end(): Promise<number | null> {
    this.proc.stdin.end()
    const timer = setTimeout(() => this.proc.kill("SIGKILL"), 10_000)
    const code = await this.exited
    clearTimeout(timer)
    return code
  }
}

/** 클라이언트 발신 알림 → onNotification: permission_request 응답 · 해제 후 미수신 */
async function clientNotifications(child: Child, meta?: Record<string, unknown>): Promise<void> {
  const params = (p: Record<string, unknown>) => (meta ? { ...p, _meta: meta } : p)
  child.send({
    method: "notifications/claude/channel/permission_request",
    params: params({ request_id: "abcde", tool_name: "Bash", description: "list files", input_preview: "{}" }),
  })
  const verdict = await child.until(() => child.messages().find((m) => m.method === "notifications/claude/channel/permission"), "permission verdict")
  assert.equal(verdict.params!.request_id, "abcde")
  assert.equal(verdict.params!.behavior, "allow")
  child.send({ method: "notifications/test/once", params: params({}) })
  child.send({ method: "notifications/test/once", params: params({}) })
  child.send({ id: 90, method: "tools/call", params: params({ name: "execute", arguments: { command: "ping" } }) })
  await child.response(90)
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(child.messages().filter((m) => m.method === "notifications/test/seen").length, 1)
}

/**
 * Claude Code 순서: server/discover 시도 → -32601 (stdioEra legacy, claude/channel 선언 기본) →
 * initialize → 선언 확인 → initialized → 알림 → EOF 후 cleanup
 */
async function legacySession(cwd: string, args: string[]): Promise<void> {
  const child = new Child(cwd, args)
  try {
    child.send({ id: 0, method: "server/discover", params: { _meta: META } })
    const discover = await child.response(0)
    assert.equal((discover.error as { code?: number } | undefined)?.code, -32601, JSON.stringify(discover))
    child.send({ id: 1, method: "initialize", params: { protocolVersion: LEGACY, capabilities: {}, clientInfo: { name: "test", version: "0" } } })
    const init = await child.response(1)
    assert.equal(init.error, undefined, JSON.stringify(init))
    assert.deepEqual(init.result!.capabilities.experimental, { "claude/channel": {} })
    assert.deepEqual(init.result!.capabilities.tools, { listChanged: false })
    assert.equal(init.result!.instructions, "Events arrive as <channel> tags.")
    assert.equal(init.result!.serverInfo.name, "channel-fixture")
    // initialized 전에는 알림 없음
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(child.messages().some((m) => m.method === "notifications/claude/channel"), false)
    child.send({ method: "notifications/initialized" })
    const note = await child.channel()
    assert.deepEqual(note.params, { content: "hello", meta: { era: "legacy" } })
    child.send({ id: 2, method: "tools/call", params: { name: "execute", arguments: { command: "ping" } } })
    const call = await child.response(2)
    assert.deepEqual(call.result!.structuredContent, { pong: true })
    await clientNotifications(child)
    assert.equal(await child.end(), 0, child.stderr)
    assert.equal(child.stderr.match(/onConnect legacy/g)?.length, 1, child.stderr)
    assert.match(child.stderr, /cleanup done/)
  } finally {
    child.proc.kill("SIGKILL")
  }
}

describe("mcp 설정: mext dev --stdio", () => {
  test("claude/channel 선언 = 2025 전용: discover -32601 · initialize 선언 · initialized 후 서버 발신 알림 · EOF 후 cleanup 완료 뒤 종료", async () => {
    await legacySession(fixture, ["dev", "--stdio"])
  })

  test("stdioEra auto · 2026-07-28 클라이언트: server/discover 선언 · 연결 직후 알림 · cleanup", async () => {
    const child = new Child(fixture, ["dev", "--stdio"], { CHANNEL_ERA: "auto" })
    try {
      child.send({ id: 1, method: "server/discover", params: { _meta: META } })
      const discover = await child.response(1)
      assert.equal(discover.error, undefined, JSON.stringify(discover))
      assert.deepEqual(discover.result!.capabilities.experimental, { "claude/channel": {} })
      assert.equal(discover.result!.instructions, "Events arrive as <channel> tags.")
      const note = await child.channel()
      assert.deepEqual(note.params!.content, "hello")
      assert.deepEqual(note.params!.meta, { era: "modern" })
      child.send({ id: 2, method: "tools/call", params: { name: "execute", arguments: { command: "ping" }, _meta: META } })
      assert.deepEqual((await child.response(2)).result!.structuredContent, { pong: true })
      await clientNotifications(child, META)
      assert.equal(await child.end(), 0, child.stderr)
      assert.equal(child.stderr.match(/onConnect modern/g)?.length, 1, child.stderr)
      assert.match(child.stderr, /cleanup done/)
    } finally {
      child.proc.kill("SIGKILL")
    }
  })
})

describe("stdio 종료: SIGTERM", () => {
  test("mext dev --stdio: SIGTERM = cleanup 완료 후 exit 0", async () => {
    const child = new Child(fixture, ["dev", "--stdio"])
    try {
      child.send({ id: 1, method: "initialize", params: { protocolVersion: LEGACY, capabilities: {}, clientInfo: { name: "test", version: "0" } } })
      await child.response(1)
      child.send({ method: "notifications/initialized" })
      await child.channel()
      child.proc.kill("SIGTERM")
      const timer = setTimeout(() => child.proc.kill("SIGKILL"), 10_000)
      const code = await child.exited
      clearTimeout(timer)
      assert.equal(code, 0, child.stderr)
      assert.match(child.stderr, /cleanup done/)
    } finally {
      child.proc.kill("SIGKILL")
    }
  })
})

describe("mcp 설정: mext build → mext start", () => {
  let tmp: string
  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "mext-channel-"))
    symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
    await buildProject({ cwd: fixture, outDir: join(tmp, ".mext") })
  })
  after(() => rmSync(tmp, { recursive: true, force: true }))

  test("start --stdio = dev --stdio (.mext/config.js 의 mcp)", async () => {
    await legacySession(tmp, ["start", "--stdio"])
  })

  test("start HTTP: name · instructions · capabilities 선언, onConnect 미호출", async () => {
    const child = new Child(tmp, ["start", "--port", "0"])
    try {
      const url = await child.until(() => /listening on (http:\/\/\S+)/.exec(child.stderr)?.[1], "listening URL")
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": MODERN, "Mcp-Method": "server/discover" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: META } }),
      })
      assert.equal(res.status, 200, await res.clone().text())
      const body = (await res.json()) as Message
      assert.deepEqual(body.result!.capabilities.experimental, { "claude/channel": {} })
      assert.equal(body.result!.instructions, "Events arrive as <channel> tags.")
      assert.doesNotMatch(child.stderr, /onConnect/)
    } finally {
      child.proc.kill("SIGTERM")
      await child.exited
    }
  })
})

describe("mcp 설정 검증 (loadConfig)", () => {
  let tmp: string
  before(() => {
    tmp = mkdtempSync(join(tmpdir(), "mext-mcpconfig-"))
  })
  after(() => rmSync(tmp, { recursive: true, force: true }))

  const cases: [string, string, RegExp][] = [
    ["unknown key", `{ mcp: { nme: "x" } }`, /unknown mcp key: nme/],
    ["capabilities 의 experimental 외 키", `{ mcp: { capabilities: { tools: {} } } }`, /supports only experimental \(got tools\)/],
    ["experimental 값", `{ mcp: { capabilities: { experimental: { "claude/channel": true } } } }`, /experimental\["claude\/channel"\] must be an object/],
    ["onConnect", `{ mcp: { onConnect: "x" } }`, /mcp.onConnect must be a function/],
    ["name", `{ mcp: { name: "" } }`, /mcp.name must be a non-empty string/],
    ["stdioEra", `{ mcp: { stdioEra: "modern" } }`, /mcp.stdioEra must be "auto" or "legacy"/],
  ]
  for (const [name, config, error] of cases) {
    test(name, async () => {
      const dir = join(tmp, name.replace(/\W+/g, "-"))
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "mext.config.ts"), `export default ${config}\n`)
      await assert.rejects(loadConfig(dir), error)
    })
  }
})
