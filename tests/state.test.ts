import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadConfig, memoryState } from "@obov/mext"

describe("memoryState", () => {
  test("store: get · set · delete · ttl 만료", async () => {
    let t = 1_000
    const { store } = memoryState({ now: () => t })
    assert.equal(await store.get("mext:a"), undefined)
    await store.set("mext:a", "1", { ttlMs: 100 })
    assert.equal(await store.get("mext:a"), "1")
    await store.set("mext:a", "2", { ttlMs: 100 })
    assert.equal(await store.get("mext:a"), "2")
    t += 99
    assert.equal(await store.get("mext:a"), "2")
    t += 1
    assert.equal(await store.get("mext:a"), undefined)
    await store.set("mext:b", "x", { ttlMs: 10 })
    await store.delete("mext:b")
    assert.equal(await store.get("mext:b"), undefined)
    await assert.rejects(store.set("mext:c", "x", { ttlMs: 0 }), RangeError)
  })

  test("bus: publish → 같은 채널 구독자만 · 해제 후 미수신 · 구독자 예외 비전파", async () => {
    const { bus } = memoryState()
    const got: string[] = []
    const other: string[] = []
    const off = await bus.subscribe("mext:x", (m) => got.push(m))
    await bus.subscribe("mext:y", (m) => other.push(m))
    const offThrow = await bus.subscribe("mext:x", () => {
      throw new Error("boom")
    })
    await bus.publish("mext:x", "one")
    await off()
    await offThrow()
    await bus.publish("mext:x", "two")
    assert.deepEqual(got, ["one"])
    assert.deepEqual(other, [])
  })

  test("인스턴스마다 독립", async () => {
    const a = memoryState()
    const b = memoryState()
    await a.store.set("mext:k", "v", { ttlMs: 1000 })
    assert.equal(await b.store.get("mext:k"), undefined)
  })
})

describe("설정 state 검증", () => {
  const cases: [string, RegExp][] = [
    ["42", /state must be an object/],
    ["{}", /state\.store must be an object/],
    ["{ store: { get() {}, set() {} } }", /state\.store\.delete must be a function/],
    ["{ store: { get() {}, set() {}, delete() {} }, bus: { publish() {} } }", /state\.bus\.subscribe must be a function/],
    ["{ store: { get() {}, set() {}, delete() {} }, extra: 1 }", /unknown state key: extra/],
  ]
  test("형식 오류 = 설정 오류 · { store, bus } 통과", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mext-state-config-"))
    try {
      for (const [i, [state, message]] of cases.entries()) {
        const sub = join(dir, String(i))
        mkdirSync(sub)
        writeFileSync(join(sub, "mext.config.ts"), `export default { state: ${state} }\n`)
        await assert.rejects(loadConfig(sub), (e: Error) => e instanceof TypeError && message.test(e.message), state)
      }
      const ok = join(dir, "ok")
      mkdirSync(ok)
      writeFileSync(
        join(ok, "mext.config.ts"),
        "export default { state: { store: { get() {}, set() {}, delete() {} }, bus: { publish() {}, subscribe() {} } } }\n",
      )
      const config = await loadConfig(ok)
      assert.equal(typeof config.state?.store.get, "function")
      assert.equal(typeof config.state?.bus?.publish, "function")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
