import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { lookup } from "node:dns/promises"
import { isIP } from "node:net"
import { ProtocolError, type McpServer } from "@modelcontextprotocol/server"
import * as z from "zod"
import type { EventsConfig, MextEvent } from "../events.ts"
import { hasScope, type Principal } from "../principal.ts"
import type { JsonSchema, Registry } from "../registry.ts"

/**
 * MCP Events 실험 (specs/mext.md §11.2 'MCP Events 실험', T1). 공개 API 아님: index.ts 에서 내보내지 않는다.
 * events/list · subscribe · unsubscribe (webhook 만) 를 서버에 직접 등록하고, 명령어 성공으로 전달되는 MextEvent 를
 * 구독한 callback 에 Standard Webhooks 서명으로 POST 한다. 저장 = 메모리. 재시도 · 영속 · DNS 고정 연결 없음 (T4 · T6 · T7).
 * OpenAI MCP Events 와 SEP-3415 의 차이는 프로필 (openai · sep) 하나로 모은다 (adapter 경계).
 */

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events"

/** 실험 이벤트 1개 (공개 opt-in). 이름 = 명령어 events 에 선언한 이름 */
export interface ExperimentEvent {
  description: string
  title?: string
  /** 구독 인자 스키마 → inputSchema. 없음 = 인자 없음 ({}) */
  arguments?: z.ZodType
  /** 구독 인자 필터. 없음 = 모두 통과 */
  match?: (args: Record<string, unknown>, event: MextEvent) => boolean
  /** 수신 권한: 구독자가 이 이벤트의 데이터를 볼 수 있는가 (발행자 비교가 아니다). 필수 */
  canReceive: (event: MextEvent, subscriber: Principal) => boolean | Promise<boolean>
  /** 구독에 필요한 scopes */
  scopes?: readonly string[]
}

/** config.experimental.mcpEvents */
export interface McpEventsExperiment {
  events: Record<string, ExperimentEvent>
  /** callback 호스트 allowlist (hostname 정확히 일치). 비어 있으면 안 된다 */
  callbackHosts: readonly string[]
  ttl?: { defaultMs?: number; minMs?: number; maxMs?: number }
  /** 전달 · 검증 보고 (secret 없음). 기본 stderr 1줄 */
  onerror?: (error: Error) => void
  /** 시험용: callback 요청 · 이름 해석 · 시계 */
  fetch?: typeof fetch
  resolve?: (hostname: string) => Promise<readonly string[]>
  now?: () => number
}

type Profile = "openai" | "sep"

interface Subscription {
  id: string
  key: string
  principal: Principal
  name: string
  args: Record<string, unknown>
  url: string
  secret: Uint8Array
  profile: Profile
  expiresAt: number
  lastDeliveryAt?: string
  lastError?: DeliveryError
}

type DeliveryError = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed"

const TTL_DEFAULT_MS = 3_600_000
const TTL_MIN_MS = 60_000
const TTL_MAX_MS = 86_400_000
/** 검증 캐시 (principal, url) 유지 시간 */
const VERIFIED_MS = 3_600_000
const MAX_SUBSCRIPTIONS = 100
const MAX_BODY_BYTES = 256 * 1024
const CALLBACK_TIMEOUT_MS = 10_000

const CODE = { notFound: -32023, forbidden: -32024, exhausted: -32025, unsupported: -32026, invalidParams: -32602 } as const
/** CallbackEndpointError: OpenAI -32015 · SEP -32027 */
const CALLBACK_ERROR: Record<Profile, number> = { openai: -32015, sep: -32027 }

/** config.experimental 형식 문제. 없으면 undefined */
export function experimentProblem(value: unknown): string | undefined {
  if (!isObject(value)) return "experimental must be an object ({ mcpEvents })"
  const unknown = Object.keys(value).filter((k) => k !== "mcpEvents")
  if (unknown.length > 0) return `unknown experimental key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`
  if (value.mcpEvents === undefined) return undefined
  const e = value.mcpEvents
  if (!isObject(e)) return "experimental.mcpEvents must be an object ({ events, callbackHosts })"
  if (!isObject(e.events) || Object.keys(e.events).length === 0) return "experimental.mcpEvents.events must be a non-empty object"
  for (const [name, def] of Object.entries(e.events)) {
    if (!isObject(def) || typeof def.description !== "string" || def.description === "") return `experimental.mcpEvents.events["${name}"].description must be a non-empty string`
    if (typeof def.canReceive !== "function") return `experimental.mcpEvents.events["${name}"].canReceive must be a function`
    if (def.match !== undefined && typeof def.match !== "function") return `experimental.mcpEvents.events["${name}"].match must be a function`
  }
  const hosts = e.callbackHosts
  if (!Array.isArray(hosts) || hosts.length === 0 || !hosts.every((h) => typeof h === "string" && h !== "")) {
    return "experimental.mcpEvents.callbackHosts must be a non-empty array of host names"
  }
  return undefined
}

export interface EventsWire {
  /** 서버 1개 (요청 · 연결마다) 에 capability · events/* 등록 */
  install(server: McpServer, principal: Principal): void
  /** 기존 events 설정에 전달을 덧붙인 설정 (sink 앞에서 구독 전달을 시작한다) */
  events(config: EventsConfig | undefined): EventsConfig
  /** 시험용: 진행 중인 전달이 끝날 때까지 */
  idle(): Promise<void>
}

/** 실험 런타임 (서버 factory 당 1개, 구독 = 메모리). 선언 안 된 이벤트 이름 = TypeError (시작 실패) */
export function createEventsWire(experiment: McpEventsExperiment, registry: Registry): EventsWire {
  const descriptors = eventDescriptors(experiment, registry)
  const hosts = new Set(experiment.callbackHosts.map((h) => h.toLowerCase()))
  const send = experiment.fetch ?? globalThis.fetch
  const resolve = experiment.resolve ?? defaultResolve
  const now = experiment.now ?? Date.now
  const ttl = { defaultMs: TTL_DEFAULT_MS, minMs: TTL_MIN_MS, maxMs: TTL_MAX_MS, ...experiment.ttl }
  const report = (message: string) => {
    const error = new Error(`mext: mcp events: ${message}`)
    try {
      ;(experiment.onerror ?? ((e: Error) => process.stderr.write(`${e.message}\n`)))(error)
    } catch {
      // 보고는 동작을 바꾸지 않는다
    }
  }
  const subscriptions = new Map<string, Subscription>()
  const verified = new Map<string, number>()
  const inflight = new Set<Promise<void>>()

  /** callback URL 검사 (구독 · 전달 공통). 실패 = 이유 문자열 */
  async function callbackProblem(url: URL): Promise<string | undefined> {
    if (url.protocol !== "https:") return "delivery.url must use https"
    if (url.username !== "" || url.password !== "") return "delivery.url must not contain credentials"
    if (url.hash !== "") return "delivery.url must not contain a fragment"
    const host = url.hostname.toLowerCase()
    if (!hosts.has(host)) return "delivery.url host is not in the callback allowlist"
    let addresses: readonly string[]
    try {
      addresses = isIP(stripBrackets(host)) ? [stripBrackets(host)] : await resolve(host)
    } catch {
      return "delivery.url host does not resolve"
    }
    if (addresses.length === 0 || !addresses.every(isPublicAddress)) return "delivery.url resolves to a non-public address"
    return undefined
  }

  /** 서명된 POST 1회. 리디렉션을 따르지 않는다. 결과 = 상태 · 본문 (검증용) 또는 분류된 실패 */
  async function post(sub: Pick<Subscription, "id" | "url" | "secret">, webhookId: string, body: string, readBody: boolean) {
    const timestamp = Math.floor(now() / 1000).toString()
    const signature = createHmac("sha256", sub.secret).update(`${webhookId}.${timestamp}.${body}`).digest("base64")
    try {
      const response = await send(sub.url, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
        headers: {
          "content-type": "application/json",
          "webhook-id": webhookId,
          "webhook-timestamp": timestamp,
          "webhook-signature": `v1,${signature}`,
          "x-mcp-subscription-id": sub.id,
        },
        body,
      })
      const text = readBody ? await response.text().catch(() => "") : (await response.body?.cancel().catch(() => {}), "")
      if (response.status >= 200 && response.status < 300) return { ok: true as const, text }
      return { ok: false as const, reason: (response.status >= 500 ? "http_5xx" : "http_4xx") as DeliveryError, status: response.status }
    } catch (error) {
      return { ok: false as const, reason: networkReason(error), status: 0 }
    }
  }

  async function verify(sub: Subscription): Promise<DeliveryError | undefined> {
    const challenge = randomBytes(24).toString("base64url")
    const body = JSON.stringify({ type: "verification", challenge })
    const result = await post(sub, `msg_verification_${randomBytes(12).toString("base64url")}`, body, true)
    if (!result.ok) return result.reason
    const echoed = parseObject(result.text)?.challenge
    if (typeof echoed !== "string" || !constantEqual(echoed, challenge)) return "challenge_failed"
    return undefined
  }

  async function subscribe(params: SubscribeParams, principal: Principal, profile: Profile) {
    const descriptor = authorized(params.name, principal)
    const args = parseArguments(descriptor, params.arguments)
    if (!isObject(params.delivery) || params.delivery.mode !== "webhook") {
      throw new ProtocolError(CODE.unsupported, "Only webhook delivery is supported", { feature: "deliveryMode", value: isObject(params.delivery) ? params.delivery.mode : undefined })
    }
    const url = callbackUrl(params.delivery.url)
    const problem = await callbackProblem(url)
    if (problem) throw new ProtocolError(CODE.invalidParams, problem)
    const secret = secretKey(params.delivery.secret)
    const key = subscriptionKey(principal, url.href, params.name, args)
    const id = `sub_${createHash("sha256").update(key).digest("hex").slice(0, 24)}`
    const grant = grantTtl(params.ttlMs, ttl)
    const existing = subscriptions.get(key)
    if (existing === undefined && countOf(principal) >= MAX_SUBSCRIPTIONS) {
      throw new ProtocolError(CODE.exhausted, "Subscription limit reached", { limit: "subscriptions", max: MAX_SUBSCRIPTIONS })
    }
    const sub: Subscription = { ...existing, id, key, principal: snapshot(principal), name: params.name, args, url: url.href, secret, profile, expiresAt: now() + grant }
    const verifyKey = `${principalKey(principal)}\n${url.href}`
    if ((verified.get(verifyKey) ?? 0) <= now()) {
      const reason = await verify(sub)
      if (reason !== undefined) {
        report(`callback verification failed for ${id} (${url.host}): ${reason}`)
        throw new ProtocolError(CALLBACK_ERROR[profile], "Callback endpoint verification failed", { reason })
      }
      verified.set(verifyKey, now() + VERIFIED_MS)
    }
    subscriptions.set(key, sub)
    return {
      id,
      refreshBefore: new Date(sub.expiresAt).toISOString(),
      cursor: null,
      truncated: false,
      ...(existing ? { deliveryStatus: { active: true, lastDeliveryAt: existing.lastDeliveryAt ?? null, lastError: existing.lastError ?? null } } : {}),
    }
  }

  function unsubscribe(params: UnsubscribeParams, principal: Principal, profile: Profile) {
    requireAuthenticated(principal)
    if (!isObject(params.delivery) || typeof params.delivery.url !== "string") throw new ProtocolError(CODE.invalidParams, "delivery.url is required")
    const url = callbackUrl(params.delivery.url)
    const key = subscriptionKey(principal, url.href, params.name, isObject(params.arguments) ? params.arguments : {})
    const removed = subscriptions.delete(key)
    // OpenAI = 멱등 {} · SEP = 없는 구독 NotFound
    if (!removed && profile === "sep") throw new ProtocolError(CODE.notFound, "Subscription not found", { kind: "subscription" })
    return {}
  }

  function authorized(name: string, principal: Principal): Descriptor {
    requireAuthenticated(principal)
    const descriptor = descriptors.get(name)
    if (descriptor === undefined) throw new ProtocolError(CODE.notFound, `Unknown event: ${name}`, { kind: "event" })
    if (!(descriptor.def.scopes ?? []).every((s) => hasScope(principal, s))) throw new ProtocolError(CODE.forbidden, "Forbidden")
    return descriptor
  }

  function countOf(principal: Principal): number {
    const key = principalKey(principal)
    let n = 0
    for (const sub of subscriptions.values()) if (principalKey(sub.principal) === key) n++
    return n
  }

  async function deliver(sub: Subscription, event: MextEvent): Promise<void> {
    const descriptor = descriptors.get(event.name)!
    try {
      if (!(await descriptor.def.canReceive(event, sub.principal))) return
      if (descriptor.def.match && !descriptor.def.match(sub.args, event)) return
    } catch (error) {
      report(`${event.name} filter threw for ${sub.id}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    const body = JSON.stringify({ eventId: event.id, name: event.name, timestamp: event.at, data: event.payload, cursor: null })
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
      report(`${event.name} ${event.id} exceeds ${MAX_BODY_BYTES} bytes, not delivered to ${sub.id}`)
      return
    }
    // 전달 시점에 다시 확인 (구독 후 이름 해석이 바뀐 경우. 고정 연결은 T6)
    const problem = await callbackProblem(new URL(sub.url))
    if (problem) {
      report(`${sub.id} not delivered: ${problem}`)
      return
    }
    // webhook-id: OpenAI = eventId, SEP = 메시지별 무작위 (eventId 에서 만들지 않는다)
    const webhookId = sub.profile === "openai" ? event.id : `msg_${randomBytes(16).toString("base64url")}`
    const result = await post(sub, webhookId, body, false)
    if (result.ok) {
      sub.lastDeliveryAt = new Date(now()).toISOString()
      delete sub.lastError
    } else {
      sub.lastError = result.reason
      report(`delivery of ${event.name} ${event.id} to ${sub.id} (${new URL(sub.url).host}) failed: ${result.reason}${result.status ? ` ${result.status}` : ""}`)
    }
  }

  function publish(event: MextEvent): void {
    if (!descriptors.has(event.name)) return
    const t = now()
    for (const [key, sub] of subscriptions) {
      if (sub.expiresAt <= t) {
        subscriptions.delete(key)
        continue
      }
      if (sub.name !== event.name) continue
      const work: Promise<void> = deliver(sub, event).finally(() => inflight.delete(work))
      inflight.add(work)
    }
  }

  return {
    install(server, principal) {
      const inner = server.server
      inner.registerCapabilities({ events: {}, extensions: { [EVENTS_EXTENSION]: {} } } as never)
      const profileOf = (ctx: { mcpReq: { envelope?: unknown } }): Profile => {
        const declared = (ctx.mcpReq.envelope as Record<string, any> | undefined)?.["io.modelcontextprotocol/clientCapabilities"]?.extensions?.[EVENTS_EXTENSION]
        return declared !== undefined ? "sep" : "openai"
      }
      inner.setRequestHandler("events/list" as never, { params: z.looseObject({ cursor: z.string().optional() }) } as never, (async () => ({
        events: [...descriptors.values()].map((d) => d.listed),
      })) as never)
      inner.setRequestHandler("events/subscribe" as never, { params: SUBSCRIBE_PARAMS } as never, (async (params: SubscribeParams, ctx: never) =>
        subscribe(params, principal, profileOf(ctx))) as never)
      inner.setRequestHandler("events/unsubscribe" as never, { params: UNSUBSCRIBE_PARAMS } as never, (async (params: UnsubscribeParams, ctx: never) =>
        unsubscribe(params, principal, profileOf(ctx))) as never)
    },
    events(config) {
      return {
        sink: async (event) => {
          publish(event)
          if (config) await config.sink(event)
        },
        ...(config?.onerror ? { onerror: config.onerror } : {}),
      }
    },
    async idle() {
      while (inflight.size > 0) await Promise.allSettled([...inflight])
    },
  }
}

const SUBSCRIBE_PARAMS = z.looseObject({
  name: z.string(),
  arguments: z.unknown().optional(),
  delivery: z.unknown(),
  cursor: z.string().nullable().optional(),
  ttlMs: z.number().int().nonnegative().nullable().optional(),
  maxAgeMs: z.number().optional(),
})
type SubscribeParams = z.infer<typeof SUBSCRIBE_PARAMS> & { delivery: any }
const UNSUBSCRIBE_PARAMS = z.looseObject({ name: z.string(), arguments: z.unknown().optional(), delivery: z.unknown() })
type UnsubscribeParams = z.infer<typeof UNSUBSCRIBE_PARAMS> & { delivery: any }

interface Descriptor {
  def: ExperimentEvent
  listed: Record<string, unknown>
}

function eventDescriptors(experiment: McpEventsExperiment, registry: Registry): Map<string, Descriptor> {
  const payloads = new Map<string, JsonSchema>()
  for (const entry of registry.commands.values()) {
    for (const [name, schema] of Object.entries(entry.eventSchemas ?? {})) if (!payloads.has(name)) payloads.set(name, schema)
  }
  const out = new Map<string, Descriptor>()
  for (const [name, def] of Object.entries(experiment.events)) {
    const payloadSchema = payloads.get(name)
    if (payloadSchema === undefined) throw new TypeError(`experimental.mcpEvents: event "${name}" is not declared in any command events`)
    const inputSchema = def.arguments ? z.toJSONSchema(def.arguments, { target: "draft-2020-12", io: "input" }) : { type: "object", properties: {} }
    out.set(name, {
      def,
      listed: { name, ...(def.title !== undefined ? { title: def.title } : {}), description: def.description, delivery: ["webhook"], inputSchema, payloadSchema },
    })
  }
  return out
}

function parseArguments(descriptor: Descriptor, value: unknown): Record<string, unknown> {
  const raw = value ?? {}
  if (!isObject(raw)) throw new ProtocolError(CODE.invalidParams, "arguments must be an object")
  if (!descriptor.def.arguments) {
    if (Object.keys(raw).length > 0) throw new ProtocolError(CODE.invalidParams, "This event takes no arguments")
    return {}
  }
  const parsed = descriptor.def.arguments.safeParse(raw)
  if (!parsed.success) throw new ProtocolError(CODE.invalidParams, `Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`)
  // 키는 클라이언트가 보낸 값 그대로 (refresh · unsubscribe 가 같은 값을 다시 보낸다)
  return raw
}

function callbackUrl(value: unknown): URL {
  if (typeof value !== "string" || !URL.canParse(value)) throw new ProtocolError(CODE.invalidParams, "delivery.url must be an absolute URL")
  return new URL(value)
}

function secretKey(value: unknown): Uint8Array {
  const match = typeof value === "string" ? /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(value) : null
  const key = match ? Buffer.from(match[1]!, "base64") : undefined
  if (key === undefined || key.length < 24 || key.length > 64) {
    throw new ProtocolError(CODE.invalidParams, 'delivery.secret must be "whsec_" followed by base64 of 24 to 64 bytes')
  }
  return key
}

function grantTtl(requested: number | null | undefined, ttl: { defaultMs: number; minMs: number; maxMs: number }): number {
  if (requested === undefined) return ttl.defaultMs
  // 무기한 (null) 미지원 → 최대값으로 부여
  if (requested === null) return ttl.maxMs
  return Math.min(Math.max(requested, ttl.minMs), ttl.maxMs)
}

function requireAuthenticated(principal: Principal): void {
  if (principal.kind === "anonymous") throw new ProtocolError(CODE.forbidden, "Webhook subscriptions require an authenticated principal")
}

function principalKey(principal: Pick<Principal, "kind" | "id">): string {
  return `${principal.kind}:${principal.id}`
}

function subscriptionKey(principal: Principal, url: string, name: string, args: Record<string, unknown>): string {
  return canonicalJson([principalKey(principal), url, name, args])
}

function snapshot(principal: Principal): Principal {
  return structuredClone(principal)
}

/** 키 정렬 JSON (arguments 비교) */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (isObject(value)) {
    return `{${Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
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

function networkReason(error: unknown): DeliveryError {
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
    return isObject(value) ? value : undefined
  } catch {
    return undefined
  }
}

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
