import { after, before, beforeEach, describe, test } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { Readable } from "node:stream"
import { loadRegistry, runCli, startMcpHttpServer, unauthenticated, type CliIo, type McpHttpServer, type Principal, type ToolExposure } from "@obov/mext"
import { createClient } from "@obov/mext/client"
import { state } from "./fixtures/approval/state.ts"

// 승인 (spec §4 승인 '원격 CLI'): mext run --url (고객 CLI 와 같은 runner) 과 타입 client 가 실제 승인 서버를 통과하는 방법.
// 서버 = fixtures/approval 의 명령어 (publish = 항상 승인 · update = force 일 때만) + web 표면 = client 방식, 그 외 = ask

const FIXTURE = join(import.meta.dirname, "fixtures/approval")

const TOKENS: Record<string, Principal> = {
  // 사람 · web 표면 (client 방식: 요청의 확인 표시)
  web: { id: "user_1", kind: "token", scopes: ["*"], surface: "web", actor: { kind: "human", id: "user_1" } },
  // 에이전트 (어느 방식이든 승인할 수 없다)
  bot: { id: "bot_1", kind: "token", scopes: ["*"], actor: { kind: "agent", id: "happy-bot" } },
  // 행위자 미지정 · mcp 표면 (ask 방식: MRTR 확인)
  plain: { id: "user_2", kind: "token", scopes: ["*"] },
}

interface Run {
  code: number
  stdout: string
  stderr: string
}

for (const tools of ["execute", "split", "command"] as const satisfies readonly ToolExposure[]) {
  describe(`원격 CLI 의 승인: tools ${tools}`, () => {
    let server: McpHttpServer

    before(async () => {
      server = await startMcpHttpServer({
        registry: await loadRegistry(join(FIXTURE, "commands")),
        tools,
        auth: ({ authorization }) => {
          const principal = TOKENS[(authorization ?? "").replace(/^Bearer\s+/i, "")]
          if (!principal) throw unauthenticated(authorization ? "invalid_token" : "missing_token")
          return principal
        },
        approval: { surfaces: { web: "client" } },
        server: { port: 0 },
      })
    })
    after(() => server.close())
    beforeEach(() => {
      state.ran.length = 0
    })

    /** mext run --url <server> (고객 CLI 와 같은 runner). answer = TTY 의 stdin 한 줄 */
    async function remote(token: string, argv: string[], options: { tty?: boolean; answer?: string } = {}): Promise<Run> {
      let stdout = ""
      let stderr = ""
      const io: Partial<CliIo> = {
        cwd: FIXTURE,
        isTTY: options.tty === true,
        env: { MEXT_TOKEN: token },
        stdin: Readable.from(options.answer === undefined ? [] : [`${options.answer}\n`]),
        stdout: { write: (s: string) => (stdout += s) },
        stderr: { write: (s: string) => (stderr += s) },
      }
      const code = await runCli(["run", "--url", server.url, ...argv], io)
      return { code, stdout, stderr }
    }

    test("client 방식 표면: --yes = 확인 표시를 실어 실행", async () => {
      const r = await remote("web", ["posts", "publish", "--id", "p1", "--yes", "--json"])
      assert.equal(r.code, 0, r.stderr)
      assert.deepEqual(JSON.parse(r.stdout), { id: "p1", published: true, by: "user_1", surface: "web" })
      assert.deepEqual(state.ran, ["publish:p1"])
    })

    test("client 방식 표면: --yes 없음 · TTY = 로컬과 같은 프롬프트 → 승인 = 다시 호출, 거절 = INPUT_DECLINED", async () => {
      const approved = await remote("web", ["posts", "publish", "--id", "p1", "--json"], { tty: true, answer: "y" })
      assert.equal(approved.code, 0, approved.stderr)
      assert.equal(approved.stderr, 'Run posts.publish with {"id":"p1"}? [y/N] ')
      assert.deepEqual(state.ran, ["publish:p1"])

      state.ran.length = 0
      const declined = await remote("web", ["posts", "publish", "--id", "p2", "--json"], { tty: true, answer: "n" })
      assert.equal(declined.code, 1)
      assert.deepEqual(JSON.parse(declined.stderr.slice(declined.stderr.indexOf("[y/N] ") + "[y/N] ".length)), {
        code: "INPUT_DECLINED",
        message: "posts.publish was not confirmed and did not run.",
        command: "posts.publish",
        kind: "confirm",
      })
      assert.deepEqual(state.ran, [])
    })

    test("client 방식 표면: --yes 없음 · TTY 없음 = APPROVAL_REQUIRED 그대로 exit 77 + --yes 안내", async () => {
      const json = await remote("web", ["posts", "publish", "--id", "p1", "--json"])
      assert.equal(json.code, 77)
      const body = JSON.parse(json.stderr)
      assert.deepEqual(
        { code: body.code, command: body.command, reason: body.reason, meta_key: body.meta_key },
        { code: "APPROVAL_REQUIRED", command: "posts.publish", reason: "unconfirmed", meta_key: "dev.mext/approval" },
      )
      const text = await remote("web", ["posts", "publish", "--id", "p1"])
      assert.equal(text.code, 77)
      assert.match(text.stderr, /^error: posts\.publish needs approval\./)
      assert.match(text.stderr, /Pass --yes to approve\.\n$/)
      assert.deepEqual(state.ran, [])
    })

    test("agent 행위자: --yes 를 줘도 · TTY 여도 다시 묻지 않고 exit 77 (human_required)", async () => {
      for (const options of [{}, { tty: true, answer: "y" }]) {
        const r = await remote("bot", ["posts", "publish", "--id", "p1", "--yes", "--json"], options)
        assert.equal(r.code, 77)
        const body = JSON.parse(r.stderr)
        assert.deepEqual({ code: body.code, reason: body.reason }, { code: "APPROVAL_REQUIRED", reason: "human_required" })
      }
      const text = await remote("bot", ["posts", "publish", "--id", "p1"], { tty: true, answer: "y" })
      assert.equal(text.code, 77)
      assert.ok(!text.stderr.includes("--yes") && !text.stderr.includes("[y/N]"), text.stderr)
      assert.deepEqual(state.ran, [])
    })

    test("ask 방식 표면: 기존 MRTR 확인 그대로 (--yes 승인 · TTY 프롬프트 · TTY 없음 = INPUT_UNAVAILABLE exit 2)", async () => {
      const yes = await remote("plain", ["posts", "publish", "--id", "p1", "--yes", "--json"])
      assert.equal(yes.code, 0, yes.stderr)
      const prompted = await remote("plain", ["posts", "publish", "--id", "p2", "--json"], { tty: true, answer: "yes" })
      assert.equal(prompted.code, 0, prompted.stderr)
      assert.match(prompted.stderr, /^Run posts\.publish with \{"id":"p2"\}\? \[y\/N\] $/)
      const none = await remote("plain", ["posts", "publish", "--id", "p3", "--json"])
      assert.equal(none.code, 2)
      assert.equal(JSON.parse(none.stderr).code, "INPUT_UNAVAILABLE")
      assert.deepEqual(state.ran, ["publish:p1", "publish:p2"])
    })

    test("조건부 승인: 필요한 호출만 (force). 필요 없는 호출 = 확인 없이 실행", async () => {
      const free = await remote("web", ["posts", "update", "--id", "p1", "--json"])
      assert.equal(free.code, 0, free.stderr)
      const needs = await remote("web", ["posts", "update", "--id", "p1", "--force", "--json"])
      assert.equal(needs.code, 77)
      assert.equal(JSON.parse(needs.stderr).reason, "unconfirmed")
      const confirmed = await remote("web", ["posts", "update", "--id", "p1", "--force", "--yes", "--json"])
      assert.equal(confirmed.code, 0, confirmed.stderr)
      assert.deepEqual(state.ran, ["update:p1:false", "update:p1:true"])
    })

    test("원격 help: 승인 표시가 로컬 mext run --help 와 같다 (항상 = requires · 조건식 = may require)", async () => {
      const local = async (argv: string[]): Promise<string> => {
        let stdout = ""
        const io: Partial<CliIo> = { cwd: FIXTURE, isTTY: false, env: {}, stdin: Readable.from([]), stdout: { write: (s: string) => (stdout += s) }, stderr: { write: () => {} } }
        assert.equal(await runCli(["run", ...argv], io), 0)
        return stdout
      }
      const safety = (text: string): string => text.split("\n").find((l) => l.startsWith("Safety:")) ?? ""
      const update = await remote("web", ["posts", "update", "--help"])
      assert.equal(safety(update.stdout), "Safety: writes, may require confirmation (--yes to approve)")
      assert.equal(safety(update.stdout), safety(await local(["posts", "update", "--help"])))
      const publish = await remote("web", ["posts", "publish", "--help"])
      assert.equal(safety(publish.stdout), "Safety: writes, requires confirmation (--yes to approve)")
      assert.equal(safety(publish.stdout), safety(await local(["posts", "publish", "--help"])))
      // --help --json = 서버 help 의 선택 필드 그대로
      assert.equal(JSON.parse((await remote("web", ["posts", "update", "--help", "--json"])).stdout).needsApproval, "conditional")
    })

    test("타입 client: confirmed = 두 방식 모두 통과, 없으면 APPROVAL_REQUIRED · INPUT_UNAVAILABLE, agent = human_required. 목록의 needsApproval", async () => {
      const as = (token: string) => createClient({ url: server.url, token, tools })
      const web = as("web")
      const unconfirmed = await web.safeCall("posts.publish", { id: "p1" })
      assert.ok(!unconfirmed.ok)
      assert.deepEqual(
        { code: unconfirmed.error.code, details: unconfirmed.error.details },
        { code: "APPROVAL_REQUIRED", details: { command: "posts.publish", reason: "unconfirmed", meta_key: "dev.mext/approval" } },
      )
      assert.deepEqual(await web.call("posts.publish", { id: "p1" }, { confirmed: true }), { id: "p1", published: true, by: "user_1", surface: "web" })
      // client 방식 표면은 묻지 않는다: onInput 은 호출되지 않는다
      let asked = 0
      const stillUnconfirmed = await web.safeCall("posts.publish", { id: "p1" }, { onInput: () => (asked++, true) })
      assert.ok(!stillUnconfirmed.ok && stillUnconfirmed.error.code === "APPROVAL_REQUIRED")
      assert.equal(asked, 0)

      const plain = as("plain")
      const noHandler = await plain.safeCall("posts.publish", { id: "p2" })
      assert.ok(!noHandler.ok && noHandler.error.code === "INPUT_UNAVAILABLE")
      assert.deepEqual(await plain.call("posts.publish", { id: "p2" }, { confirmed: true }), { id: "p2", published: true, by: null, surface: "mcp" })

      const bot = await as("bot").safeCall("posts.publish", { id: "p3" }, { confirmed: true })
      assert.ok(!bot.ok)
      assert.deepEqual({ code: bot.error.code, reason: bot.error.details.reason }, { code: "APPROVAL_REQUIRED", reason: "human_required" })
      assert.deepEqual(state.ran, ["publish:p1", "publish:p2"])

      const list = await web.commands()
      assert.equal(list.commands.find((c) => c.id === "posts.update")!.needsApproval, "conditional")
      assert.equal(list.commands.find((c) => c.id === "posts.publish")!.requiresConfirmation, true)
      const info = await web.describe("posts.update")
      assert.equal(info.needsApproval, "conditional")
    })
  })
}
