import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import {
  createRegistry,
  defineCommand,
  featureCatalog,
  loadConfig,
  mcpServerExtensions,
  memoryState,
  unauthenticated,
  type McpServerExtensions,
  type MextState,
  type Principal,
  type SettingsInput,
} from "@obov/mext"
import { startMcpHttpServer } from "@obov/mext"
import { call as rawCall, legacyRpc, readRpc, rpc, withHttp, type RpcOptions } from "./support/boundary.ts"
import { otherSettingValue, settingsReadProblems, settingsServerFindings } from "../packages/mext/src/settings.ts"

const call = async (url: string, tool: string, args: Record<string, unknown>, options?: RpcOptions): Promise<any> => rawCall(url, tool, args, options)

// structured settings (specs/extensions.md §3.3 com.openai/settings): 선언 검사 · capability · read · update · 저장 · ctx.settings · 시작 검사

const root = join(import.meta.dirname, "..")

const SETTINGS: SettingsInput = {
  schema: {
    properties: {
      hideCompleted: { type: "boolean", title: "Hide completed todos" },
      order: { type: "string", title: "Order", enum: ["added", "open-first"] },
      limit: { type: "integer", title: "Limit", minimum: 1, maximum: 50, multipleOf: 1 },
    },
  },
  values: { hideCompleted: false, order: "added", limit: 20 },
  layout: [{ kind: "group", title: "List", items: [{ kind: "property", property: "hideCompleted" }, { kind: "tool", tool: "prefs.show" }] }],
}

const PRINCIPALS: Record<string, Principal> = {
  ada: { id: "ada", kind: "token", scopes: [] },
  bob: { id: "bob", kind: "token", scopes: [] },
}

function auth({ authorization }: { authorization: string | undefined }): Principal {
  if (authorization === undefined) return { id: "anonymous", kind: "anonymous", scopes: [] }
  const principal = PRINCIPALS[authorization.replace(/^Bearer\s+/i, "")]
  if (!principal) throw unauthenticated("invalid_token")
  return principal
}

const commands = {
  "prefs.show": defineCommand({ description: "Show my settings", input: z.object({}), readOnly: true, execute: (_input, ctx) => ctx.settings() }),
  "prefs.need": defineCommand({ description: "Needs input", input: z.object({ x: z.string() }), readOnly: true, execute: () => 1 }),
}
const registry = createRegistry({ commands: Object.entries(commands).map(([id, command]) => ({ id, command })) })

function extensionsOf(settings: unknown): McpServerExtensions {
  return mcpServerExtensions({ mcp: { extensions: { "com.openai": { settings: settings as SettingsInput } } } })!
}

function parse(value: unknown): { success: boolean; messages: string[]; data?: any } {
  const parsed = featureCatalog().get("com.openai/settings")!.declare.safeParse(value)
  return parsed.success ? { success: true, messages: [], data: parsed.data } : { success: false, messages: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }
}

describe("com.openai/settings 선언", () => {
  test("정규형: schema.type · readTool · updateTool 기본값", () => {
    const { data } = parse(SETTINGS)
    assert.equal(data.schema.type, "object")
    assert.deepEqual([data.readTool, data.updateTool], ["settings.read", "settings.update"])
    assert.deepEqual(data.values, SETTINGS.values)
  })

  test("원문 원시 타입 · values 전부 · layout · 도구 이름 규칙 위반 = 문제", () => {
    const cases: [unknown, RegExp][] = [
      [{ ...SETTINGS, schema: { properties: { a: { type: "array", title: "A" } } }, values: { a: 1 } }, /schema\.properties\.a/],
      [{ ...SETTINGS, values: { hideCompleted: false, order: "added" } }, /values\.limit: is missing/],
      [{ ...SETTINGS, values: { ...SETTINGS.values, order: "newest" } }, /values\.order: must be one of "added", "open-first"/],
      [{ ...SETTINGS, values: { ...SETTINGS.values, limit: 99 } }, /values\.limit: must be at most 50/],
      [{ ...SETTINGS, values: { ...SETTINGS.values, extra: true } }, /values\.extra: is not a property/],
      [{ ...SETTINGS, layout: [{ kind: "group", title: "G", items: [{ kind: "property", property: "nope" }] }] }, /"nope" is not a property/],
      [
        { ...SETTINGS, layout: [{ kind: "group", title: "G", items: [{ kind: "property", property: "order" }, { kind: "property", property: "order" }] }] },
        /"order" appears twice in layout/,
      ],
      [{ ...SETTINGS, layout: [{ kind: "group", title: "G", items: [{ kind: "tool", tool: "x", title: "X" }] }] }, /layout/],
      [{ ...SETTINGS, schema: { properties: { s: { type: "string", title: "S", enum: [] } } }, values: { s: "" } }, /enum: must not be empty/],
      [{ ...SETTINGS, schema: { properties: { s: { type: "string", title: "S", pattern: "(" } } }, values: { s: "" } }, /pattern: must be a valid regular expression/],
      [{ ...SETTINGS, schema: { properties: { n: { type: "number", title: "N", minimum: 5, maximum: 1 } } }, values: { n: 3 } }, /minimum: must not exceed maximum/],
      [{ ...SETTINGS, schema: { properties: { "bad-key": { type: "boolean", title: "B" } } }, values: { "bad-key": true } }, /property names must match/],
      [{ ...SETTINGS, readTool: "same", updateTool: "same" }, /updateTool: must differ from readTool/],
      [{ ...SETTINGS, schema: { properties: {} }, values: {} }, /at least one property/],
    ]
    for (const [value, pattern] of cases) {
      const { success, messages } = parse(value)
      assert.equal(success, false, JSON.stringify(value))
      assert.ok(messages.some((m) => pattern.test(m)), `${pattern}: ${messages.join(" | ")}`)
    }
  })
})

describe("com.openai/settings 설정 (loadConfig)", () => {
  let tmp: string
  before(() => {
    tmp = mkdtempSync(join(tmpdir(), "mext-settings-config-"))
  })
  after(() => rmSync(tmp, { recursive: true, force: true }))

  const project = (name: string, body: string): string => {
    const dir = join(tmp, name)
    mkdirSync(dir)
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir")
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, type: "module" }))
    writeFileSync(join(dir, "mext.config.ts"), `import { defineConfig, memoryState } from "@obov/mext"\nexport default defineConfig(${body})\n`)
    return dir
  }
  const settings = JSON.stringify(SETTINGS)

  test("state 없음 · experimental 과 같은 키 · 모르는 key · scope 불일치 = 설정 오류", async () => {
    await assert.rejects(loadConfig(project("no-state", `{ mcp: { extensions: { "com.openai": { settings: ${settings} } } } }`)), /com\.openai\/settings needs state/)
    await assert.rejects(
      loadConfig(project("clash", `{ state: memoryState(), mcp: { capabilities: { experimental: { "openai/settings": {} } }, extensions: { "com.openai": { settings: ${settings} } } } }`)),
      /mcp\.capabilities\.experimental\["openai\/settings"\] is also written by mcp\.extensions/,
    )
    await assert.rejects(loadConfig(project("unknown", `{ mcp: { extensions: { "com.openai": { nope: true } } } }`)), /mcp\.extensions\["com\.openai"\]: unknown key "nope"/)
    await assert.rejects(
      loadConfig(project("scope", `{ mcp: { extensions: { "com.openai": { onboardingSkill: "x" } } } }`)),
      /mcp\.extensions\["com\.openai"\]\.onboardingSkill is a plugin feature \(mext\.config\.ts plugin\.extensions\)/,
    )
    await assert.rejects(loadConfig(project("bad-value", `{ state: memoryState(), mcp: { extensions: { "com.openai": { settings: { schema: { properties: {} }, values: {} } } } } }`)), /at least one property/)
  })

  test("정상 선언 = 로드 · mcpServerExtensions 정규형", async () => {
    const config = await loadConfig(project("ok", `{ state: memoryState(), mcp: { extensions: { "com.openai": { settings: ${settings} } } } }`))
    const out = mcpServerExtensions(config)!
    assert.deepEqual(out.capabilities, { "openai/settings": { readTool: "settings.read", updateTool: "settings.update" } })
    assert.equal(out.settings?.readTool, "settings.read")
    assert.equal(mcpServerExtensions({}), undefined)
  })
})

describe("com.openai/settings 서버", () => {
  let state: Required<MextState>
  const extensions = extensionsOf(SETTINGS)
  const serve = (run: (url: string) => Promise<void>, more: Record<string, unknown> = {}) =>
    withHttp({ registry, tools: "command", auth, state, extensions, ...more }, ({ url }) => run(url))
  before(() => {
    state = memoryState()
  })

  test("capability = discover extensions + experimental, 2025 initialize 도 같은 값", async () => {
    await serve(async (url) => {
      const discovered = await readRpc(await rpc(url, "server/discover"))
      const expected = { readTool: "settings.read", updateTool: "settings.update" }
      assert.deepEqual(discovered.result.capabilities.extensions["openai/settings"], expected)
      assert.deepEqual(discovered.result.capabilities.experimental["openai/settings"], expected)
      const init = await readRpc(await legacyRpc(url, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } }))
      assert.deepEqual(init.result.capabilities.experimental["openai/settings"], expected)
    })
  })

  test("tools/list: 명령어 도구 뒤 read · update (원문 inputSchema · outputSchema · annotations)", async () => {
    await serve(async (url) => {
      const listed = await readRpc(await rpc(url, "tools/list"))
      const names = listed.result.tools.map((t: any) => t.name)
      assert.deepEqual(names.slice(-2), ["settings.read", "settings.update"])
      const read = listed.result.tools.find((t: any) => t.name === "settings.read")
      assert.deepEqual(read.inputSchema, { type: "object", additionalProperties: false })
      assert.equal(read.annotations.readOnlyHint, true)
      assert.deepEqual(read.outputSchema.required, ["schema", "values"])
      const update = listed.result.tools.find((t: any) => t.name === "settings.update")
      assert.deepEqual(update.inputSchema.required, ["set"])
      assert.equal(update.inputSchema.properties.set.minProperties, 1)
      assert.deepEqual(update.inputSchema.properties.set.properties.order, { type: "string", title: "Order", enum: ["added", "open-first"] })
      assert.deepEqual(update.outputSchema.required, ["values"])
    })
  })

  test("read = 기본값 · layout, update = 주체별 저장 · 전부 반환, ctx.settings = 같은 값", async () => {
    await serve(async (url) => {
      const read = await call(url, "settings.read", {}, { token: "ada" })
      assert.equal(read.isError, undefined)
      assert.deepEqual(read.structuredContent.values, SETTINGS.values)
      assert.deepEqual(read.structuredContent.layout, SETTINGS.layout)
      assert.equal(read.structuredContent.schema.type, "object")
      assert.deepEqual(JSON.parse(read.content[0].text), read.structuredContent)

      const updated = await call(url, "settings.update", { set: { hideCompleted: true, order: "open-first" } }, { token: "ada" })
      assert.deepEqual(updated.structuredContent, { values: { hideCompleted: true, order: "open-first", limit: 20 } })
      assert.deepEqual((await call(url, "settings.read", {}, { token: "ada" })).structuredContent.values, { hideCompleted: true, order: "open-first", limit: 20 })
      // 다른 주체 = 기본값
      assert.deepEqual((await call(url, "settings.read", {}, { token: "bob" })).structuredContent.values, SETTINGS.values)
      // ctx.settings
      assert.deepEqual((await call(url, "prefs.show", {}, { token: "ada" })).structuredContent, { hideCompleted: true, order: "open-first", limit: 20 })
      // 저장 = 기본값과 다른 값만, 기본값으로 되돌리면 키 삭제
      assert.deepEqual(JSON.parse((await state.store.get("mext:settings:ada"))!), { hideCompleted: true, order: "open-first" })
      await call(url, "settings.update", { set: { hideCompleted: false, order: "added" } }, { token: "ada" })
      assert.equal(await state.store.get("mext:settings:ada"), undefined)
    })
  })

  test("update 검사 = INVALID_ARGUMENT (저장 없음), ANONYMOUS = UNAUTHENTICATED · read = 기본값", async () => {
    await serve(async (url) => {
      const cases: [Record<string, unknown>, RegExp][] = [
        [{ set: {} }, /set: must change at least one setting/],
        [{}, /set: required/],
        [{ set: { nope: true } }, /set\.nope: is not a setting/],
        [{ set: { order: "newest" } }, /set\.order: must be one of/],
        [{ set: { limit: 1.5 } }, /set\.limit: must be an integer/],
        [{ set: { limit: 0 } }, /set\.limit: must be at least 1/],
        [{ set: { hideCompleted: "yes" } }, /set\.hideCompleted: must be a boolean/],
        [{ set: { hideCompleted: true }, extra: 1 }, /extra: unknown argument/],
      ]
      for (const [args, pattern] of cases) {
        const result = await call(url, "settings.update", args, { token: "bob" })
        assert.equal(result.isError, true, JSON.stringify(args))
        assert.equal(result.structuredContent.error.code, "INVALID_ARGUMENT")
        assert.match(result.structuredContent.error.message, pattern)
      }
      assert.equal(await state.store.get("mext:settings:bob"), undefined)
      const readWithArgs = await call(url, "settings.read", { x: 1 }, { token: "bob" })
      assert.equal(readWithArgs.structuredContent.error.code, "INVALID_ARGUMENT")
      const anonymous = await call(url, "settings.update", { set: { hideCompleted: true } })
      assert.equal(anonymous.structuredContent.error.code, "UNAUTHENTICATED")
      assert.deepEqual((await call(url, "settings.read", {})).structuredContent.values, SETTINGS.values)
    })
  })

  test("저장값: 깨진 JSON = 전부 기본값, 선언에 없는 키 · 규칙 밖 값 = 그 키만 기본값", async () => {
    await serve(async (url) => {
      await state.store.set("mext:settings:bob", "not json", { ttlMs: 60_000 })
      assert.deepEqual((await call(url, "settings.read", {}, { token: "bob" })).structuredContent.values, SETTINGS.values)
      await state.store.set("mext:settings:bob", JSON.stringify({ gone: 1, order: "newest", limit: 5 }), { ttlMs: 60_000 })
      assert.deepEqual((await call(url, "settings.read", {}, { token: "bob" })).structuredContent.values, { ...SETTINGS.values, limit: 5 })
    })
  })

  test("선언 없는 서버 = capability · 도구 없음 (지금과 같다)", async () => {
    await withHttp({ registry, tools: "command", auth, state }, async ({ url }) => {
      const discovered = await readRpc(await rpc(url, "server/discover"))
      assert.equal(discovered.result.capabilities.extensions?.["openai/settings"], undefined)
      assert.equal(discovered.result.capabilities.experimental, undefined)
      const listed = await readRpc(await rpc(url, "tools/list"))
      assert.deepEqual(listed.result.tools.map((t: any) => t.name), ["prefs.need", "prefs.show"])
      assert.deepEqual((await call(url, "prefs.show", {}, { token: "ada" })).structuredContent, {})
    })
  })

  test("시작 검사: state 없음 · 도구 이름 충돌 · layout tool 없음 · {} 를 받지 못함 · settings 도구 = 시작 실패", async () => {
    const start = (more: Record<string, unknown>) => startMcpHttpServer({ registry, tools: "command", auth, state, extensions, server: { port: 0 }, ...more } as never)
    await assert.rejects(start({ state: undefined }), /com\.openai\/settings needs state/)
    await assert.rejects(start({ extensions: extensionsOf({ ...SETTINGS, readTool: "prefs.show", layout: [] }) }), /tool name prefs\.show is already used by another tool/)
    await assert.rejects(
      start({ extensions: extensionsOf({ ...SETTINGS, layout: [{ kind: "group", title: "G", items: [{ kind: "tool", tool: "prefs.nope" }] }] }) }),
      /layout tool prefs\.nope is not a tool of this server/,
    )
    await assert.rejects(
      start({ extensions: extensionsOf({ ...SETTINGS, layout: [{ kind: "group", title: "G", items: [{ kind: "tool", tool: "prefs.need" }] }] }) }),
      /layout tool prefs\.need: hosts call it with \{\}, but its input requires a value/,
    )
    await assert.rejects(
      start({ extensions: extensionsOf({ ...SETTINGS, layout: [{ kind: "group", title: "G", items: [{ kind: "tool", tool: "settings.update" }] }] }) }),
      /layout tool settings\.update is a settings tool/,
    )
    // execute 노출 = 명령어 도구 없음 (ui 명령어만)
    await assert.rejects(start({ tools: "execute" }), /layout tool prefs\.show is not a tool of this server/)
  })
})

describe("settings 실서버 점검 (mext test, 모양을 가정하지 않음)", () => {
  const read = { name: "s.read", inputSchema: { type: "object" }, annotations: { readOnlyHint: true }, outputSchema: { type: "object", required: ["schema", "values"] } }
  const update = { name: "s.update", inputSchema: { type: "object", properties: { set: { type: "object" } }, required: ["set"] } }
  const caps = (value: unknown, place = "extensions") => ({ [place]: { "openai/settings": value } })

  test("광고 = extensions 없으면 experimental. 도구 이름 · 목록 없음 = fail, 도구 모양 = warn", () => {
    assert.deepEqual(settingsServerFindings({}, [read, update]), { fail: [], warn: [] })
    assert.deepEqual(settingsServerFindings(caps({ readTool: "s.read", updateTool: "s.update" }, "experimental"), [read, update]), { fail: [], warn: [] })
    assert.deepEqual(settingsServerFindings(caps({ readTool: "s.read", updateTool: "s.gone" }), [read, update]).fail, ["updateTool s.gone is not in tools/list"])
    assert.deepEqual(settingsServerFindings(caps({ readTool: " ", updateTool: "s.update" }), [read, update]).fail, ["readTool must be a non-blank tool name"])
    const bare = settingsServerFindings(caps({ readTool: "r", updateTool: "u" }), [{ name: "r", inputSchema: { required: ["x"] } }, { name: "u", inputSchema: {} }])
    assert.deepEqual(bare.warn.map((w) => `${w.tool}: ${w.message}`), [
      "r: hosts call the read tool with {}, but inputSchema requires x",
      "r: the read tool should be read-only (annotations.readOnlyHint is not true)",
      "r: the read tool must declare an outputSchema (SettingsReadResult)",
      "u: inputSchema has no set object (SettingsUpdateArguments)",
    ])
  })

  test("read 결과 모양: 원시 타입 · title · values 전부 · 규칙 · layout 참조", () => {
    const tools = [read, update, { name: "app.open", inputSchema: {} }, { name: "app.need", inputSchema: { required: ["id"] } }]
    assert.deepEqual(settingsReadProblems({ schema: { properties: { a: { type: "boolean", title: "A" } } }, values: { a: true } }, tools), [])
    assert.deepEqual(
      settingsReadProblems(
        {
          schema: { properties: { a: { type: "object", title: "A" }, b: { type: "integer" }, c: { type: "string", title: "C", enum: ["x"] } } },
          values: { b: 1.5, c: "y" },
          layout: [{ kind: "group", title: "G", items: [{ kind: "property", property: "z" }, { kind: "tool", tool: "app.gone" }, { kind: "tool", tool: "app.need" }, { kind: "tool", tool: "app.open" }] }, { title: "no kind" }],
        },
        tools,
      ),
      [
        'schema.properties.a: type "object" is not boolean · string · number · integer',
        "schema.properties.b: title is missing",
        "values.b must be an integer",
        'values.c must be one of "x"',
        "layout[0]: property z is not in schema.properties",
        "layout[0]: tool app.gone is not in tools/list",
        "layout[0]: tool app.need is called with {}, but inputSchema requires id",
        'layout[1] must be { kind: "group", title, items }',
      ],
    )
    assert.deepEqual(settingsReadProblems(undefined, tools), ["read result has no structuredContent object"])
  })

  test("왕복 값: boolean 반대 · enum 다른 값 · 범위 안 다른 값 · 그 외 같은 값", () => {
    assert.equal(otherSettingValue({ type: "boolean" }, false), true)
    assert.equal(otherSettingValue({ type: "string", enum: ["a", "b"] }, "a"), "b")
    assert.equal(otherSettingValue({ type: "string" }, "x"), "x")
    assert.equal(otherSettingValue({ type: "integer", maximum: 5 }, 5), 4)
    assert.equal(otherSettingValue({ type: "number", multipleOf: 0.5 }, 1), 1.5)
    assert.equal(otherSettingValue({ type: "integer", minimum: 3, maximum: 3 }, 3), 3)
  })
})
