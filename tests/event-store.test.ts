import { after, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { eventStoreConformance, memoryEventStore } from "@obov/mext/testing"
import { sqliteEventStore } from "./support/sqlite-event-store.ts"

// EventStore 계약 (specs/mext.md §11.3 'EventStore 계약' · 'Conformance')
describe("memoryEventStore conformance (durable: false)", () => {
  test("durable = false", () => assert.equal(memoryEventStore().durable, false))
  for (const c of eventStoreConformance(() => memoryEventStore())) test(c.name, () => c.run())
})

// SQLite 참조 구현 (tests 전용). 같은 name = 같은 db 파일 = 재시작 · 두 인스턴스 시나리오
describe("sqliteEventStore conformance (durable: true)", () => {
  const dir = mkdtempSync(join(tmpdir(), "mext-event-store-"))
  const opened: { close(): void }[] = []
  after(() => {
    for (const store of opened) store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const create = (name?: string) => {
    const store = sqliteEventStore(join(dir, `${name ?? randomUUID()}.db`))
    opened.push(store)
    return store
  }
  test("durable = true", () => assert.equal(create().durable, true))
  for (const c of eventStoreConformance(create, { durable: true })) test(c.name, () => c.run())

  // G5 를 실제 프로세스 경쟁으로 (인스턴스 경쟁은 suite 가, 여기는 OS 프로세스 4개가 같은 파일에서 claim)
  test("G5 프로세스 4개 동시 claim = Delivery 당 lease 1 · 모두 소진", async () => {
    const T0 = 1_700_000_000_000
    const path = join(dir, `${randomUUID()}.db`)
    const store = sqliteEventStore(path)
    opened.push(store)
    const subs = Array.from({ length: 40 }, (_, i) => `s${i}`)
    for (const id of subs) {
      await store.upsertSubscription({ id, owner: "o", name: "e", args: {}, principal: null, delivery: {}, createdAt: T0, expiresAt: T0 + 3_600_000 }, T0)
    }
    for (const e of ["e1", "e2"]) {
      await store.appendEvent({ id: e, name: "e", payload: {}, hash: e, at: T0 }, T0)
      await store.fanout(e, subs, T0)
    }
    const worker = fileURLToPath(new URL("./support/sqlite-claim-worker.ts", import.meta.url))
    const runs = await Promise.all(
      Array.from({ length: 4 }, () => promisify(execFile)(process.execPath, [worker, path, String(T0)], { env: process.env })),
    )
    const ids = runs.flatMap((run) => JSON.parse(run.stdout) as string[])
    assert.equal(ids.length, 80)
    assert.equal(new Set(ids).size, 80)
  })
})
