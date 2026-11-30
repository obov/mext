import { describe, test } from "node:test"
import assert from "node:assert/strict"
import {
  createHostFile,
  fileInput,
  handleHostResource,
  HOST_RESOURCE_MAX_BYTES,
  isHostResourceRequest,
} from "../packages/mext/src/inspect/host-resource.js"

// file entrypoint 모의 열기 (specs/extensions.md §7) 단계 4: 화면의 host-resource:// 요청을 inspector 가 처리 (apps-panel.js 가 묶는 모듈)

const STL = "solid hex-bolt\nendsolid hex-bolt\n"
const open = (bytes: Uint8Array | string = STL) => createHostFile({ name: "hex-bolt.stl", bytes: typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes, mimeType: "model/stl", n: 3 })
let id = 0
const req = (method: string, params: Record<string, unknown>) => ({ jsonrpc: "2.0" as const, id: ++id, method, params })

describe("host-resource (inspector 가 호스트로서 처리)", () => {
  test("FileInput = { file: { name, resourceUri } }. 가로챌 요청 = id 있는 resources/read · subscribe · unsubscribe · openai/resources/write + host-resource:// URI", () => {
    const file = open()
    assert.deepEqual(fileInput(file), { file: { name: "hex-bolt.stl", resourceUri: "host-resource://mext-inspect/3" } })
    assert.equal(isHostResourceRequest(req("resources/read", { uri: file.uri })), true)
    assert.equal(isHostResourceRequest(req("openai/resources/write", { uri: "host-resource://other", text: "" })), true)
    assert.equal(isHostResourceRequest(req("resources/read", { uri: "ui://todo/x" })), false)
    assert.equal(isHostResourceRequest(req("tools/call", { uri: file.uri })), false)
    assert.equal(isHostResourceRequest({ jsonrpc: "2.0", method: "resources/read", params: { uri: file.uri } }), false)
  })

  test("resources/read: UTF-8 = text, 아니면 blob. representation 요청 우선. content item _meta[\"openai/resource\"] = { etag, writable }", () => {
    const file = open()
    const read = (f = file, meta?: Record<string, unknown>) => handleHostResource(f, req("resources/read", { uri: f.uri, ...(meta ? { _meta: { "openai/resource": meta } } : {}) })).response.result as { contents: Record<string, unknown>[] }
    assert.deepEqual(read().contents, [{ uri: file.uri, mimeType: "model/stl", text: STL, _meta: { "openai/resource": { etag: "v1", writable: true } } }])
    assert.deepEqual(read(file, { representation: "blob" }).contents[0]!.blob, Buffer.from(STL).toString("base64"))
    const binary = open(new Uint8Array([0xff, 0x00, 0xfe]))
    assert.deepEqual(read(binary).contents[0]!.blob, "/wD+")
    assert.equal(typeof read(binary, { representation: "text" }).contents[0]!.text, "string")
  })

  test("subscribe → write = saved (etag 증가) + notifications/resources/updated. ifMatch 불일치 = conflict · 상한 = too-large · unsubscribe 뒤 알림 없음", () => {
    const file = open()
    assert.deepEqual(handleHostResource(file, req("resources/subscribe", { uri: file.uri })).response.result, {})
    const saved = handleHostResource(file, req("openai/resources/write", { uri: file.uri, text: "solid edited\n", ifMatch: "v1" }))
    assert.deepEqual(saved.response.result, { outcome: "saved", etag: "v2" })
    assert.deepEqual(saved.notification, { jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri: file.uri } })
    assert.equal(new TextDecoder().decode(file.bytes), "solid edited\n")
    assert.deepEqual(handleHostResource(file, req("openai/resources/write", { uri: file.uri, text: "x", ifMatch: "v1" })).response.result, { outcome: "conflict", etag: "v2" })
    assert.deepEqual(handleHostResource(file, req("openai/resources/write", { uri: file.uri, blob: Buffer.from("AB").toString("base64") })).response.result, { outcome: "saved", etag: "v3" })
    assert.deepEqual(file.bytes, new Uint8Array([65, 66]))
    const big = handleHostResource(file, req("openai/resources/write", { uri: file.uri, text: "x".repeat(HOST_RESOURCE_MAX_BYTES + 1) }))
    assert.deepEqual(big.response.result, { outcome: "too-large", maxBytes: HOST_RESOURCE_MAX_BYTES })
    assert.equal(file.version, 3)
    handleHostResource(file, req("resources/unsubscribe", { uri: file.uri }))
    assert.equal(handleHostResource(file, req("openai/resources/write", { uri: file.uri, text: "y" })).notification, undefined)
    assert.equal(handleHostResource(file, req("openai/resources/write", { uri: file.uri })).response.error?.code, -32602)
    assert.equal(handleHostResource(file, req("openai/resources/write", { uri: file.uri, text: "a", blob: "YQ==" })).response.error?.code, -32602)
  })

  test("열린 파일이 아닌 URI = 오류 응답 + problem (서버로 보내지 않는다). 파일 없는 화면도 같다", () => {
    const file = open()
    const other = handleHostResource(file, req("resources/read", { uri: "host-resource://mext-inspect/9" }))
    assert.equal(other.response.error?.code, -32002)
    assert.match(other.problem!, /^resources\/read host-resource:\/\/mext-inspect\/9: not the opened file/)
    assert.ok(handleHostResource(undefined, req("openai/resources/write", { uri: file.uri, text: "x" })).problem)
  })
})
