import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { pathToFileURL } from "node:url"
import { createMcpFetchHandler, loadRegistry, loadRoutes, runCli, type MextConfig } from "@obov/mext"
import { envelope } from "./support/boundary.ts"

// mext serve (spec §10): 빌드 없이 소스로 운영 서버. 감시 · 잠금 · 타입 생성 없음. 포트 · secret 경고 = mext start

const root = join(import.meta.dirname, "..")

let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-serve-"))
  symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
})
after(() => rmSync(tmp, { recursive: true, force: true }))

const FILES: Record<string, string> = {
  "package.json": `${JSON.stringify({ name: "serve-fixture", private: true, type: "module" })}\n`,
  "mext.config.ts": `import type { MextConfig } from "@obov/mext"

export default {
  types: true,
  auth: ({ authorization }) =>
    authorization === "Bearer admin"
      ? { id: "user_admin", kind: "token", scopes: ["*"] }
      : { id: "anonymous", kind: "anonymous", scopes: [] },
} satisfies MextConfig
`,
  "commands/ping.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Ping",
  input: z.object({}),
  readOnly: true,
  execute: (_input, ctx) => ({ pong: "v1", principal: ctx.principal.id }),
})
`,
  "commands/users/rename.ts": `import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Rename",
  input: z.object({ id: z.string(), name: z.string() }),
  execute: ({ id, name }, ctx) => ({ id, name, by: ctx.principal.id }),
})
`,
  "routes/hello.ts": "export const GET = () => new Response('hello from route')\n",
}

function writeProject(name: string, files: Record<string, string>): string {
  const dir = join(tmp, name)
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  return dir
}

interface Serving {
  url: string
  stderr: () => string
  stop: () => Promise<number>
}

/** runCli(["serve", ...]) 를 띄우고 listening 줄까지 기다린다 */
async function serve(cwd: string, argv: string[] = ["--port", "0"], env: Record<string, string> = {}): Promise<Serving> {
  const controller = new AbortController()
  let stderr = ""
  let listening!: (url: string) => void
  const ready = new Promise<string>((resolve) => (listening = resolve))
  const exited = runCli(["serve", ...argv], {
    cwd,
    env,
    isTTY: false,
    signal: controller.signal,
    stdin: Readable.from([]),
    stdout: { write: () => true },
    stderr: {
      write(chunk: string) {
        stderr += chunk
        const url = /listening on (\S+)/.exec(stderr)?.[1]
        if (url) listening(url)
        return true
      },
    },
  })
  const url = await Promise.race([ready, exited.then((code) => assert.fail(`mext serve exited ${code}\n${stderr}`))])
  return {
    url,
    stderr: () => stderr,
    stop: async () => {
      controller.abort()
      return exited
    },
  }
}

async function mext(argv: string[], cwd: string, env: Record<string, string> = {}) {
  let stdout = ""
  let stderr = ""
  const code = await runCli(argv, {
    cwd,
    env,
    isTTY: false,
    stdin: Readable.from([]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  })
  return { code, stdout, stderr }
}

function toolsCall(url: string, command: string, args: Record<string, unknown>, token?: string): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "execute",
      "Mcp-Param-Command": command,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: { command, args }, _meta: envelope() } }),
  })
}

async function structured(response: Response): Promise<unknown> {
  const body = (await response.json()) as { result: { structuredContent: unknown } }
  return body.result.structuredContent
}

describe("mext serve (HTTP)", () => {
  test("소스 그대로 실행 = mext dev 구성과 같은 응답 (명령어 · auth · route). .mext/ · 잠금 · mext.gen.ts 없음 · 감시 없음", async () => {
    const dir = writeProject("http", FILES)
    const served = await serve(dir)
    try {
      // 기준 = mext dev 의 서버 자식과 같은 구성 (소스 config · loadRegistry · loadRoutes)
      const config = ((await import(pathToFileURL(join(dir, "mext.config.ts")).href)) as { default: MextConfig }).default
      const dev = createMcpFetchHandler({
        registry: await loadRegistry(join(dir, "commands")),
        routes: await loadRoutes(join(dir, "routes")),
        ...(config.auth ? { auth: config.auth } : {}),
      })
      try {
        for (const [command, args, token] of [
          ["ping", {}, undefined],
          ["ping", {}, "admin"],
          ["users.rename", { id: "u1", name: "Ada" }, "admin"],
          ["users.rename", { id: "u1", name: "Ada" }, undefined],
        ] as const) {
          const got = await structured(await fetch(toolsCall(served.url, command, args, token)))
          assert.deepEqual(got, await structured(await dev.fetch(toolsCall("http://mext.test/mcp", command, args, token))), `${command} ${token}`)
        }
      } finally {
        await dev.close()
      }
      assert.deepEqual(await structured(await fetch(toolsCall(served.url, "users.rename", { id: "u1", name: "Ada" }, "admin"))), {
        id: "u1",
        name: "Ada",
        by: "user_admin",
      })
      assert.equal(await (await fetch(new URL("/hello", served.url))).text(), "hello from route")

      // 감시 없음: 파일을 바꿔도 같은 응답
      writeFileSync(join(dir, "commands/ping.ts"), FILES["commands/ping.ts"]!.replace('"v1"', '"v2"'))
      await new Promise((resolve) => setTimeout(resolve, 300))
      assert.deepEqual(await structured(await fetch(toolsCall(served.url, "ping", {}))), { pong: "v1", principal: "anonymous" })
      assert.equal(existsSync(join(dir, ".mext")), false)
      assert.equal(existsSync(join(dir, "mext.gen.ts")), false)
      assert.match(served.stderr(), /listening on http:\/\/127\.0\.0\.1:\d+\/mcp \(source, no file watching\)/)
    } finally {
      assert.equal(await served.stop(), 0)
    }
    // 종료 = 포트 해제
    await assert.rejects(fetch(toolsCall(served.url, "ping", {})))
  })

  test("포트 = --port > PORT > server.port. secret 없음 = 경고 (mext start 와 같은 줄), 있으면 없음", async () => {
    const dir = writeProject("ports", FILES)
    const viaEnv = await serve(dir, [], { PORT: "0" })
    try {
      assert.notEqual(new URL(viaEnv.url).port, "3100")
      assert.match(viaEnv.stderr(), /^warning: no secret \(mext\.config\.ts secret or MEXT_SECRET\)/m)
    } finally {
      assert.equal(await viaEnv.stop(), 0)
    }
    const flag = await serve(dir, ["--port", "0"], { PORT: "1", MEXT_SECRET: "s".repeat(32) })
    try {
      assert.doesNotMatch(flag.stderr(), /warning: no secret/)
    } finally {
      assert.equal(await flag.stop(), 0)
    }
    const badPort = await mext(["serve"], dir, { PORT: "abc" })
    assert.deepEqual([badPort.code, /PORT must be an integer/.test(badPort.stderr)], [1, true])
  })

  test("로드 오류 = exit 1 + 오류 출력. 잘못된 인자 = exit 2. --help", async () => {
    const broken = writeProject("broken", { ...FILES, "commands/Bad.ts": FILES["commands/ping.ts"]! })
    const failed = await mext(["serve", "--port", "0"], broken)
    assert.equal(failed.code, 1)
    assert.match(failed.stderr, /INVALID_SEGMENT/)
    const usage = await mext(["serve", "--nope"], broken)
    assert.equal(usage.code, 2)
    assert.match(usage.stderr, /unknown flag --nope/)
    assert.equal((await mext(["serve", "--stdio", "--port", "1"], broken)).code, 2)
    const help = await mext(["serve", "--help"], broken)
    assert.equal(help.code, 0)
    assert.match(help.stdout, /mext serve --stdio/)
    assert.match(help.stdout, /mext start\s+build output/)
    assert.match((await mext(["help"], broken)).stdout, /serve\s+Production MCP server from source/)
  })

  test("mext dev 잠금이 있어도 시작 (잠금을 보지도 쓰지도 않는다)", async () => {
    const dir = writeProject("locked", FILES)
    const lock = join(dir, ".mext/dev/lock")
    mkdirSync(dirname(lock), { recursive: true })
    const content = JSON.stringify({ pid: process.pid, url: "http://127.0.0.1:1/mcp", startedAt: new Date().toISOString(), auditToken: "x" })
    writeFileSync(lock, content)
    const served = await serve(dir)
    try {
      assert.deepEqual(await structured(await fetch(toolsCall(served.url, "ping", {}))), { pong: "v1", principal: "anonymous" })
    } finally {
      assert.equal(await served.stop(), 0)
    }
    assert.equal((await import("node:fs")).readFileSync(lock, "utf8"), content)
  })
})

describe("mext serve --stdio", () => {
  test("mext dev --stdio 와 같은 응답. stdout = MCP 메시지만, stdin EOF = exit 0", async () => {
    const dir = writeProject("stdio", FILES)
    const exchange = async (sub: "serve" | "dev") => {
      const stdin = new PassThrough()
      let stdout = ""
      const exited = runCli([sub, "--stdio"], {
        cwd: dir,
        env: {},
        isTTY: false,
        stdin,
        stdout: { write: (s: string) => (stdout += s) },
        stderr: { write: () => true },
      })
      stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: { command: "ping", args: {} }, _meta: envelope() } })}\n`,
      )
      for (let i = 0; i < 500 && !stdout.includes(`"id":1`); i++) await new Promise((resolve) => setTimeout(resolve, 10))
      stdin.end()
      const code = await exited
      const lines = stdout.trim().split("\n").map((l) => JSON.parse(l) as { id?: number; result?: { structuredContent: unknown } })
      return { code, result: lines.find((l) => l.id === 1)?.result?.structuredContent }
    }
    const served = await exchange("serve")
    const { pong, principal } = served.result as { pong: string; principal: string }
    assert.deepEqual([served.code, pong], [0, "v1"])
    assert.match(principal, /^local:/)
    assert.deepEqual(served, await exchange("dev"))
  })
})
