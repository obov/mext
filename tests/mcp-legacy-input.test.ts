import { beforeEach, describe, test } from "node:test"
import assert from "node:assert/strict"
import { z } from "zod"
import { createRegistry, defineCommand, localPrincipal, serveMcpStdio, type Principal } from "@obov/mext"
import { call, CLIENT_CAPABILITIES_KEY, errorOf, legacyRpc, readRpc, result, rpc, StdioClient, withHttp } from "./support/boundary.ts"

// 2025-11-25 클라이언트의 입력 요청 (spec §6): requiresConfirmation · ctx.ask = INPUT_UNAVAILABLE.
// initialize 에서 elicitation.form 을 선언해도 같다 (mext 는 2026-07-28 요청 _meta 의 선언만 쓰고, 서버가 보내는 elicitation/create 는 없다).
// 예: Happy Agent 의 MCP 클라이언트 (2025-11-25 form elicitation 선언)

/** 핸들러 실행 기록 */
const log: string[] = []

const registry = createRegistry({
  commands: [
    {
      id: "posts.remove",
      command: defineCommand({
        description: "Remove a post",
        input: z.object({ id: z.string() }),
        destructive: true,
        requiresConfirmation: true,
        execute: ({ id }) => {
          log.push(`remove:${id}`)
          return { id, removed: true }
        },
      }),
    },
    {
      id: "posts.rename",
      command: defineCommand({
        description: "Rename a post (asks for the title)",
        input: z.object({ id: z.string() }),
        async execute({ id }, ctx) {
          log.push("rename:before-ask")
          const { title } = await ctx.ask({ kind: "input", message: "New title?", schema: z.object({ title: z.string() }) })
          log.push("rename:after-ask")
          return { id, title }
        },
      }),
    },
    {
      id: "posts.get",
      command: defineCommand({ description: "Get a post", input: z.object({ id: z.string() }), readOnly: true, execute: ({ id }) => ({ id }) }),
    },
  ],
})

/** 2025-11-25 클라이언트가 initialize 에 싣는 capabilities */
const DECLARED: [string, Record<string, unknown>][] = [
  ["elicitation.form 선언", { elicitation: { form: {} } }],
  ["elicitation: {} 선언", { elicitation: {} }],
  ["미선언", {}],
]
const clientInfo = { name: "happy-agent", version: "1.0.0" }
const tool = (command: string) => ({ name: "execute", arguments: { command, args: { id: "p1" } } })
const UNAVAILABLE = {
  "posts.remove": { code: "INPUT_UNAVAILABLE", message: "posts.remove requested input, but this environment cannot ask.", command: "posts.remove" },
  "posts.rename": { code: "INPUT_UNAVAILABLE", message: "posts.rename requested input, but this environment cannot ask.", command: "posts.rename" },
}

beforeEach(() => {
  log.length = 0
})

describe("2025-11-25 클라이언트: requiresConfirmation · ctx.ask = INPUT_UNAVAILABLE", () => {
  for (const [name, capabilities] of DECLARED) {
    test(`stdio · initialize ${name}: 확인 명령어 = 핸들러 미실행, ctx.ask = 호출 지점에서 오류, 서버가 보낸 요청 없음`, async () => {
      const client = new StdioClient()
      const server = serveMcpStdio({ registry, principal: localPrincipal("tester"), stdin: client.stdin, stdout: client.stdout })
      try {
        const init = await client.legacy<{ protocolVersion: string }>("initialize", { protocolVersion: "2025-11-25", capabilities, clientInfo })
        assert.equal(init.protocolVersion, "2025-11-25")
        client.send({ method: "notifications/initialized" })

        const removed = await client.legacy<any>("tools/call", tool("posts.remove"))
        assert.equal(removed.isError, true)
        assert.deepEqual(removed.structuredContent, { error: UNAVAILABLE["posts.remove"] })
        assert.deepEqual(log, [])

        const renamed = await client.legacy<any>("tools/call", tool("posts.rename"))
        assert.equal(renamed.isError, true)
        assert.deepEqual(renamed.structuredContent, { error: UNAVAILABLE["posts.rename"] })
        // ask 앞의 핸들러 코드는 실행되고, ask 뒤는 실행되지 않는다
        assert.deepEqual(log, ["rename:before-ask"])

        // 입력 요청이 없는 명령어는 그대로 실행
        assert.deepEqual((await client.legacy<any>("tools/call", tool("posts.get"))).structuredContent, { id: "p1" })
        // 서버 → 클라이언트 요청 (elicitation/create) · 알림 없음
        assert.equal(await client.next((m) => typeof m.method === "string", 100).catch(() => "none"), "none")
      } finally {
        client.stdin.end()
        await server.closed.catch(() => {})
      }
    })

    test(`HTTP · initialize ${name}: 확인 명령어 = 핸들러 미실행, ctx.ask = 호출 지점에서 오류 (InputRequiredResult 없음)`, async () => {
      const auth = (): Principal => ({ id: "user_1", kind: "token", scopes: ["*"] })
      await withHttp({ registry, auth }, async (server) => {
        const options = { token: "t" }
        const init = await readRpc(await legacyRpc(server.url, "initialize", { protocolVersion: "2025-11-25", capabilities, clientInfo }, options))
        assert.equal(init.result.protocolVersion, "2025-11-25")

        const removed = (await readRpc(await legacyRpc(server.url, "tools/call", tool("posts.remove"), options))).result
        assert.equal(removed.isError, true)
        assert.equal(removed.resultType, undefined)
        assert.deepEqual(removed.structuredContent, { error: UNAVAILABLE["posts.remove"] })
        assert.deepEqual(log, [])

        const renamed = (await readRpc(await legacyRpc(server.url, "tools/call", tool("posts.rename"), options))).result
        assert.equal(renamed.isError, true)
        assert.deepEqual(renamed.structuredContent, { error: UNAVAILABLE["posts.rename"] })
        assert.deepEqual(log, ["rename:before-ask"])

        // 2025 요청에 inputResponses 를 실어도 승인으로 처리하지 않는다
        const forced = await readRpc(
          await legacyRpc(
            server.url,
            "tools/call",
            { ...tool("posts.remove"), inputResponses: { "ask-0": { action: "accept", content: { confirm: true } } } },
            options,
          ),
        )
        assert.deepEqual(forced.result.structuredContent, { error: UNAVAILABLE["posts.remove"] })
        assert.deepEqual(log, ["rename:before-ask"])

        assert.deepEqual((await readRpc(await legacyRpc(server.url, "tools/call", tool("posts.get"), options))).result.structuredContent, { id: "p1" })
      })
    })
  }

  test("대조: 같은 서버의 2026-07-28 요청 = 요청 _meta 의 elicitation 선언으로 MRTR 확인 (미선언 = INPUT_UNAVAILABLE)", async () => {
    const auth = (): Principal => ({ id: "user_1", kind: "token", scopes: ["*"] })
    await withHttp({ registry, auth }, async (server) => {
      const declared = { token: "t", meta: { [CLIENT_CAPABILITIES_KEY]: { elicitation: { form: {} } } } }
      const first = await result<any>(await rpc(server.url, "tools/call", tool("posts.remove"), declared))
      assert.equal(first.resultType, "input_required")
      assert.equal(first.inputRequests["ask-0"].method, "elicitation/create")
      assert.deepEqual(log, [])
      assert.equal(errorOf(await call(server.url, "execute", { command: "posts.remove", args: { id: "p1" } }, { token: "t" })).code, "INPUT_UNAVAILABLE")
      assert.deepEqual(log, [])
    })
  })
})
