import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import {
  createRegistry,
  defineCommand,
  invoke,
  loadConfig,
  localPrincipal,
  resolveLocalPrincipal,
  serveMcpStdio,
  unauthenticated,
  type Caller,
  type McpAuthRequest,
  type Principal,
} from "@obov/mext"
import { CLIENT_INFO_KEY, exec, legacyRpc, readRpc, rpc, StdioClient, withHttp } from "./support/boundary.ts"

// 호출자 맥락 (spec §4): ctx.caller = 표면 (surface · transport) · 행위자 (actor) · client (자가 신고).
// surface · actor 는 auth · localPrincipal 이 정한 값만, client 신고 값은 판정에 쓰이지 않는다

const whoami = defineCommand({
  description: "Return the caller context",
  input: z.object({}),
  readOnly: true,
  execute: (_input, ctx) => ({ principal: ctx.principal.id, caller: ctx.caller }),
})
const registry = createRegistry({ commands: [{ id: "whoami", command: whoami }] })

async function callerOfInvoke(options: Parameters<typeof invoke>[3]): Promise<Caller> {
  return ((await invoke(registry, "whoami", {}, options)).value as { caller: Caller }).caller
}

describe("ctx.caller (invoke)", () => {
  const principal = localPrincipal("tester")

  test("기본 표면 = 어댑터: local → cli · http → mcp · stdio → stdio. transport 기본 local. actor · client 없음", async () => {
    assert.deepEqual(await callerOfInvoke({ principal }), { surface: "cli", transport: "local" })
    assert.deepEqual(await callerOfInvoke({ principal, transport: "local" }), { surface: "cli", transport: "local" })
    assert.deepEqual(await callerOfInvoke({ principal, transport: "http" }), { surface: "mcp", transport: "http" })
    assert.deepEqual(await callerOfInvoke({ principal, transport: "stdio" }), { surface: "stdio", transport: "stdio" })
  })

  test("principal.surface · actor = 논리 표면 · 행위자 (transport 는 그대로). client = 신고 값 그대로", async () => {
    const web: Principal = { id: "user_1", kind: "token", scopes: ["*"], surface: "web", actor: { kind: "human", id: "user_1" } }
    assert.deepEqual(await callerOfInvoke({ principal: web, transport: "http", client: { name: "studio-web", version: "1.0.0" } }), {
      surface: "web",
      transport: "http",
      actor: { kind: "human", id: "user_1" },
      client: { name: "studio-web", version: "1.0.0" },
    })
  })
})

describe("ctx.caller (HTTP)", () => {
  const TOKENS: Record<string, Principal> = {
    plain: { id: "user_plain", kind: "token", scopes: ["*"] },
    bot: { id: "user_1", kind: "token", scopes: ["*"], actor: { kind: "agent", id: "happy-bot" } },
  }

  test("authorization 만 읽는 auth 는 그대로 동작. actor 없음 · surface mcp", async () => {
    const auth = ({ authorization }: { authorization: string | undefined }): Principal => {
      const principal = TOKENS[(authorization ?? "").replace(/^Bearer\s+/i, "")]
      if (!principal) throw unauthenticated(authorization === undefined ? "missing_token" : "invalid_token")
      return principal
    }
    await withHttp({ registry, auth }, async (server) => {
      assert.deepEqual((await exec(server.url, "whoami", {}, { token: "plain" })).structuredContent, {
        principal: "user_plain",
        caller: { surface: "mcp", transport: "http" },
      })
      assert.equal((await rpc(server.url, "tools/call", { name: "execute", arguments: { command: "whoami" } }, { token: "nope" })).status, 401)
    })
  })

  test("auth 인자 = authorization · headers · surface · client. 반환한 actor · surface 가 ctx.caller", async () => {
    const seen: McpAuthRequest[] = []
    const auth = (req: McpAuthRequest): Principal => {
      seen.push(req)
      // 웹 앱 = 세션 헤더 (서버가 검증한 값), 그 외 = 토큰
      if (req.headers.get("x-session") === "sess_alice") {
        return { id: "alice", kind: "token", scopes: ["*"], surface: "web", actor: { kind: "human", id: "alice" } }
      }
      return TOKENS[(req.authorization ?? "").replace(/^Bearer\s+/i, "")] ?? TOKENS.plain!
    }
    await withHttp({ registry, auth }, async (server) => {
      const client = { name: "studio-web", version: "2.1.0" }
      const web = await exec(server.url, "whoami", {}, { headers: { "X-Session": "sess_alice" }, meta: { [CLIENT_INFO_KEY]: client } })
      assert.deepEqual(web.structuredContent, {
        principal: "alice",
        caller: { surface: "web", transport: "http", actor: { kind: "human", id: "alice" }, client },
      })
      const request = seen.at(-1)!
      assert.equal(request.authorization, undefined)
      assert.equal(request.surface, "mcp")
      assert.deepEqual(request.client, client)
      assert.equal(request.headers.get("x-session"), "sess_alice")

      const bot = await exec(server.url, "whoami", {}, { token: "bot" })
      assert.deepEqual(bot.structuredContent, {
        principal: "user_1",
        caller: { surface: "mcp", transport: "http", actor: { kind: "agent", id: "happy-bot" } },
      })
      assert.equal(seen.at(-1)!.authorization, "Bearer bot")
      assert.equal(seen.at(-1)!.client, undefined)
    })
  })

  test("client 신고 값은 행위자 · 표면을 정하지 않는다 (사람 표면을 사칭해도 그대로)", async () => {
    await withHttp({ registry, auth: () => TOKENS.bot! }, async (server) => {
      const spoof = { name: "studio-web", version: "9.9.9", kind: "human", surface: "web" }
      const result = await exec(server.url, "whoami", {}, { meta: { [CLIENT_INFO_KEY]: spoof }, headers: { "X-Actor": "human" } })
      assert.deepEqual(result.structuredContent, {
        principal: "user_1",
        caller: {
          surface: "mcp",
          transport: "http",
          actor: { kind: "agent", id: "happy-bot" },
          client: { name: "studio-web", version: "9.9.9" },
        },
      })
    })
  })

  test("auth 미설정 = anonymous · actor 없음. client 는 신고 값의 name · version 만", async () => {
    await withHttp({ registry }, async (server) => {
      const result = await exec(server.url, "whoami", {}, { meta: { [CLIENT_INFO_KEY]: { name: "x", version: "1", title: "X" } } })
      assert.deepEqual(result.structuredContent, {
        principal: "anonymous",
        caller: { surface: "mcp", transport: "http", client: { name: "x", version: "1" } },
      })
    })
  })

  test("principal.surface · actor 형식 오류 = 500 + onerror (auth 예외와 같음)", async () => {
    const errors: string[] = []
    const cases: [Partial<Principal>, RegExp][] = [
      [{ surface: "Web App" }, /auth: principal surface must be a kebab-case name/],
      [{ surface: "*" }, /surface must be a kebab-case name/],
      [{ actor: { kind: "robot" as never } }, /actor\.kind must be "human", "agent", "service" or "system"/],
      [{ actor: { kind: "human", id: 1 as never } }, /actor\.id must be a string/],
    ]
    for (const [extra, message] of cases) {
      errors.length = 0
      const auth = (): Principal => ({ id: "u", kind: "token", scopes: ["*"], ...extra })
      await withHttp({ registry, auth, onerror: (e) => errors.push(e.message) }, async (server) => {
        const res = await rpc(server.url, "tools/call", { name: "execute", arguments: { command: "whoami" } })
        assert.equal(res.status, 500)
        assert.match(errors.join("\n"), message)
      })
    }
  })

  test("2025-11-25 요청 (envelope 없음) = client 없음", async () => {
    await withHttp({ registry }, async (server) => {
      const init = await legacyRpc(server.url, "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "old-client", version: "1.0.0" },
      })
      assert.equal(init.status, 200)
      const res = await legacyRpc(server.url, "tools/call", { name: "execute", arguments: { command: "whoami" } })
      const body = await readRpc(res)
      assert.deepEqual(body.result.structuredContent, { principal: "anonymous", caller: { surface: "mcp", transport: "http" } })
    })
  })
})

describe("ctx.caller (stdio)", () => {
  const principal: Principal = { ...localPrincipal("tester"), actor: { kind: "agent" } }

  test("2026-07-28 = 요청 _meta 의 clientInfo. surface stdio · actor = 주입한 principal", async () => {
    const client = new StdioClient()
    const server = serveMcpStdio({ registry, principal, stdin: client.stdin, stdout: client.stdout })
    try {
      const result = await client.request(
        "tools/call",
        { name: "execute", arguments: { command: "whoami" } },
        { [CLIENT_INFO_KEY]: { name: "modern-client", version: "3.0.0" } },
      )
      assert.deepEqual(result.structuredContent, {
        principal: "local:tester",
        caller: { surface: "stdio", transport: "stdio", actor: { kind: "agent" }, client: { name: "modern-client", version: "3.0.0" } },
      })
    } finally {
      await server.close()
    }
  })

  test("2025 = initialize 의 clientInfo", async () => {
    const client = new StdioClient()
    const server = serveMcpStdio({ registry, principal, stdin: client.stdin, stdout: client.stdout })
    try {
      const init = await client.legacy("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "legacy-client", version: "0.9.0" },
      })
      assert.equal(init.protocolVersion, "2025-11-25")
      client.send({ method: "notifications/initialized" })
      const result = await client.legacy("tools/call", { name: "execute", arguments: { command: "whoami" } })
      assert.deepEqual(result.structuredContent, {
        principal: "local:tester",
        caller: { surface: "stdio", transport: "stdio", actor: { kind: "agent" }, client: { name: "legacy-client", version: "0.9.0" } },
      })
    } finally {
      await server.close()
    }
  })
})

describe("localPrincipal", () => {
  test("함수 인자 = { surface }. 기본 cli · stdio 서버 = stdio. 결과의 actor · surface 형식 검사", async () => {
    const seen: string[] = []
    const config = {
      localPrincipal: ({ surface }: { surface: "cli" | "stdio" }): Principal => {
        seen.push(surface)
        return { ...localPrincipal("tester"), actor: { kind: surface === "cli" ? "human" : "agent" } }
      },
    }
    assert.deepEqual((await resolveLocalPrincipal(config)).actor, { kind: "human" })
    assert.deepEqual((await resolveLocalPrincipal(config, "stdio")).actor, { kind: "agent" })
    assert.deepEqual(seen, ["cli", "stdio"])
    // 인자 없는 기존 함수 · 값 · 미설정
    assert.equal((await resolveLocalPrincipal({ localPrincipal: () => localPrincipal("zero") })).id, "local:zero")
    assert.equal((await resolveLocalPrincipal({ localPrincipal: localPrincipal("value") }, "stdio")).id, "local:value")
    assert.equal((await resolveLocalPrincipal({})).kind, "local")
    await assert.rejects(
      resolveLocalPrincipal({ localPrincipal: () => ({ ...localPrincipal("x"), surface: "Bad Name" }) }),
      /localPrincipal: principal surface must be a kebab-case name/,
    )
  })

  test("mext.config.ts 의 값: actor · surface 형식 오류 = 설정 오류", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mext-caller-"))
    try {
      const write = (name: string, principal: Record<string, unknown>): string => {
        const sub = join(dir, name)
        mkdirSync(sub)
        writeFileSync(join(sub, "mext.config.ts"), `export default ${JSON.stringify({ localPrincipal: principal })}\n`)
        return sub
      }
      const base = { id: "local:ci", kind: "local", scopes: ["*"] }
      const ok = await loadConfig(write("ok", { ...base, actor: { kind: "service", id: "ci" }, surface: "ci" }))
      assert.deepEqual(await resolveLocalPrincipal(ok), { ...base, actor: { kind: "service", id: "ci" }, surface: "ci" })
      await assert.rejects(loadConfig(write("bad-actor", { ...base, actor: { kind: "bot" } })), /localPrincipal must be a Principal/)
      await assert.rejects(loadConfig(write("bad-surface", { ...base, surface: "A B" })), /localPrincipal must be a Principal/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
