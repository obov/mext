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
  isMextError,
  loadConfig,
  memoryState,
  type ApprovalConfig,
  type AuditEvent,
  type Command,
  type InvokeOptions,
  type MextState,
  type Principal,
} from "@obov/mext"
import type { RouteEntry, RouteModule } from "../packages/mext/src/route.ts"
import { CLIENT_CAPABILITIES_KEY, errorOf, legacyRpc, readRpc, result, rpc, withHttp, type RpcOptions } from "./support/boundary.ts"

// URL 승인 (mext.md §4 승인 · URL 승인, 실험적): approval.surfaces "url" = 승인 페이지 grant 를 소비해야 실행.
// grant = 명령어 · 검증된 입력 · 주체에 묶인 일회성 · 만료 증명

const ran: string[] = []
const commands = {
  "posts.publish": defineCommand({
    description: "Publish a reviewed post",
    input: z.object({ id: z.string(), note: z.string().optional() }),
    needsApproval: true,
    audit: { input: (input) => ({ id: input.id }) },
    execute: (input) => {
      ran.push(`publish:${input.id}`)
      return { published: input.id }
    },
  }),
  // 승인 뒤 핸들러가 다시 묻는 명령어 (MRTR 라운드가 grant 소비 뒤에 대기로 끝나는 경우)
  "posts.schedule": defineCommand({
    description: "Schedule a post",
    input: z.object({ id: z.string() }),
    needsApproval: true,
    execute: async (input, ctx) => {
      const { at } = await ctx.ask({ kind: "input", message: "When?", schema: z.object({ at: z.string() }) })
      ran.push(`schedule:${input.id}:${at}`)
      return { scheduled: input.id, at }
    },
  }),
}
const registry = createRegistry({ commands: Object.entries(commands).map(([id, command]) => ({ id, command: command as Command<any, any> })) })

const human: Principal = { id: "user_1", kind: "token", scopes: ["*"], actor: { kind: "human", id: "user_1" } }
const other: Principal = { id: "user_9", kind: "token", scopes: ["*"], actor: { kind: "human", id: "user_9" } }
const agent: Principal = { id: "user_1", kind: "token", scopes: ["*"], actor: { kind: "agent", id: "bot" } }
const TOKENS: Record<string, Principal> = { human, other, agent }
const auth = ({ authorization }: { authorization: string | undefined }): Principal => {
  const principal = TOKENS[(authorization ?? "").replace(/^Bearer\s+/i, "")]
  if (!principal) throw new Error("unknown token")
  return principal
}

const PAGE = "https://app.example/approve/"
const urlApproval = (extra: Partial<NonNullable<ApprovalConfig["url"]>> = {}): ApprovalConfig => ({
  surfaces: { mcp: "url" },
  url: { page: (id) => `${PAGE}${id}`, ...extra },
})
const idOf = (url: string): string => url.slice(PAGE.length)

/** invoke 옵션: mcp 표면 · url 승인 · state */
function on(principal: Principal, state: MextState, extra: Partial<InvokeOptions> = {}): InvokeOptions {
  return { principal, transport: "http", approval: urlApproval(), state, ...extra }
}

/** 테스트용 시계 (memoryState 의 만료 판정) */
function clock() {
  let t = 1_000_000
  return { now: () => t, advance: (ms: number) => void (t += ms) }
}

async function failure(promise: Promise<unknown>, code: string): Promise<Record<string, any>> {
  try {
    await promise
  } catch (error) {
    assert.ok(isMextError(error), String(error))
    assert.equal(error.code, code, error.message)
    return error.toJSON() as never
  }
  throw new Error(`expected ${code}`)
}

/** ask 가 받은 URL 을 모은다. answer = 그 자리에서 할 일 (승인 · 거절 · 아무것도 안 함) 후 accept 여부 */
function asker(asked: string[], answer: (url: string) => Promise<boolean> | boolean) {
  return async (request: { kind: string; url?: string }) => {
    assert.equal(request.kind, "url")
    asked.push(request.url!)
    return answer(request.url!)
  }
}

/** approvals API: route ctx 와 같은 객체 (createApprovals) */
async function approvalsOf(state: MextState, config: ApprovalConfig = urlApproval()) {
  const { createApprovals } = await import("../packages/mext/src/approval.ts")
  return createApprovals(config, state)!
}

describe("URL 승인 설정 (§4)", () => {
  test("approval.url 형식 · url 표면에는 approval.url + state.store.take 필수", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mext-approval-url-config-"))
    const store = "{ get: async () => undefined, set: async () => {}, delete: async () => {} }"
    const take = "{ get: async () => undefined, set: async () => {}, delete: async () => {}, take: async () => undefined }"
    try {
      const cases: [string, RegExp][] = [
        ["{ approval: { surfaces: { mcp: 'url' } } }", /approval\.url/],
        ["{ approval: { surfaces: { mcp: 'url' }, url: {} } }", /approval\.url\.page must be a function/],
        ["{ approval: { url: { page: () => 'x', grantTtlMs: 0 } } }", /approval\.url\.grantTtlMs must be a positive integer/],
        ["{ approval: { url: { page: () => 'x', requestTtlMs: 1.5 } } }", /approval\.url\.requestTtlMs must be a positive integer/],
        ["{ approval: { url: { page: () => 'x', allowAgent: 'yes' } } }", /approval\.url\.allowAgent must be a boolean/],
        ["{ approval: { url: { page: () => 'x', secret: 1 } } }", /unknown approval\.url key: secret/],
        ["{ approval: { surfaces: { mcp: 'url' }, url: { page: () => 'x' } } }", /state is required/],
        [`{ state: { store: ${store} }, approval: { surfaces: { mcp: 'url' }, url: { page: () => 'x' } } }`, /state\.store\.take/],
        [`{ state: { store: { ...${store}, take: 1 } } }`, /state\.store\.take must be a function/],
      ]
      for (const [i, [value, message]] of cases.entries()) {
        const sub = join(dir, String(i))
        mkdirSync(sub)
        writeFileSync(join(sub, "mext.config.ts"), `export default ${value}\n`)
        await assert.rejects(loadConfig(sub), (e: Error) => e instanceof TypeError && message.test(e.message), value)
      }
      const ok = join(dir, "ok")
      mkdirSync(ok)
      writeFileSync(join(ok, "mext.config.ts"), `export default { state: { store: ${take} }, approval: { surfaces: { mcp: 'url' }, url: { page: (id) => '/a/' + id, allowAgent: false } } }\n`)
      const config = await loadConfig(ok)
      assert.equal(config.approval?.surfaces?.mcp, "url")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("memoryState.store.take = 원자적 get + delete (만료 = undefined)", async () => {
    const time = clock()
    const state = memoryState({ now: time.now })
    await state.store.set("k", "v", { ttlMs: 10 })
    assert.equal(await state.store.take("k"), "v")
    assert.equal(await state.store.take("k"), undefined)
    await state.store.set("k", "v", { ttlMs: 10 })
    time.advance(10)
    assert.equal(await state.store.take("k"), undefined)
  })
})

describe("URL 승인 흐름 (invoke)", () => {
  test("승인 페이지 grant → 실행. 요청 기록 = 표시 입력 (audit.input) · 주체 · 만료, digest 는 보이지 않는다", async () => {
    const state = memoryState()
    const approvals = await approvalsOf(state)
    const asked: string[] = []
    const seen: unknown[] = []
    ran.length = 0
    const done = await invoke(
      registry,
      "posts.publish",
      { id: "p1", note: "secret" },
      on(human, state, {
        ask: asker(asked, async (url) => {
          const record = await approvals.read(idOf(url))
          seen.push(record)
          assert.deepEqual(await approvals.grant(idOf(url), { principalId: "user_1" }), { ok: true })
          return true
        }),
      }),
    )
    assert.deepEqual(done.value, { published: "p1" })
    assert.deepEqual(ran, ["publish:p1"])
    assert.equal(asked.length, 1)
    const record = seen[0] as Record<string, unknown>
    assert.equal(record.id, idOf(asked[0]!))
    assert.equal(record.command, "posts.publish")
    assert.deepEqual(record.principal, { id: "user_1", kind: "token" })
    assert.deepEqual(record.input, { id: "p1" })
    assert.equal("digest" in record, false)
    assert.equal(typeof record.expiresAt, "string")
    // 승인 뒤 요청은 사라진다
    assert.equal(await approvals.read(idOf(asked[0]!)), undefined)
  })

  test("grant 는 한 번만: 같은 호출을 다시 하면 새 승인 요청 (물을 수 없으면 INPUT_UNAVAILABLE + details.url)", async () => {
    const state = memoryState()
    const approvals = await approvalsOf(state)
    const asked: string[] = []
    const grant = asker(asked, async (url) => (await approvals.grant(idOf(url), { principalId: "user_1" }), true))
    ran.length = 0
    await invoke(registry, "posts.publish", { id: "p1" }, on(human, state, { ask: grant }))
    const error = await failure(invoke(registry, "posts.publish", { id: "p1" }, on(human, state)), "INPUT_UNAVAILABLE")
    assert.deepEqual(ran, ["publish:p1"])
    // 두 번째 호출 = 새 요청 id
    const pending = await state.store.get(`mext:approval:request:${idOf(asked[0]!)}`)
    assert.equal(pending, undefined)
    assert.match(JSON.stringify(error), new RegExp(PAGE.replace(/[./]/g, "\\$&")))
  })

  test("물을 수 없는 클라이언트: 승인 후 같은 호출을 다시 보내면 실행 (요청 id 재사용)", async () => {
    const state = memoryState()
    const approvals = await approvalsOf(state)
    const errors: Record<string, any>[] = []
    for (let i = 0; i < 2; i++) errors.push(await failure(invoke(registry, "posts.publish", { id: "p2" }, on(human, state)), "INPUT_UNAVAILABLE"))
    const urls = errors.map((e) => JSON.stringify(e).match(/https:\/\/app\.example\/approve\/[A-Za-z0-9_-]+/)?.[0])
    assert.ok(urls[0])
    assert.equal(urls[0], urls[1], "같은 호출 = 같은 대기 요청")
    assert.deepEqual(await approvals.grant(idOf(urls[0]!), { principalId: "user_1" }), { ok: true })
    ran.length = 0
    assert.deepEqual((await invoke(registry, "posts.publish", { id: "p2" }, on(human, state))).value, { published: "p2" })
    assert.deepEqual(ran, ["publish:p2"])
  })

  test("입력이 바뀌면 grant 가 맞지 않는다 (digest = 명령어 + 검증된 입력 + 주체)", async () => {
    const state = memoryState()
    const approvals = await approvalsOf(state)
    const first = await failure(invoke(registry, "posts.publish", { id: "p3" }, on(human, state)), "INPUT_UNAVAILABLE")
    const url = JSON.stringify(first).match(/https:\/\/app\.example\/approve\/[A-Za-z0-9_-]+/)![0]
    await approvals.grant(idOf(url), { principalId: "user_1" })
    ran.length = 0
    await failure(invoke(registry, "posts.publish", { id: "p3", note: "changed" }, on(human, state)), "INPUT_UNAVAILABLE")
    await failure(invoke(registry, "posts.publish", { id: "p4" }, on(human, state)), "INPUT_UNAVAILABLE")
    // 다른 주체 (같은 입력) 도 쓸 수 없다
    await failure(invoke(registry, "posts.publish", { id: "p3" }, on(other, state)), "INPUT_UNAVAILABLE")
    assert.deepEqual(ran, [])
    // 키 순서만 다른 같은 입력 = 같은 digest
    await invoke(registry, "posts.publish", { id: "p3" }, on(human, state))
    assert.deepEqual(ran, ["publish:p3"])
  })

  test("다른 사용자의 승인은 거부 (principal_mismatch). 없는 id = not_found", async () => {
    const state = memoryState()
    const approvals = await approvalsOf(state)
    const error = await failure(invoke(registry, "posts.publish", { id: "p5" }, on(human, state)), "INPUT_UNAVAILABLE")
    const id = idOf(JSON.stringify(error).match(/https:\/\/app\.example\/approve\/[A-Za-z0-9_-]+/)![0])
    assert.deepEqual(await approvals.grant(id, { principalId: "user_9" }), { ok: false, reason: "principal_mismatch" })
    assert.deepEqual(await approvals.grant("nope", { principalId: "user_1" }), { ok: false, reason: "not_found" })
    assert.deepEqual(await approvals.grant(id, undefined as never), { ok: false, reason: "principal_mismatch" })
    ran.length = 0
    await failure(invoke(registry, "posts.publish", { id: "p5" }, on(human, state)), "INPUT_UNAVAILABLE")
    assert.deepEqual(ran, [])
    assert.ok(await approvals.read(id), "거부된 grant 시도는 요청을 지우지 않는다")
  })

  test("만료: grant (grantTtlMs) · 승인 요청 (requestTtlMs)", async () => {
    const time = clock()
    const state = memoryState({ now: time.now })
    const config = urlApproval({ grantTtlMs: 1_000, requestTtlMs: 5_000 })
    const approvals = await approvalsOf(state, config)
    const urlOf = (e: Record<string, any>) => JSON.stringify(e).match(/https:\/\/app\.example\/approve\/[A-Za-z0-9_-]+/)![0]
    const opts = (extra: Partial<InvokeOptions> = {}) => on(human, state, { approval: config, ...extra })
    ran.length = 0
    // grant 만료
    const id1 = idOf(urlOf(await failure(invoke(registry, "posts.publish", { id: "e1" }, opts()), "INPUT_UNAVAILABLE")))
    await approvals.grant(id1, { principalId: "user_1" })
    time.advance(1_000)
    await failure(invoke(registry, "posts.publish", { id: "e1" }, opts()), "INPUT_UNAVAILABLE")
    // 요청 만료: 승인 페이지가 읽을 수 없고 승인할 수 없다
    const id2 = idOf(urlOf(await failure(invoke(registry, "posts.publish", { id: "e2" }, opts()), "INPUT_UNAVAILABLE")))
    time.advance(5_000)
    assert.equal(await approvals.read(id2), undefined)
    assert.deepEqual(await approvals.grant(id2, { principalId: "user_1" }), { ok: false, reason: "not_found" })
    // 만료 뒤 같은 호출 = 새 요청 id
    const id3 = idOf(urlOf(await failure(invoke(registry, "posts.publish", { id: "e2" }, opts()), "INPUT_UNAVAILABLE")))
    assert.notEqual(id3, id2)
    assert.deepEqual(ran, [])
  })

  test("deny: 승인 페이지 거절 = 다음 같은 호출 1회 INPUT_DECLINED, 그 뒤 새 요청", async () => {
    const state = memoryState()
    const approvals = await approvalsOf(state)
    const error = await failure(invoke(registry, "posts.publish", { id: "d1" }, on(human, state)), "INPUT_UNAVAILABLE")
    const id = idOf(JSON.stringify(error).match(/https:\/\/app\.example\/approve\/[A-Za-z0-9_-]+/)![0])
    assert.equal(await approvals.deny(id), true)
    assert.equal(await approvals.deny(id), false)
    assert.equal(await approvals.read(id), undefined)
    ran.length = 0
    await failure(invoke(registry, "posts.publish", { id: "d1" }, on(human, state)), "INPUT_DECLINED")
    await failure(invoke(registry, "posts.publish", { id: "d1" }, on(human, state)), "INPUT_UNAVAILABLE")
    // ask 에서 decline = INPUT_DECLINED + 요청 정리
    const asked: string[] = []
    await failure(invoke(registry, "posts.publish", { id: "d2" }, on(human, state, { ask: asker(asked, () => false) })), "INPUT_DECLINED")
    assert.equal(await approvals.read(idOf(asked[0]!)), undefined)
    assert.deepEqual(ran, [])
  })

  test("accept 했지만 아직 승인 전 = 같은 URL 을 다시 묻는다", async () => {
    const state = memoryState()
    const approvals = await approvalsOf(state)
    const asked: string[] = []
    ran.length = 0
    await invoke(
      registry,
      "posts.publish",
      { id: "a1" },
      on(human, state, {
        ask: asker(asked, async (url) => {
          if (asked.length === 2) await approvals.grant(idOf(url), { principalId: "user_1" })
          return true
        }),
      }),
    )
    assert.equal(asked.length, 2)
    assert.equal(asked[0], asked[1])
    assert.deepEqual(ran, ["publish:a1"])
  })

  test("agent 행위자: 기본 = human_required (묻지 않는다). allowAgent: true = url 승인 가능", async () => {
    const state = memoryState()
    const approvals = await approvalsOf(state)
    const asked: string[] = []
    const ask = asker(asked, async (url) => (await approvals.grant(idOf(url), { principalId: "user_1" }), true))
    const refused = await failure(invoke(registry, "posts.publish", { id: "g1" }, on(agent, state, { ask })), "APPROVAL_REQUIRED")
    assert.equal(refused.reason, "human_required")
    assert.deepEqual(asked, [])
    const allowed = urlApproval({ allowAgent: true })
    ran.length = 0
    assert.deepEqual((await invoke(registry, "posts.publish", { id: "g1" }, on(agent, state, { ask, approval: allowed }))).value, { published: "g1" })
    assert.equal(asked.length, 1)
    // allowAgent 는 url 방식만: ask 방식 표면의 agent 는 그대로 human_required
    const askSurface: ApprovalConfig = { surfaces: { mcp: "ask" }, url: { page: (id) => id, allowAgent: true } }
    assert.equal((await failure(invoke(registry, "posts.publish", { id: "g2" }, on(agent, state, { ask, approval: askSurface })), "APPROVAL_REQUIRED")).reason, "human_required")
  })

  test("동시 호출: grant 하나로 한 번만 실행 (store.take)", async () => {
    const state = memoryState()
    const approvals = await approvalsOf(state)
    const error = await failure(invoke(registry, "posts.publish", { id: "c1" }, on(human, state)), "INPUT_UNAVAILABLE")
    await approvals.grant(idOf(JSON.stringify(error).match(/https:\/\/app\.example\/approve\/[A-Za-z0-9_-]+/)![0]), { principalId: "user_1" })
    ran.length = 0
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => invoke(registry, "posts.publish", { id: "c1" }, on(human, state))))
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1)
    assert.deepEqual(ran, ["publish:c1"])
  })

  test("감사: approval = { required, method: url, confirmed, approvalId, approver }", async () => {
    const state = memoryState()
    const approvals = await approvalsOf(state)
    const events: AuditEvent[] = []
    const audit = { sink: (event: AuditEvent) => void events.push(event) }
    const error = await failure(invoke(registry, "posts.publish", { id: "x1" }, on(human, state, { audit })), "INPUT_UNAVAILABLE")
    const id = idOf(JSON.stringify(error).match(/https:\/\/app\.example\/approve\/[A-Za-z0-9_-]+/)![0])
    await approvals.grant(id, { principalId: "user_1" })
    await invoke(registry, "posts.publish", { id: "x1" }, on(human, state, { audit }))
    await failure(invoke(registry, "posts.publish", { id: "x2" }, on(agent, state, { audit })), "APPROVAL_REQUIRED")
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(
      events.map((e) => [e.outcome, e.error?.code, e.approval]),
      [
        ["error", "INPUT_UNAVAILABLE", { required: true, method: "url", confirmed: false, approvalId: id }],
        ["success", undefined, { required: true, method: "url", confirmed: true, approvalId: id, approver: "user_1" }],
        ["denied", "APPROVAL_REQUIRED", { required: true, method: "url", confirmed: false }],
      ],
    )
  })

  test("state.store.take 없는 state = 실행 시에도 TypeError (설정 검사를 거치지 않은 경로)", async () => {
    const full = memoryState().store
    const store = { get: (key: string) => full.get(key), set: full.set.bind(full), delete: (key: string) => full.delete(key) }
    await assert.rejects(invoke(registry, "posts.publish", { id: "t1" }, on(human, { store })), /store\.take/)
  })
})

// ---------------------------------------------------------------- MCP HTTP

/** 승인 페이지 route: GET = 요청 보기, POST = 로그인한 주체로 승인 · 거절 (실제 페이지는 passkey 재확인을 둔다) */
const approvePage: RouteModule = {
  auth: true,
  GET: async (_request, ctx) => Response.json((await ctx.approvals!.read(ctx.params.id!)) ?? null),
  POST: async (request, ctx) => {
    const { decision } = (await request.json()) as { decision: "approve" | "deny" }
    if (decision === "deny") return Response.json({ ok: await ctx.approvals!.deny(ctx.params.id!) })
    return Response.json(await ctx.approvals!.grant(ctx.params.id!, { principalId: ctx.principal!.id }))
  },
}
const routes: RouteEntry[] = [{ path: "/approve/[id]", methods: ["GET", "POST"], load: async () => approvePage }]

function page(server: { url: string }, id: string, token: string, body?: unknown): Promise<any> {
  const base = new URL(server.url).origin
  return fetch(`${base}/approve/${id}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).then((r) => r.json())
}

const ELICIT_URL: RpcOptions["meta"] = { [CLIENT_CAPABILITIES_KEY]: { elicitation: { form: {}, url: {} } } }

describe("URL 승인 (MCP HTTP)", () => {
  test("2026-07-28 MRTR: url 입력 요청 → 승인 페이지 → 같은 요청 재시도로 실행. 재시도마다 다시 판정", async () => {
    const state = memoryState()
    await withHttp({ registry, auth, approval: urlApproval(), state, routes }, async (server) => {
      const args = { name: "execute", arguments: { command: "posts.publish", args: { id: "m1" } } }
      const options = { token: "human", meta: ELICIT_URL }
      const first = await result<any>(await rpc(server.url, "tools/call", args, options))
      assert.equal(first.resultType, "input_required")
      const request = first.inputRequests["ask-0"]
      assert.equal(request.params.mode, "url")
      const id = idOf(request.params.url)
      assert.deepEqual((await page(server, id, "human")).input, { id: "m1" })
      const retry = { ...args, inputResponses: { "ask-0": { action: "accept" } }, ...(first.requestState ? { requestState: first.requestState } : {}) }
      // 아직 승인 전 = 다시 input_required
      const again = await result<any>(await rpc(server.url, "tools/call", retry, options))
      assert.equal(again.resultType, "input_required")
      // 다른 사용자는 승인할 수 없다
      assert.deepEqual(await page(server, id, "other", { decision: "approve" }), { ok: false, reason: "principal_mismatch" })
      assert.deepEqual(await page(server, id, "human", { decision: "approve" }), { ok: true })
      ran.length = 0
      const done = await result<any>(await rpc(server.url, "tools/call", retry, options))
      assert.deepEqual(done.structuredContent, { published: "m1" })
      // 같은 응답을 다시 보내도 grant 는 이미 소비됨
      const replay = await result<any>(await rpc(server.url, "tools/call", retry, options))
      assert.notEqual(replay.structuredContent?.published, "m1")
      assert.deepEqual(ran, ["publish:m1"])
    })
  })

  test("2026-07-28: 핸들러가 승인 뒤 다시 물으면 소비한 grant 를 되돌린다 (대기 라운드)", async () => {
    const state = memoryState()
    await withHttp({ registry, auth, approval: urlApproval(), state, routes }, async (server) => {
      const args = { name: "execute", arguments: { command: "posts.schedule", args: { id: "s1" } } }
      const options = { token: "human", meta: ELICIT_URL }
      const first = await result<any>(await rpc(server.url, "tools/call", args, options))
      const id = idOf(first.inputRequests["ask-0"].params.url)
      await page(server, id, "human", { decision: "approve" })
      const second = await result<any>(
        await rpc(server.url, "tools/call", { ...args, inputResponses: { "ask-0": { action: "accept" } }, ...(first.requestState ? { requestState: first.requestState } : {}) }, options),
      )
      assert.equal(second.resultType, "input_required")
      assert.ok(second.inputRequests["ask-1"], JSON.stringify(second))
      ran.length = 0
      const done = await result<any>(
        await rpc(
          server.url,
          "tools/call",
          {
            ...args,
            inputResponses: { "ask-0": { action: "accept" }, "ask-1": { action: "accept", content: { at: "noon" } } },
            ...(second.requestState ? { requestState: second.requestState } : {}),
          },
          options,
        ),
      )
      assert.deepEqual(done.structuredContent, { scheduled: "s1", at: "noon" })
      assert.deepEqual(ran, ["schedule:s1:noon"])
    })
  })

  test("2026-07-28 url 미선언 클라이언트 = INPUT_UNAVAILABLE (details 에 승인 URL)", async () => {
    await withHttp({ registry, auth, approval: urlApproval(), state: memoryState(), routes }, async (server) => {
      const args = { name: "execute", arguments: { command: "posts.publish", args: { id: "m2" } } }
      const value = await result<any>(await rpc(server.url, "tools/call", args, { token: "human" }))
      const error = errorOf(value)
      assert.equal(error.code, "INPUT_UNAVAILABLE")
      assert.match(JSON.stringify(error), /\/approve\//)
    })
  })

  test("2025-11-25 = UrlElicitationRequiredError (-32042) · 승인 후 같은 호출 재시도로 실행", async () => {
    await withHttp({ registry, auth, approval: urlApproval(), state: memoryState(), routes }, async (server) => {
      const params = { name: "execute", arguments: { command: "posts.publish", args: { id: "l1" } } }
      const first = await readRpc(await legacyRpc(server.url, "tools/call", params, { token: "human" }))
      assert.equal(first.error?.code, -32042, JSON.stringify(first))
      const elicitation = first.error.data.elicitations[0]
      assert.equal(elicitation.mode, "url")
      assert.equal(typeof elicitation.elicitationId, "string")
      assert.ok(elicitation.url.startsWith(PAGE))
      assert.deepEqual(await page(server, idOf(elicitation.url), "human", { decision: "approve" }), { ok: true })
      ran.length = 0
      const done = await readRpc(await legacyRpc(server.url, "tools/call", params, { token: "human" }))
      assert.deepEqual(done.result?.structuredContent, { published: "l1" })
      assert.deepEqual(ran, ["publish:l1"])
    })
  })

  test("HTTP API: url 입력 요청 = 428 inputRequired (url). 승인 후 재시도로 실행", async () => {
    const approval: ApprovalConfig = { surfaces: { http: "url" }, url: { page: (id) => `${PAGE}${id}` } }
    await withHttp({ registry, auth, approval, state: memoryState(), routes, api: { versions: { v1: { status: "current" } } } } as never, async (server) => {
      const base = new URL(server.url).origin
      const headers = { "content-type": "application/json", "mext-request": "1", authorization: "Bearer human" }
      const send = (extra: Record<string, string> = {}) =>
        fetch(`${base}/v1/actions/posts.publish`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify({ id: "h1" }) })
      const first = await send()
      assert.equal(first.status, 428)
      const body = (await first.json()) as any
      const request = body.inputRequired.requests["ask-0"]
      assert.equal(request.kind, "url")
      assert.deepEqual(await page(server, idOf(request.url), "human", { decision: "approve" }), { ok: true })
      ran.length = 0
      const responses = Buffer.from(JSON.stringify({ "ask-0": { action: "accept" } })).toString("base64url")
      const done = await send({ "mext-input-responses": responses })
      assert.equal(done.status, 200, await done.clone().text())
      assert.deepEqual(await done.json(), { published: "h1" })
      assert.deepEqual(ran, ["publish:h1"])
    })
  })
})

describe("approval.url.page 두 번째 인자 { publicUrl }", () => {
  const withPage = (page: NonNullable<ApprovalConfig["url"]>["page"]): ApprovalConfig => ({ surfaces: { mcp: "url" }, url: { page } })
  const pageOf = (publicUrl: URL | undefined, id: string) => `${publicUrl?.href ?? "https://fallback.example/"}approve/${id}`

  async function asked(approval: ApprovalConfig, publicUrl: string | undefined): Promise<string> {
    const urls: string[] = []
    await invoke(registry, "posts.publish", { id: "p1" }, on(human, memoryState(), { approval, ...(publicUrl ? { publicUrl } : {}), ask: asker(urls, () => false) })).catch(() => undefined)
    return urls[0]!
  }

  test("값 = 명령어 ctx.publicUrl 과 같은 규칙 (있음 = href 끝 /, 없음 = undefined), 1인자 함수 그대로", async () => {
    const approval = withPage((id, { publicUrl }) => pageOf(publicUrl, id))
    assert.match(await asked(approval, "https://pub.example.com"), /^https:\/\/pub\.example\.com\/approve\/[\w-]+$/)
    assert.match(await asked(approval, undefined), /^https:\/\/fallback\.example\/approve\/[\w-]+$/)
    assert.match(await asked(withPage((id) => `${PAGE}${id}`), "https://pub.example.com"), /^https:\/\/app\.example\/approve\/[\w-]+$/)
  })

  test("MCP HTTP: server.publicUrl 설정 = 위조 헤더에도 publicUrl 기준, 미설정 = 요청 origin", async () => {
    const approval = withPage((id, { publicUrl }) => pageOf(publicUrl, id))
    const options = { token: "human", meta: ELICIT_URL, headers: { "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "http" } }
    const args = { name: "execute", arguments: { command: "posts.publish", args: { id: "h1" } } }
    await withHttp({ registry, auth, approval, state: memoryState(), server: { publicUrl: "https://pub.example.com" } }, async (server) => {
      const first = await result<any>(await rpc(server.url, "tools/call", args, options))
      assert.match(first.inputRequests["ask-0"].params.url, /^https:\/\/pub\.example\.com\/approve\//)
    })
    await withHttp({ registry, auth, approval, state: memoryState() }, async (server) => {
      const first = await result<any>(await rpc(server.url, "tools/call", args, options))
      assert.ok(first.inputRequests["ask-0"].params.url.startsWith(`${new URL(server.url).origin}/approve/`), first.inputRequests["ask-0"].params.url)
    })
  })
})
