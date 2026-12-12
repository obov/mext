import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { createClient } from "@obov/mext/client"

// 구독 선택적 재연결 (specs/client.md §2.4 reconnect) — 옵션 검증 (요청 전 TypeError)

describe("subscribe reconnect 옵션 검증", () => {
  // 닿지 않는 주소: 검증이 요청 전이면 연결 오류가 아니라 TypeError
  let requested = 0
  const client = createClient({
    url: "http://127.0.0.1:1/mcp",
    fetch: (async () => {
      requested++
      throw new Error("must not be called")
    }) as typeof fetch,
  })
  const bad: Array<[string, unknown]> = [
    ["reconnect 문자열", "yes"],
    ["reconnect 배열", []],
    ["reconnect null", null],
    ["initialDelayMs 0", { initialDelayMs: 0 }],
    ["initialDelayMs 음수", { initialDelayMs: -1 }],
    ["initialDelayMs NaN", { initialDelayMs: Number.NaN }],
    ["initialDelayMs Infinity", { initialDelayMs: Infinity }],
    ["initialDelayMs 2^31", { initialDelayMs: 2 ** 31 }],
    ["initialDelayMs 문자열", { initialDelayMs: "1" }],
    ["maxDelayMs 0", { maxDelayMs: 0 }],
    ["maxDelayMs 2^31", { maxDelayMs: 2 ** 31 }],
    ["maxDelayMs < initialDelayMs", { initialDelayMs: 1000, maxDelayMs: 999 }],
    ["maxDelayMs < 기본 initialDelayMs", { maxDelayMs: 100 }],
    ["multiplier < 1", { multiplier: 0.5 }],
    ["multiplier NaN", { multiplier: Number.NaN }],
    ["multiplier Infinity", { multiplier: Infinity }],
    ["jitter 숫자", { jitter: 1 }],
    ["maxAttempts 음수", { maxAttempts: -1 }],
    ["maxAttempts 소수", { maxAttempts: 1.5 }],
    ["maxAttempts NaN", { maxAttempts: Number.NaN }],
    ["maxAttempts 문자열", { maxAttempts: "3" }],
    ["shouldRetry 비함수", { shouldRetry: true }],
    ["target 비함수", { target: {} }],
    ["onResubscribe 비함수", { onResubscribe: "x" }],
    ["onStatus 비함수", { onStatus: 1 }],
  ]
  for (const [name, reconnect] of bad) {
    test(`무효 ${name} = TypeError, 요청 전`, async () => {
      await assert.rejects(client.subscribe(["docs://readme"], { reconnect: reconnect as never }), TypeError)
      assert.equal(requested, 0)
    })
  }

  test("유효 값은 검증을 통과해 요청까지 간다 (true · false · 경계값 · Infinity · 0)", async () => {
    const ok: unknown[] = [
      true,
      false,
      {},
      { initialDelayMs: 1, maxDelayMs: 1, multiplier: 1, jitter: false, maxAttempts: 0 },
      { initialDelayMs: 2 ** 31 - 1, maxDelayMs: 2 ** 31 - 1, maxAttempts: Infinity },
      { shouldRetry: () => true, target: () => ({}), onResubscribe() {}, onStatus() {} },
    ]
    for (const reconnect of ok) {
      const before = requested
      await assert.rejects(client.subscribe(["docs://readme"], { reconnect: reconnect as never }), (e: unknown) => !(e instanceof TypeError))
      assert.equal(requested, before + 1)
    }
  })
})
