import { after, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { createPublisher, createRegistry, defineCommand, defineEvent, invoke, localPrincipal, type EventStore, type MextEvent } from "@obov/mext"
import { memoryEventStore } from "@obov/mext/testing"
import { eventHash } from "../packages/mext/src/events/hash.ts"
import { serverEventOf } from "../packages/mext/src/events/publish.ts"
import { sqliteEventStore } from "./support/sqlite-event-store.ts"

// 요청 밖 발행 (spec §11.3 '요청 밖 발행'): publish(def, payload, { source, principal?, id? }) → { id, status }.
// 성공 = persisted. 저장 실패 · conflict = reject. config.events.sink 로 보내지 않는다

const todoCreated = defineEvent({
  name: "todo.created",
  payload: z.object({ id: z.string(), owner: z.string(), text: z.string().trim() }),
})
const PAYLOAD = { id: "t1", owner: "local:alice", text: " milk " }

const dir = mkdtempSync(join(tmpdir(), "mext-event-publish-"))
after(() => rmSync(dir, { recursive: true, force: true }))

const stores: [string, () => EventStore][] = [
  ["memoryEventStore", () => memoryEventStore()],
  ["sqliteEventStore (durable)", () => sqliteEventStore(join(dir, `${crypto.randomUUID()}.db`))],
]

for (const [label, create] of stores) {
  describe(`publish · ${label}`, () => {
    test("appended: 스키마 통과 값 · hash · origin server 메타를 저장한다. id 생략 = evt_<uuid>", async () => {
      const store = create()
      const publish = createPublisher(store)
      const alice = localPrincipal("alice")
      const result = await publish(todoCreated, PAYLOAD, { source: "cron:import", principal: alice })
      assert.equal(result.status, "appended")
      assert.match(result.id, /^evt_[0-9a-f-]{36}$/)
      const stored = await store.getEvent(result.id)
      assert.ok(stored)
      assert.equal(stored.name, "todo.created")
      assert.deepEqual(stored.payload, { id: "t1", owner: "local:alice", text: "milk" })
      assert.equal(stored.hash, eventHash("todo.created", { text: "milk", owner: "local:alice", id: "t1" }))
      const server = serverEventOf(stored)
      assert.ok(server)
      assert.equal(server.origin, "server")
      assert.equal(server.source, "cron:import")
      assert.equal(server.principal?.id, alice.id)
      // fan-out 은 worker 몫: 발행 직후 = fan-out 미완료
      assert.deepEqual((await store.pendingFanouts(10)).map((e) => e.id), [result.id])
      const second = await publish(todoCreated, PAYLOAD, { source: "cron:import" })
      assert.notEqual(second.id, result.id)
    })

    test("같은 id · 같은 내용 = duplicate (1건). 다른 내용 = conflict reject", async () => {
      const store = create()
      const publish = createPublisher(store)
      assert.deepEqual(await publish(todoCreated, PAYLOAD, { source: "webhook:x", id: "import:1" }), { id: "import:1", status: "appended" })
      // trim 뒤 같은 값 · 다른 source = 같은 내용 (hash = name · payload)
      assert.deepEqual(await publish(todoCreated, { ...PAYLOAD, text: "milk" }, { source: "retry", id: "import:1" }), { id: "import:1", status: "duplicate" })
      await assert.rejects(publish(todoCreated, { ...PAYLOAD, text: "eggs" }, { source: "webhook:x", id: "import:1" }), (error: Error) => {
        assert.match(error.message, /^mext: event import:1 \(todo\.created\) conflicts with a stored event/)
        assert.doesNotMatch(error.message, /eggs|milk/)
        return true
      })
      assert.equal((await store.pendingFanouts(10)).length, 1)
    })
  })
}

describe("publish 검증 · 저장 실패", () => {
  const publish = createPublisher(memoryEventStore())

  test("형식 오류 = TypeError (저장하지 않는다)", async () => {
    await assert.rejects(publish(todoCreated, { id: 1 } as never, { source: "x" }), (e: Error) => e instanceof TypeError && /payload for "todo\.created" does not match its schema: id:/.test(e.message))
    await assert.rejects(publish({ name: "todo.created", payload: todoCreated.payload } as never, PAYLOAD, { source: "x" }), /def must be a defineEvent result/)
    await assert.rejects(publish(todoCreated, PAYLOAD, { source: " " }), /source must be a non-empty string/)
    await assert.rejects(publish(todoCreated, PAYLOAD, undefined as never), /options \(\{ source \}\) are required/)
    await assert.rejects(publish(todoCreated, PAYLOAD, { source: "x", id: "" }), /id must be a non-empty string/)
    await assert.rejects(publish(todoCreated, PAYLOAD, { source: "x", id: "a".repeat(201) }), /at most 200/)
    assert.throws(() => createPublisher({} as never), /store must be an EventStore/)
    // @ts-expect-error payload 타입 = 정의의 payload
    if (Math.random() > 2) await publish(todoCreated, { id: 1 }, { source: "x" })
  })

  test("저장 실패 = reject (payload 없는 메시지, cause 유지)", async () => {
    const cause = new Error("db down")
    const failing = { ...memoryEventStore(), appendEvent: async () => Promise.reject(cause) } as EventStore
    await assert.rejects(createPublisher(failing)(todoCreated, PAYLOAD, { source: "x", id: "e1" }), (error: Error) => {
      assert.equal(error.message, "mext: event e1 (todo.created) was not persisted: db down")
      assert.equal(error.cause, cause)
      return true
    })
  })

  test("config.events.sink 로 보내지 않는다 (명령 이벤트만 sink)", async () => {
    const received: MextEvent[] = []
    const noop = defineCommand({ description: "noop", input: z.object({}), events: [todoCreated], execute: () => null })
    const registry = createRegistry({ commands: [{ id: "noop", command: noop }] })
    const store = memoryEventStore()
    await createPublisher(store)(todoCreated, PAYLOAD, { source: "x" })
    await invoke(registry, "noop", {}, { principal: localPrincipal("alice"), events: { sink: (event) => void received.push(event) } })
    assert.deepEqual(received, [])
  })
})
