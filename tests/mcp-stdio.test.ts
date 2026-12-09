import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { join } from "node:path"
import { runCli } from "@obov/mext"

const VERSION = "2026-07-28"
const bin = join(import.meta.dirname, "../packages/mext/src/cli/bin.ts")
const fixture = join(import.meta.dirname, "fixtures/stdio")

const META = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
}

interface CallResult {
  content: { type: string; text: string }[]
  structuredContent?: unknown
  isError?: boolean
}

interface RpcMessage {
  jsonrpc: string
  id?: number
  result?: unknown
  error?: unknown
}

/** mext 자식 프로세스: stdout 줄 · stderr 텍스트 수집 */
class Child {
  readonly proc: ChildProcessWithoutNullStreams
  readonly lines: string[] = []
  stderr = ""
  readonly exited: Promise<number | null>
  private buffer = ""
  private waiters: (() => void)[] = []

  constructor(args: string[]) {
    this.proc = spawn(process.execPath, [bin, ...args], { cwd: fixture })
    this.proc.stdout.setEncoding("utf8")
    this.proc.stderr.setEncoding("utf8")
    this.proc.stdout.on("data", (chunk: string) => {
      this.buffer += chunk
      let i: number
      while ((i = this.buffer.indexOf("\n")) >= 0) {
        this.lines.push(this.buffer.slice(0, i))
        this.buffer = this.buffer.slice(i + 1)
      }
      this.notify()
    })
    this.proc.stderr.on("data", (chunk: string) => {
      this.stderr += chunk
      this.notify()
    })
    this.exited = new Promise((resolve) => this.proc.on("exit", (code) => resolve(code)))
  }

  private notify(): void {
    for (const w of this.waiters.splice(0)) w()
  }

  /** 조건이 참이 될 때까지 대기 (stdout · stderr 수신마다 재검사) */
  async until<T>(check: () => T | undefined, what: string, ms = 10_000): Promise<T> {
    const deadline = Date.now() + ms
    for (;;) {
      const value = check()
      if (value !== undefined) return value
      const left = deadline - Date.now()
      if (left <= 0) throw new Error(`timeout waiting for ${what}\nstdout:\n${this.lines.join("\n")}\nstderr:\n${this.stderr}`)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left)
        this.waiters.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
  }

  send(message: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
  }

  messages(): RpcMessage[] {
    return this.lines.map((l) => JSON.parse(l) as RpcMessage)
  }

  async response(id: number): Promise<RpcMessage> {
    return this.until(() => this.messages().find((m) => m.id === id && ("result" in m || "error" in m)), `response ${id}`)
  }

  async kill(): Promise<void> {
    if (this.proc.exitCode === null && this.proc.signalCode === null) this.proc.kill("SIGKILL")
    await this.exited
  }
}

function stdio(): Child {
  return new Child(["dev", "--stdio"])
}

async function callStdio(child: Child, id: number, command: string, args: Record<string, unknown> = {}) {
  child.send({ id, method: "tools/call", params: { name: "execute", arguments: { command, args }, _meta: META } })
  const res = await child.response(id)
  assert.equal(res.error, undefined, JSON.stringify(res))
  return res.result as CallResult
}

async function callHttp(url: string, command: string, args: Record<string, unknown>) {
  const res = await fetch(url, {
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
      params: { name: "execute", arguments: { command, args }, _meta: META },
    }),
  })
  assert.equal(res.status, 200, await res.clone().text())
  return ((await res.json()) as { result: CallResult }).result
}

describe("mext dev --stdio", () => {
  test("tools/call 결과 = HTTP (mext dev) 결과", async () => {
    const child = stdio()
    const http = new Child(["dev", "--port", "0"])
    try {
      const url = await http.until(() => /listening on (\S+)/.exec(http.stderr)?.[1], "HTTP url")
      const args = { text: "hey", times: 2 }
      const viaStdio = await callStdio(child, 1, "echo", args)
      const viaHttp = await callHttp(url, "echo", args)
      // mext.config.ts oauth = 보호 자원 메타데이터
      const prm = (await (await fetch(new URL("/.well-known/oauth-protected-resource/mcp", url))).json()) as Record<string, unknown>
      assert.deepEqual(prm.authorization_servers, ["https://auth.example.com"])
      assert.deepEqual(viaStdio.structuredContent, { echoed: "hey hey", greeting: "hi" })
      assert.deepEqual(viaStdio, viaHttp)

      // 핸들러 예외 code = CLI 와 같은 EXECUTION_ERROR
      const failStdio = await callStdio(child, 2, "fail")
      assert.equal(failStdio.isError, true)
      assert.deepEqual(failStdio.structuredContent, { error: { code: "EXECUTION_ERROR", message: "boom" } })
      assert.deepEqual(failStdio, await callHttp(url, "fail", {}))

      // SIGINT = HTTP 서버 종료
      http.proc.kill("SIGINT")
      assert.equal(await http.exited, 0)
    } finally {
      await child.kill()
      await http.kill()
    }
  })

  test("주체 = 로컬 (mext.config.ts localPrincipal)", async () => {
    const child = stdio()
    try {
      const result = await callStdio(child, 1, "whoami")
      assert.deepEqual(result.structuredContent, { id: "local:tester", kind: "local", scopes: ["*"] })
    } finally {
      await child.kill()
    }
  })

  test("stdout = MCP JSON-RPC 줄만. 핸들러 · 모듈 · app() 의 stdout 출력은 stderr", async () => {
    const child = stdio()
    try {
      await callStdio(child, 1, "echo", { text: "a" })
      await callStdio(child, 2, "echo", { text: "b" })
      assert.equal(child.lines.length, 2)
      for (const line of child.lines) {
        const message = JSON.parse(line) as RpcMessage
        assert.equal(message.jsonrpc, "2.0")
      }
      for (const noise of [
        "echo module loaded",
        "app() stdout noise",
        "console.log from handler",
        "console.info from handler",
        "process.stdout.write from handler",
      ]) {
        assert.ok(child.stderr.includes(noise), `stderr 에 ${noise}`)
        assert.ok(!child.lines.some((l) => l.includes(noise)), `stdout 에 ${noise} 없음`)
      }
    } finally {
      await child.kill()
    }
  })

  test("notifications/cancelled → ctx.signal abort", async () => {
    const child = stdio()
    try {
      child.send({ id: 7, method: "tools/call", params: { name: "execute", arguments: { command: "wait" }, _meta: META } })
      await child.until(() => (child.stderr.includes("wait:started") ? true : undefined), "handler start")
      child.send({ method: "notifications/cancelled", params: { requestId: 7, reason: "test", _meta: META } })
      await child.until(() => (child.stderr.includes("wait:aborted") ? true : undefined), "signal abort")
      assert.match(child.stderr, /wait:aborted:cancelled/)
      // 연결은 계속 사용 가능
      const result = await callStdio(child, 8, "echo", { text: "after" })
      assert.deepEqual(result.structuredContent, { echoed: "after", greeting: "hi" })
    } finally {
      await child.kill()
    }
  })

  test("stdin EOF = 진행 중 요청이 응답을 쓴 뒤 exit 0 (파이프로 한 번 호출)", async () => {
    const child = stdio()
    try {
      child.send({ id: 1, method: "tools/call", params: { name: "execute", arguments: { command: "wait", args: { ms: 300 } }, _meta: META } })
      child.send({ id: 2, method: "tools/call", params: { name: "execute", arguments: { command: "echo", args: { text: "x" } }, _meta: META } })
      child.proc.stdin.end()
      assert.equal(await child.exited, 0, child.stderr)
      const one = child.messages().find((m) => m.id === 1)?.result as CallResult | undefined
      assert.deepEqual(one?.structuredContent, { waited: true })
      assert.ok(child.messages().some((m) => m.id === 2 && "result" in m))
      assert.doesNotMatch(child.stderr, /wait:aborted/)
    } finally {
      await child.kill()
    }
  })

  test("stdin EOF 뒤 5초 안에 끝나지 않음 = abort · stderr 1줄 · exit 1. cancelled 된 요청은 기다리지 않는다", async () => {
    const slow = stdio()
    try {
      slow.send({ id: 1, method: "tools/call", params: { name: "execute", arguments: { command: "wait" }, _meta: META } })
      await slow.until(() => (slow.stderr.includes("wait:started") ? true : undefined), "handler start")
      const started = Date.now()
      slow.proc.stdin.end()
      assert.equal(await slow.exited, 1)
      const took = Date.now() - started
      assert.ok(took >= 4_500 && took < 9_000, `${took}ms`)
      assert.match(slow.stderr, /stdin closed with 1 request still running; aborted after 5000ms/)
      assert.match(slow.stderr, /wait:aborted:shutdown/)
      assert.equal(slow.messages().find((m) => m.id === 1), undefined)
    } finally {
      await slow.kill()
    }

    const cancelled = stdio()
    try {
      cancelled.send({ id: 3, method: "tools/call", params: { name: "execute", arguments: { command: "wait" }, _meta: META } })
      await cancelled.until(() => (cancelled.stderr.includes("wait:started") ? true : undefined), "handler start")
      cancelled.send({ method: "notifications/cancelled", params: { requestId: 3, reason: "test", _meta: META } })
      const started = Date.now()
      cancelled.proc.stdin.end()
      assert.equal(await cancelled.exited, 0, cancelled.stderr)
      assert.ok(Date.now() - started < 3_000, "cancelled = 기다리지 않음")
    } finally {
      await cancelled.kill()
    }
  })

  test("SIGTERM = 진행 중 요청을 기다리지 않고 exit 0", async () => {
    const child = stdio()
    try {
      child.send({ id: 1, method: "tools/call", params: { name: "execute", arguments: { command: "wait" }, _meta: META } })
      await child.until(() => (child.stderr.includes("wait:started") ? true : undefined), "handler start")
      const started = Date.now()
      child.proc.kill("SIGTERM")
      assert.equal(await child.exited, 0, child.stderr)
      assert.ok(Date.now() - started < 3_000, "SIGTERM = 즉시")
      assert.match(child.stderr, /wait:aborted:shutdown/)
    } finally {
      await child.kill()
    }
  })
})

function capture() {
  const out = { stdout: "", stderr: "" }
  const io = {
    stdout: { write: (s: string) => (out.stdout += s) },
    stderr: { write: (s: string) => (out.stderr += s) },
    cwd: fixture,
    isTTY: false,
    env: {},
  }
  return { out, io }
}

describe("mext mcp install CLI", () => {
  test("mext mcp install = claude mcp add 안내 (설정 파일은 쓰지 않음)", async () => {
    const { out, io } = capture()
    assert.equal(await runCli(["mcp", "install"], io), 0)
    assert.match(out.stdout, /claude mcp add --transport http mext http:\/\/127\.0\.0\.1:3100\/mcp/)
    assert.ok(out.stdout.includes(`claude mcp add mext -- ${process.versions.bun === undefined ? "npx" : "bunx"} mext dev --stdio`), out.stdout)

    const custom = capture()
    assert.equal(await runCli(["mcp", "install", "--name", "acme", "--url=https://acme.example.com/mcp"], custom.io), 0)
    assert.match(custom.out.stdout, /claude mcp add --transport http acme https:\/\/acme\.example\.com\/mcp/)
  })

  test("help · 사용법 오류", async () => {
    const root = capture()
    assert.equal(await runCli(["help"], root.io), 0)
    assert.match(root.out.stdout, /^ {2}mcp {2,}/m)

    const help = capture()
    assert.equal(await runCli(["mcp", "--help"], help.io), 0)
    assert.match(help.out.stdout, /mext mcp install/)
    assert.match(help.out.stdout, /mext dev/)

    for (const argv of [["mcp", "install", "--bogus"], ["mcp", "install", "--name"], ["mcp", "install", "extra"], ["mcp", "extra"]]) {
      const bad = capture()
      assert.equal(await runCli(argv, bad.io), 2, argv.join(" "))
      assert.match(bad.out.stderr, /^error: /)
    }
  })
})
