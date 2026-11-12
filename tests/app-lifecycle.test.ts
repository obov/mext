import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { buildProject, runCli } from "@obov/mext"
import { createFetchHandler, startFromBuild } from "@obov/mext/start"
import { envelope } from "./support/boundary.ts"

// app 시작 · 종료 hook (spec §10): onStart · onClose 가 있으면 app 을 시작 시 만들고 요청 전 onStart, 서버 정리 후 onClose

const root = join(import.meta.dirname, "..")
const bin = join(root, "packages/mext/src/cli/bin.ts")

let tmp: string
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "mext-lifecycle-"))
  symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir")
})
after(() => rmSync(tmp, { recursive: true, force: true }))

/** 기본 hook: 이벤트를 log 파일에 한 줄씩. app id = <pid>-<순번> */
const HOOKS = `
  onStart: async (app: any, info: any) => log(\`start \${app.id} \${info.transport}\`),
  onClose: async (app: any, info: any) => log(\`close \${app.id} \${info.transport}\`),`

function project(name: string, hooks: string = HOOKS): { dir: string; events: () => string[] } {
  const dir = join(tmp, name)
  const log = join(dir, "events.log")
  const files: Record<string, string> = {
    "package.json": `${JSON.stringify({ name, private: true, type: "module", dependencies: { "@obov/mext": "*", zod: "*" } })}\n`,
    "mext.config.ts": [
      'import { appendFileSync } from "node:fs"',
      `const log = (line: string) => appendFileSync(${JSON.stringify(log)}, \`\${line}\\n\`)`,
      "let n = 0",
      "export default {",
      "  app: () => {",
      "    const id = `${process.pid}-${++n}`",
      "    log(`app ${id}`)",
      "    return { id }",
      `  },${hooks}`,
      "}",
      "",
    ].join("\n"),
    "commands/who.ts": [
      'import { z } from "zod"',
      'import { defineCommand } from "@obov/mext"',
      'export default defineCommand({ description: "Who", input: z.object({}), readOnly: true, execute: (_i, ctx) => ({ id: (ctx.app as any).id }) })',
      "",
    ].join("\n"),
    "commands/fail.ts": [
      'import { z } from "zod"',
      'import { defineCommand } from "@obov/mext"',
      'export default defineCommand({ description: "Fail", input: z.object({}), readOnly: true, execute: () => { throw new Error("boom") } })',
      "",
    ].join("\n"),
  }
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  return { dir, events: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) }
}

function who(url: string): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "execute",
      "Mcp-Param-Command": "who",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: { command: "who", args: {} }, _meta: envelope() } }),
  })
}

async function whoId(response: Response): Promise<string> {
  const body = (await response.json()) as { result: { structuredContent: { id: string } } }
  return body.result.structuredContent.id
}

/** runCli(["serve", ...]) 를 띄우고 listening 줄까지 기다린다 */
async function serve(cwd: string) {
  const controller = new AbortController()
  let stderr = ""
  let listening!: (url: string) => void
  const ready = new Promise<string>((resolve) => (listening = resolve))
  const exited = runCli(["serve", "--port", "0"], {
    cwd,
    env: {},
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
  const url = await Promise.race([ready, exited.then((code) => `exited ${code}`)])
  return { url, exited, stderr: () => stderr, stop: () => (controller.abort(), exited) }
}

async function run(argv: string[], cwd: string) {
  let stdout = ""
  let stderr = ""
  const code = await runCli(argv, {
    cwd,
    env: {},
    isTTY: false,
    stdin: Readable.from([]),
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  })
  return { code, stdout, stderr }
}

describe("mext serve", () => {
  test("HTTP: app() → onStart 가 listen 전, ctx.app = 그 인스턴스, 종료 = 서버 close 후 onClose 1회 · exit 0", async () => {
    const p = project("serve-http")
    const s = await serve(p.dir)
    const [created] = p.events()
    const id = created!.split(" ")[1]!
    assert.deepEqual(p.events(), [`app ${id}`, `start ${id} http`])
    assert.equal(await whoId(await fetch(who(s.url))), id)
    assert.equal(await whoId(await fetch(who(s.url))), id)
    assert.equal(await s.stop(), 0)
    assert.deepEqual(p.events(), [`app ${id}`, `start ${id} http`, `close ${id} http`])
  })

  test("hook 없음 = 지금 동작 (app 은 첫 요청에서)", async () => {
    const p = project("serve-nohook", "")
    const s = await serve(p.dir)
    assert.deepEqual(p.events(), [])
    const id = await whoId(await fetch(who(s.url)))
    assert.deepEqual(p.events(), [`app ${id}`])
    assert.equal(await s.stop(), 0)
  })

  test("onStart 예외 = 시작 실패 (exit 1 · stderr), onClose 없음. onClose 예외 = stderr 보고 · exit 0", async () => {
    const failing = project("serve-start-fail", `
  onStart: () => { throw new Error("migrate failed") },
  onClose: (app: any) => log(\`close \${app.id}\`),`)
    const s = await serve(failing.dir)
    assert.equal(s.url, "exited 1")
    assert.match(s.stderr(), /migrate failed/)
    assert.equal(failing.events().filter((e) => e.startsWith("close")).length, 0)

    const closing = project("serve-close-fail", `
  onClose: () => { throw new Error("drain failed") },`)
    const c = await serve(closing.dir)
    assert.equal(await c.stop(), 0)
    assert.match(c.stderr(), /drain failed/)
  })

  test("--stdio: stdin 읽기 전 onStart, stdin EOF 후 onClose (transport stdio)", async () => {
    const p = project("serve-stdio")
    const stdin = new PassThrough()
    let stdout = ""
    const exited = runCli(["serve", "--stdio"], { cwd: p.dir, env: {}, isTTY: false, stdin, stdout: { write: (s: string) => (stdout += s) }, stderr: { write: () => true } })
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: { command: "who", args: {} }, _meta: envelope() } })}\n`)
    for (let i = 0; i < 500 && !stdout.includes(`"id":1`); i++) await new Promise((r) => setTimeout(r, 10))
    const id = p.events()[0]!.split(" ")[1]!
    assert.deepEqual(p.events(), [`app ${id}`, `start ${id} stdio`])
    assert.match(stdout, new RegExp(`"id":"${id}"`))
    stdin.end()
    assert.equal(await exited, 0)
    assert.deepEqual(p.events(), [`app ${id}`, `start ${id} stdio`, `close ${id} stdio`])
  })
})

describe("mext start · handler.js", () => {
  test("mext start (HTTP): listen 전 onStart, 종료 후 onClose", async () => {
    const p = project("start-http")
    await buildProject({ cwd: p.dir })
    const controller = new AbortController()
    let stderr = ""
    let listening!: (url: string) => void
    const ready = new Promise<string>((resolve) => (listening = resolve))
    const exited = startFromBuild(join(p.dir, ".mext"), {
      argv: ["--port", "0"],
      env: {},
      signal: controller.signal,
      stderr: {
        write(chunk: string) {
          stderr += chunk
          const url = /listening on (\S+)/.exec(stderr)?.[1]
          if (url) listening(url)
          return true
        },
      },
    })
    const url = await Promise.race([ready, exited.then((code) => assert.fail(`exited ${code}\n${stderr}`))])
    const id = p.events()[0]!.split(" ")[1]!
    assert.deepEqual(p.events(), [`app ${id}`, `start ${id} http`])
    assert.equal(await whoId(await fetch(who(url))), id)
    controller.abort()
    assert.equal(await exited, 0)
    assert.deepEqual(p.events(), [`app ${id}`, `start ${id} http`, `close ${id} http`])
  })

  test("handler.js: 첫 요청의 초기화에서 onStart. 실패 = 500, 다음 요청에서 재시도 (app 새로 생성)", async () => {
    const p = project("handler", `
  onStart: async (app: any) => {
    log(\`start \${app.id}\`)
    if (n === 1) throw new Error("not ready")
  },`)
    await buildProject({ cwd: p.dir })
    const handler = createFetchHandler(join(p.dir, ".mext"))
    assert.deepEqual(p.events(), [])
    const failed = await handler.fetch(who("http://127.0.0.1/mcp"))
    assert.equal(failed.status, 500)
    assert.match(await failed.text(), /not ready/)
    const ok = await handler.fetch(who("http://127.0.0.1/mcp"))
    const id = await whoId(ok)
    assert.equal(id, `${process.pid}-2`)
    assert.equal(await whoId(await handler.fetch(who("http://127.0.0.1/mcp"))), id)
    assert.deepEqual(p.events(), [`app ${process.pid}-1`, `start ${process.pid}-1`, `app ${id}`, `start ${id}`])
  })
})

describe("mext run", () => {
  test("실행마다 app() → onStart → 핸들러 → onClose (실패 포함, transport local). help = hook 없음", async () => {
    const p = project("run")
    const ok = await run(["run", "who", "--json"], p.dir)
    assert.equal(ok.code, 0)
    const id = (JSON.parse(ok.stdout) as { id: string }).id
    assert.deepEqual(p.events(), [`app ${id}`, `start ${id} local`, `close ${id} local`])

    const failed = await run(["run", "fail"], p.dir)
    assert.equal(failed.code, 1)
    assert.deepEqual(p.events().slice(3).map((e) => e.split(" ")[0]), ["app", "start", "close"])

    const help = await run(["run", "help"], p.dir)
    assert.equal(help.code, 0)
    assert.equal(p.events().length, 6)
  })

  test("onStart 예외 = 실행 오류 (exit 1), onClose 5초 초과 = stderr 보고 후 반환 (exit 불변)", async () => {
    const failing = project("run-start-fail", `
  onStart: () => { throw new Error("no db") },`)
    const r = await run(["run", "who"], failing.dir)
    assert.equal(r.code, 1)
    assert.match(r.stderr, /no db/)

    const hanging = project("run-close-hang", `
  onClose: () => new Promise(() => {}),`)
    const started = Date.now()
    const h = await run(["run", "who", "--json"], hanging.dir)
    assert.equal(h.code, 0)
    assert.match(h.stderr, /onClose did not finish within 5000ms/)
    assert.ok(Date.now() - started >= 4_900)
  })

  test("형식 검사: onStart · onClose = 함수, 그 외 = 설정 오류", async () => {
    const bad = project("run-bad-hook", `
  onClose: "later",`)
    const r = await run(["run", "who"], bad.dir)
    assert.equal(r.code, 1)
    assert.match(r.stderr, /onClose must be a function/)
  })
})

describe("mext dev", () => {
  test("자식마다 ready 전 onStart. 교체 = 새 자식 onStart 후 이전 자식 onClose, dev 종료 = onClose", async () => {
    const p = project("dev")
    const child = spawn(process.execPath, [...process.execArgv.filter((a) => !a.startsWith("--test")), bin, "dev", "--port", "0"], { cwd: p.dir })
    let stderr = ""
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c))
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)))
    const until = async (check: () => boolean, what: string): Promise<void> => {
      for (let i = 0; i < 1_500 && !check(); i++) await new Promise((r) => setTimeout(r, 10))
      if (!check()) assert.fail(`timeout waiting for ${what}\n${stderr}\n${p.events().join("\n")}`)
    }
    try {
      await until(() => stderr.includes("mext dev: ready"), "ready")
      const url = /listening on (\S+)/.exec(stderr)![1]!
      const first = p.events()[0]!.split(" ")[1]!
      assert.deepEqual(p.events(), [`app ${first}`, `start ${first} http`])
      assert.equal(await whoId(await fetch(who(url))), first)

      writeFileSync(join(p.dir, "commands/who.ts"), `${readFileSync(join(p.dir, "commands/who.ts"), "utf8")}// changed\n`)
      await until(() => p.events().includes(`close ${first} http`), "previous child onClose")
      const events = p.events()
      const second = events.find((e) => e.startsWith("start ") && !e.includes(first))!.split(" ")[1]!
      assert.ok(events.indexOf(`start ${second} http`) < events.indexOf(`close ${first} http`), events.join("\n"))
      assert.equal(await whoId(await fetch(who(url))), second)

      child.kill("SIGINT")
      await exited
      await until(() => p.events().includes(`close ${second} http`), "dev shutdown onClose")
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    }
  })
})
