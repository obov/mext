// file entrypoint 모의 열기 (specs/extensions.md §7): 화면 → 호스트 요청 중 host-resource:// (호스트 불투명 URI) 를 inspector 가 처리한다.
// ChatGPT 와 같이 서버로 보내지 않는다. apps-panel.js 가 묶고 (브라우저), 테스트가 직접 import 한다 (Node). 의존 없음

export const HOST_RESOURCE_SCHEME = "host-resource://"
export const RESOURCE_META_KEY = "openai/resource"
/** 가로채는 method (OpenAI MCP extensions "File Extension Entrypoint") */
export const HOST_RESOURCE_METHODS = ["resources/read", "resources/subscribe", "resources/unsubscribe", "openai/resources/write"]
/** openai/resources/write 상한 (UTF-8 text · base64 디코드 blob 바이트) */
export const HOST_RESOURCE_MAX_BYTES = 10 * 1024 * 1024
const NOT_FOUND = -32002
const INVALID_PARAMS = -32602

/** 열린 파일 하나. n = 같은 inspector 페이지 안 순번 */
export function createHostFile({ name, bytes, mimeType, n = 1 }) {
  return { uri: `${HOST_RESOURCE_SCHEME}mext-inspect/${n}`, name, mimeType, bytes: new Uint8Array(bytes), version: 1, subscribed: false, writes: 0 }
}

/** 호스트가 도구 · 화면에 주는 인자 (FileInput) */
export function fileInput(file) {
  return { file: { name: file.name, resourceUri: file.uri } }
}

export function etagOf(file) {
  return `v${file.version}`
}

/** 가로챌 요청인가: id 있는 JSON-RPC 요청 · 대상 method · params.uri 가 host-resource:// */
export function isHostResourceRequest(message) {
  if (!message || typeof message !== "object" || message.id === undefined || typeof message.method !== "string") return false
  if (!HOST_RESOURCE_METHODS.includes(message.method)) return false
  const uri = message.params && message.params.uri
  return typeof uri === "string" && uri.startsWith(HOST_RESOURCE_SCHEME)
}

/**
 * 요청 하나 처리 → { response, notification?, problem? }. problem = 메시지 기록에 fail 로 표시할 이유
 * (이 화면이 연 파일이 아닌 URI = 실제 호스트도 거부한다. 서버로 보내지 않는다)
 */
export function handleHostResource(file, message) {
  const reply = (result) => ({ jsonrpc: "2.0", id: message.id, result })
  const fail = (code, text) => ({ jsonrpc: "2.0", id: message.id, error: { code, message: text } })
  const params = message.params || {}
  if (!file || params.uri !== file.uri) {
    return {
      response: fail(NOT_FOUND, `Resource not found: ${params.uri} (not the file this view was opened with)`),
      problem: `${message.method} ${params.uri}: not the opened file (answered by the inspector, not sent to the server)`,
    }
  }
  switch (message.method) {
    case "resources/read": {
      const meta = params._meta && params._meta[RESOURCE_META_KEY]
      const representation = meta && (meta.representation === "text" || meta.representation === "blob") ? meta.representation : undefined
      const text = representation === "blob" ? undefined : decodeText(file.bytes, representation === "text")
      const body = text !== undefined ? { text } : { blob: toBase64(file.bytes) }
      return {
        response: reply({
          contents: [{ uri: file.uri, ...(file.mimeType ? { mimeType: file.mimeType } : {}), ...body, _meta: { [RESOURCE_META_KEY]: { etag: etagOf(file), writable: true } } }],
        }),
      }
    }
    case "resources/subscribe":
      file.subscribed = true
      return { response: reply({}) }
    case "resources/unsubscribe":
      file.subscribed = false
      return { response: reply({}) }
    case "openai/resources/write": {
      const hasText = typeof params.text === "string"
      const hasBlob = typeof params.blob === "string"
      if (hasText === hasBlob) return { response: fail(INVALID_PARAMS, "openai/resources/write needs exactly one of text · blob") }
      if (params.ifMatch !== undefined && (typeof params.ifMatch !== "string" || params.ifMatch === "")) return { response: fail(INVALID_PARAMS, "ifMatch must be a non-empty string") }
      if (params.ifMatch !== undefined && params.ifMatch !== etagOf(file)) return { response: reply({ outcome: "conflict", etag: etagOf(file) }) }
      let bytes
      try {
        bytes = hasText ? new TextEncoder().encode(params.text) : fromBase64(params.blob)
      } catch {
        return { response: fail(INVALID_PARAMS, "blob must be base64") }
      }
      if (bytes.length > HOST_RESOURCE_MAX_BYTES) return { response: reply({ outcome: "too-large", maxBytes: HOST_RESOURCE_MAX_BYTES }) }
      // 메모리 사본만 바꾼다 (디스크에 쓰지 않는다)
      file.bytes = bytes
      file.version += 1
      file.writes += 1
      return {
        response: reply({ outcome: "saved", etag: etagOf(file) }),
        ...(file.subscribed ? { notification: { jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri: file.uri } } } : {}),
      }
    }
    default:
      return { response: fail(-32601, `Method not found: ${message.method}`) }
  }
}

/** UTF-8 이면 문자열. force = 깨진 바이트도 대체 문자로 */
function decodeText(bytes, force) {
  try {
    return new TextDecoder("utf-8", { fatal: !force }).decode(bytes)
  } catch {
    return undefined
  }
}

function toBase64(bytes) {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

function fromBase64(text) {
  const binary = atob(text)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}
