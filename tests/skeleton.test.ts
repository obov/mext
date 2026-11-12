import { test } from "node:test"
import assert from "node:assert/strict"
import { mextVersion, VERSION } from "@obov/mext"

test("workspace 패키지 @obov/mext 를 이름으로 import", () => {
  assert.equal(typeof VERSION, "string")
})

test("VERSION 상수 = package.json version (버전 올릴 때 함께)", () => {
  assert.equal(VERSION, mextVersion())
})
