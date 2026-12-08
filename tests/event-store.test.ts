import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { eventStoreConformance, memoryEventStore } from "@obov/mext/testing"

// EventStore 계약 (specs/mext.md §11.3 'EventStore 계약' · 'Conformance')
describe("memoryEventStore conformance (durable: false)", () => {
  test("durable = false", () => assert.equal(memoryEventStore().durable, false))
  for (const c of eventStoreConformance(() => memoryEventStore())) test(c.name, () => c.run())
})
