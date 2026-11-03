import { test } from "node:test"
import assert from "node:assert/strict"
import { VERSION } from "@obov/mext"

test("workspace 패키지 @obov/mext 를 이름으로 import", () => {
  assert.equal(typeof VERSION, "string")
})
