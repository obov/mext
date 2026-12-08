import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { lookup } from "node:dns/promises"
import { request as httpRequest, type IncomingMessage } from "node:http"
import { request as httpsRequest } from "node:https"
import { isIP, type LookupFunction } from "node:net"

/**
 * webhook callback 공통 (spec §11.3 '프로토콜'): URL 검사 (https · 자격 증명 · fragment · allowlist · 공개 IP), Standard Webhooks
 * 서명 POST (리디렉션 따르지 않음 · 10초), verification challenge. 구독 (어댑터) 과 전달 (worker) 이 같이 쓴다.
 * DNS 고정 연결 (T6): check 가 검사한 주소로만 연결한다 (검사 뒤 이름 해석이 바뀌어도 그 주소. TLS 검증 · SNI · Host = 원래 호스트 이름)
 * secret · 응답 본문 · 헤더는 반환하는 이유 문자열에 싣지 않는다 (G9)
 */

export type CallbackFailure = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed"

export const CALLBACK_TIMEOUT_MS = 10_000
export const MAX_BODY_BYTES = 256 * 1024

/** 시험 주입: callback 요청 · 이름 해석 · 시계 */
export interface CallbackRuntime {
  fetch?: typeof fetch
  resolve?: (hostname: string) => Promise<readonly string[]>
  now?: () => number
}

export interface PostResult {
  ok: boolean
  /** 0 = 네트워크 오류 · timeout */
  status: number
  reason?: CallbackFailure
  text?: string
}

/** check 결과: 문제 (구독 -32602 메시지 · 전달 lastError) 또는 연결할 검사된 주소 */
export type Checked = { problem: string } | { address: string }

export interface Target {
  id: string
  url: string
  secret: Uint8Array
}

export interface Callback {
  check(url: URL): Promise<Checked>
  /** address = check 가 돌려준 주소 (그 주소로만 연결) */
  post(target: Target, webhookId: string, body: string, options: { address: string; readBody?: boolean }): Promise<PostResult>
  verify(target: Target, address: string): Promise<CallbackFailure | undefined>
}

export function createCallback(hosts: readonly string[], runtime: CallbackRuntime = {}): Callback {
  const allowed = new Set(hosts.map((h) => h.toLowerCase()))
  const send = runtime.fetch
  const resolve = runtime.resolve ?? defaultResolve
  const now = runtime.now ?? Date.now

  async function post(target: Target, webhookId: string, body: string, options: { address: string; readBody?: boolean }): Promise<PostResult> {
    const timestamp = Math.floor(now() / 1000).toString()
    const signature = createHmac("sha256", target.secret).update(`${webhookId}.${timestamp}.${body}`).digest("base64")
    const headers = {
      "content-type": "application/json",
      "webhook-id": webhookId,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${signature}`,
      "x-mcp-subscription-id": target.id,
    }
    try {
      // 시험 주입 fetch = 주소 고정 없음 (가짜 수신기). 기본 = 검사한 주소로 고정 연결
      const { status, text } = send
        ? await viaFetch(send, target.url, headers, body, options.readBody === true)
        : await pinnedPost(new URL(target.url), options.address, headers, body, options.readBody === true)
      if (status >= 200 && status < 300) return { ok: true, status, text }
      return { ok: false, status, reason: status >= 500 ? "http_5xx" : "http_4xx" }
    } catch (error) {
      return { ok: false, status: 0, reason: networkReason(error) }
    }
  }

  return {
    async check(url) {
      if (url.protocol !== "https:") return { problem: "delivery.url must use https" }
      if (url.username !== "" || url.password !== "") return { problem: "delivery.url must not contain credentials" }
      if (url.hash !== "") return { problem: "delivery.url must not contain a fragment" }
      const host = url.hostname.toLowerCase()
      if (!allowed.has(host)) return { problem: "delivery.url host is not in the callback allowlist" }
      let addresses: readonly string[]
      try {
        addresses = isIP(stripBrackets(host)) ? [stripBrackets(host)] : await resolve(host)
      } catch {
        return { problem: "delivery.url host does not resolve" }
      }
      // 하나라도 사설이면 거부 (해석 결과 중 무엇에 연결될지 모르는 상태를 만들지 않는다). 연결 = 첫 주소 고정
      if (addresses.length === 0 || !addresses.every(isPublicAddress)) return { problem: "delivery.url resolves to a non-public address" }
      return { address: addresses[0]! }
    },
    post,
    async verify(target, address) {
      const challenge = randomBytes(24).toString("base64url")
      const body = JSON.stringify({ type: "verification", challenge })
      const result = await post(target, `msg_verification_${randomBytes(12).toString("base64url")}`, body, { address, readBody: true })
      if (!result.ok) return result.reason
      const echoed = parseObject(result.text ?? "")?.challenge
      if (typeof echoed !== "string" || !constantEqual(echoed, challenge)) return "challenge_failed"
      return undefined
    },
  }
}

async function viaFetch(send: typeof fetch, url: string, headers: Record<string, string>, body: string, readBody: boolean): Promise<{ status: number; text: string }> {
  const response = await send(url, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS), headers, body })
  const text = readBody ? await response.text().catch(() => "") : (await response.body?.cancel().catch(() => {}), "")
  return { status: response.status, text }
}

/** 응답 본문 읽기 상한 (verification challenge 용) */
const MAX_RESPONSE_BYTES = 64 * 1024

/**
 * 주소 고정 POST (DNS rebinding 방지). 연결 = address, TLS servername · 인증서 검증 · Host 헤더 = url 의 호스트 이름.
 * 리디렉션을 따르지 않는다 (node:http 는 원래 따르지 않음). 10초 (연결 · 응답 전체)
 */
export function pinnedPost(url: URL, address: string, headers: Record<string, string>, body: string, readBody: boolean): Promise<{ status: number; text: string }> {
  const family = isIP(address)
  const lookup = ((_host: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    if (options?.all) callback(null, [{ address, family }])
    else callback(null, address, family)
  }) as LookupFunction
  const request = url.protocol === "https:" ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: "POST",
        lookup,
        headers: { ...headers, "content-length": Buffer.byteLength(body).toString() },
        signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
        ...(url.protocol === "https:" ? { servername: stripBrackets(url.hostname) } : {}),
      },
      (response: IncomingMessage) => {
        const chunks: Buffer[] = []
        let size = 0
        response.on("data", (chunk: Buffer) => {
          if (!readBody) return
          size += chunk.length
          if (size <= MAX_RESPONSE_BYTES) chunks.push(chunk)
        })
        response.on("end", () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }))
        response.on("error", reject)
      },
    )
    req.on("error", reject)
    req.end(body)
  })
}

/** "whsec_" + base64 24–64 바이트 → 키. 형식 오류 = undefined */
export function parseSecret(value: unknown): Uint8Array | undefined {
  const match = typeof value === "string" ? /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(value) : null
  const key = match ? Buffer.from(match[1]!, "base64") : undefined
  return key !== undefined && key.length >= 24 && key.length <= 64 ? key : undefined
}

async function defaultResolve(hostname: string): Promise<readonly string[]> {
  return (await lookup(hostname, { all: true, verbatim: true })).map((a) => a.address)
}

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host
}

/** 전역 라우팅 가능한 주소인가 (IANA 특수 목적 대역 제외, 대표 범위) */
export function isPublicAddress(address: string): boolean {
  const version = isIP(address)
  if (version === 4) return isPublicV4(address)
  if (version !== 6) return false
  const a = address.toLowerCase()
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a)
  if (mapped) return isPublicV4(mapped[1]!)
  if (a === "::" || a === "::1") return false
  const first = Number.parseInt(a.split(":")[0] || "0", 16)
  if ((first & 0xfe00) === 0xfc00) return false // fc00::/7
  if ((first & 0xffc0) === 0xfe80) return false // fe80::/10
  if ((first & 0xff00) === 0xff00) return false // ff00::/8
  if (a.startsWith("2001:db8:") || a.startsWith("64:ff9b:") || a.startsWith("100::")) return false
  return (first & 0xe000) === 0x2000 // 2000::/3 만 전역
}

function isPublicV4(address: string): boolean {
  const [a, b] = address.split(".").map(Number) as [number, number]
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && (b === 168 || (b === 0 && (address.startsWith("192.0.0.") || address.startsWith("192.0.2."))))) return false
  if (a === 198 && (b === 18 || b === 19 || address.startsWith("198.51.100."))) return false
  if (address.startsWith("203.0.113.")) return false
  return true
}

function networkReason(error: unknown): CallbackFailure {
  const name = error instanceof Error ? error.name : ""
  if (name === "TimeoutError" || name === "AbortError") return "timeout"
  const text = String((error as { cause?: { code?: unknown } })?.cause?.code ?? (error instanceof Error ? error.message : error))
  if (/CERT|TLS|SSL/i.test(text)) return "tls_error"
  return "connection_refused"
}

function constantEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}
