import { createHash } from "node:crypto"
import { ProtocolError, type McpServer } from "@modelcontextprotocol/server"
import * as z from "zod"
import { mcpEventStore, TTL_DEFAULTS, type EventsConfig } from "../events.ts"
import { createCallback, parseSecret, type Callback, type CallbackFailure, type CallbackRuntime } from "../events/callback.ts"
import type { EventDef } from "../events/define.ts"
import { canonicalJson } from "../events/hash.ts"
import { createEventObserver, type EventObservation } from "../events/observe.ts"
import { watchAppends } from "../events/notify.ts"
import { createDeliveryWorker, type DeliveryWorker } from "../events/worker.ts"
import type { EventStore } from "../events/store.ts"
import { hasScope, type Principal } from "../principal.ts"
import type { JsonSchema, Registry } from "../registry.ts"
import type { Instrumentation } from "../instrumentation.ts"
import type { MextState } from "../state.ts"

/**
 * MCP Events 어댑터 (spec §11.3 '프로토콜'). events/list · subscribe · unsubscribe (webhook 만) 를 서버에 직접 등록한다
 * (SDK 에 events 없음). 구독 = EventStore (G1 · G2), 정의 · 권한 = defineEvent. OpenAI MCP Events 와 SEP-3415 의 차이는
 * 응답 프로필 (openai · sep) 하나로 모은다. 전달 = delivery worker (§11.3 '전달')
 */

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events"

export type Profile = "openai" | "sep"

/** 구독의 delivery (store 에는 불투명 값). secret 은 로그 · 오류 · 감사에 싣지 않는다 (G9) */
export interface WebhookDelivery {
  mode: "webhook"
  url: string
  secret: string
  profile: Profile
}

/** 시험 주입 (공개 아님): callback 요청 · 이름 해석 · 시계 · worker 간격 · lease · jitter. worker = 만든 worker 를 받는다 */
export interface McpEventsRuntime extends CallbackRuntime {
  intervalMs?: number
  leaseMs?: number
  random?: () => number
  worker?: (worker: DeliveryWorker) => void
  /** mext dev 이벤트 tap (§10): 구독 · 전달 관측 레코드. 예외는 삼키고 기다리지 않는다 */
  observe?: (record: EventObservation) => void
}

export interface McpEvents {
  /** 서버 1개 (요청 · 연결마다) 에 capability · events/* 등록 */
  install(server: McpServer, principal: Principal): void
  readonly store: EventStore
  /** 전달 worker 를 멈춘다 (진행 중 시도 마무리). 서버 factory close 가 부른다 */
  close(): Promise<void>
}

/** 검증 캐시 (principal, url) 유지 시간 */
const VERIFIED_MS = 3_600_000
const MAX_SUBSCRIPTIONS = 100
const HOOK_TIMEOUT_MS = 5_000
const VERIFIED_PREFIX = "mext:events:verified:"

const CODE = { notFound: -32023, forbidden: -32024, exhausted: -32025, unsupported: -32026, invalidParams: -32602, internal: -32603 } as const
/** CallbackEndpointError: OpenAI -32015 · SEP -32027 */
const CALLBACK_ERROR: Record<Profile, number> = { openai: -32015, sep: -32027 }

interface Descriptor {
  def: EventDef<string, any, any, any>
  listed: Record<string, unknown>
}

/**
 * 시작 검사 (§11.3 'expose 검사'): 형식은 config 검사가 이미 했다. 여기서는 명령어 events 와의 일치만 본다.
 * 같은 이름을 선언한 명령어의 payload 스키마가 정의와 다름 = TypeError (시작 실패)
 */
export function createMcpEvents(config: EventsConfig, registry: Registry, options: { state?: MextState; runtime?: McpEventsRuntime; instrumentation?: Instrumentation } = {}): McpEvents {
  const mcp = config.mcp!
  const store = mcpEventStore(config)!
  const descriptors = eventDescriptors(mcp.expose, registry)
  const callback = createCallback(mcp.callbackHosts, options.runtime)
  const now = options.runtime?.now ?? Date.now
  const ttl = { ...TTL_DEFAULTS, ...mcp.ttl }
  const verified = verificationCache(options.state, now)
  const report = (message: string, cause?: unknown) => {
    const error = new Error(`mext: mcp events: ${message}`, cause === undefined ? undefined : { cause })
    try {
      ;(config.onerror ?? ((e: unknown) => process.stderr.write(`${(e as Error).message}\n`)))(error)
    } catch {
      // 보고는 동작을 바꾸지 않는다
    }
  }

  const runtime = options.runtime ?? {}
  const observer = createEventObserver(runtime.observe, now)
  const worker = createDeliveryWorker({
    store,
    defs: new Map([...descriptors].map(([name, d]) => [name, d.def])),
    callback,
    ...(mcp.retry ? { retry: mcp.retry } : {}),
    ...(runtime.leaseMs !== undefined ? { leaseMs: runtime.leaseMs } : {}),
    ...(runtime.intervalMs !== undefined ? { intervalMs: runtime.intervalMs } : {}),
    ...(runtime.random ? { random: runtime.random } : {}),
    now,
    report: (message, cause) => report(message, cause),
    ...(options.instrumentation?.otel ? { otel: options.instrumentation.otel } : {}),
    ...(observer ? { observer } : {}),
  })
  const unwatch = watchAppends(store, () => worker.notify())
  runtime.worker?.(worker)
  worker.start()

  async function subscribe(params: SubscribeParams, principal: Principal, profile: Profile) {
    requireAuthenticated(principal)
    const descriptor = descriptors.get(params.name)
    if (descriptor === undefined) throw new ProtocolError(CODE.notFound, `Unknown event: ${params.name}`, { kind: "event" })
    const def = descriptor.def
    if (!(def.scopes ?? []).every((s) => hasScope(principal, s))) throw new ProtocolError(CODE.forbidden, "Forbidden")
    const args = parseArguments(def, params.arguments)
    // 구독권 (저장 · 검증 전에): false = Forbidden, throw · 시간 초과 = 요청 오류 (원인은 onerror 로만)
    if (def.canSubscribe) {
      let allowed: boolean
      try {
        allowed = await withTimeout(Promise.resolve(def.canSubscribe(args.parsed, principal)), HOOK_TIMEOUT_MS)
      } catch (error) {
        report(`${def.name} canSubscribe failed`, error)
        throw new ProtocolError(CODE.internal, "Internal error")
      }
      if (allowed !== true) throw new ProtocolError(CODE.forbidden, "Forbidden")
    }
    const delivery = params.delivery
    if (!isObject(delivery) || delivery.mode !== "webhook") {
      throw new ProtocolError(CODE.unsupported, "Only webhook delivery is supported", { feature: "deliveryMode", value: isObject(delivery) ? delivery.mode : undefined })
    }
    const url = callbackUrl(delivery.url)
    const checked = await callback.check(url)
    if ("problem" in checked) throw new ProtocolError(CODE.invalidParams, checked.problem)
    const secret = parseSecret(delivery.secret)
    if (secret === undefined) throw new ProtocolError(CODE.invalidParams, 'delivery.secret must be "whsec_" followed by base64 of 24 to 64 bytes')
    const owner = principalKey(principal)
    const id = subscriptionId(owner, url.href, def.name, args.raw)
    const t = now()
    const existing = await store.getSubscription(id)
    const live = existing !== undefined && existing.expiresAt > t
    if (!live && (await store.countSubscriptions(owner, t)) >= MAX_SUBSCRIPTIONS) {
      throw new ProtocolError(CODE.exhausted, "Subscription limit reached", { limit: "subscriptions", max: MAX_SUBSCRIPTIONS })
    }
    const verifyKey = createHash("sha256").update(`${owner}\n${url.href}`).digest("hex")
    if (!(await verified.has(verifyKey))) {
      const reason: CallbackFailure | undefined = await callback.verify({ id, url: url.href, secret }, checked.address)
      if (reason !== undefined) {
        report(`callback verification failed for ${id} (${url.host}): ${reason}`)
        throw new ProtocolError(CALLBACK_ERROR[profile], "Callback endpoint verification failed", { reason })
      }
      await verified.add(verifyKey)
    }
    const expiresAt = now() + grantTtl(params.ttlMs, ttl)
    const stored: WebhookDelivery = { mode: "webhook", url: url.href, secret: delivery.secret as string, profile }
    const upserted = await store.upsertSubscription({ id, owner, name: def.name, args: args.raw, principal: snapshot(principal), delivery: { ...stored }, createdAt: 0, expiresAt }, now())
    observer?.subscription(
      { id, owner, name: def.name, args: args.raw, principal: snapshot(principal), delivery: {}, createdAt: upserted.createdAt, expiresAt },
      upserted.status === "created" ? "created" : "renewed",
    )
    return { id, refreshBefore: new Date(expiresAt).toISOString(), cursor: null, truncated: false }
  }

  async function unsubscribe(params: UnsubscribeParams, principal: Principal, profile: Profile) {
    requireAuthenticated(principal)
    if (!isObject(params.delivery) || typeof params.delivery.url !== "string") throw new ProtocolError(CODE.invalidParams, "delivery.url is required")
    const url = callbackUrl(params.delivery.url)
    const raw = isObject(params.arguments) ? params.arguments : {}
    const id = subscriptionId(principalKey(principal), url.href, params.name, raw)
    const before = observer ? await store.getSubscription(id).catch(() => undefined) : undefined
    const removed = await store.removeSubscription(id)
    // 해제가 기록된 뒤 시작하는 시도는 나가지 않는다 (worker 의 전송 직전 재검사) · 대기 Delivery = cancelled
    if (removed) await store.cancelPending(id, "unsubscribed", now())
    if (removed) {
      if (before) observer?.subscription(before, "unsubscribed")
      observer?.cancelled(id, "unsubscribed")
    }
    // OpenAI = 멱등 {} · SEP = 없는 구독 NotFound
    if (!removed && profile === "sep") throw new ProtocolError(CODE.notFound, "Subscription not found", { kind: "subscription" })
    return {}
  }

  return {
    store,
    async close() {
      unwatch()
      await worker.stop()
    },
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
  }
}

const SUBSCRIBE_PARAMS = z.looseObject({
  name: z.string(),
  arguments: z.unknown().optional(),
  delivery: z.unknown(),
  cursor: z.string().nullable().optional(),
  ttlMs: z.number().int().positive().nullable().optional(),
})
type SubscribeParams = z.infer<typeof SUBSCRIBE_PARAMS> & { delivery: any }
const UNSUBSCRIBE_PARAMS = z.looseObject({ name: z.string(), arguments: z.unknown().optional(), delivery: z.unknown() })
type UnsubscribeParams = z.infer<typeof UNSUBSCRIBE_PARAMS> & { delivery: any }

function eventDescriptors(expose: readonly EventDef<string, any, any, any>[], registry: Registry): Map<string, Descriptor> {
  const out = new Map<string, Descriptor>()
  for (const def of expose) {
    const payload = toJsonSchema(def.payload, "output")
    for (const entry of registry.commands.values()) {
      const declared = entry.eventSchemas?.[def.name]
      if (declared !== undefined && canonicalJson(declared) !== canonicalJson(payload)) {
        throw new TypeError(`events.mcp.expose: "${def.name}" payload differs from the schema declared by ${entry.id} (reference the same defineEvent result)`)
      }
    }
    const inputSchema = def.arguments ? toJsonSchema(def.arguments, "input") : { type: "object", properties: {} }
    const payloadSchema = def.external ? toJsonSchema(def.external.schema, "output") : payload
    out.set(def.name, {
      def,
      listed: { name: def.name, ...(def.title !== undefined ? { title: def.title } : {}), description: def.description, delivery: ["webhook"], inputSchema, payloadSchema },
    })
  }
  return out
}

function toJsonSchema(schema: z.ZodType, io: "input" | "output"): JsonSchema {
  return z.toJSONSchema(schema, { target: "draft-2020-12", io, unrepresentable: "throw" }) as JsonSchema
}

/** raw = 클라이언트가 보낸 값 (구독 키: 갱신 · 해제가 같은 값을 다시 보낸다), parsed = 스키마를 거친 값 (canSubscribe · match) */
function parseArguments(def: EventDef<string, any, any, any>, value: unknown): { raw: Record<string, unknown>; parsed: unknown } {
  const raw = value ?? {}
  if (!isObject(raw)) throw new ProtocolError(CODE.invalidParams, "arguments must be an object")
  if (!def.arguments) {
    if (Object.keys(raw).length > 0) throw new ProtocolError(CODE.invalidParams, "This event takes no arguments")
    return { raw: {}, parsed: undefined }
  }
  const parsed = def.arguments.safeParse(raw)
  if (!parsed.success) throw new ProtocolError(CODE.invalidParams, `Invalid arguments: ${parsed.error.issues.map((i: { path: PropertyKey[]; message: string }) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`)
  return { raw, parsed: parsed.data }
}

function callbackUrl(value: unknown): URL {
  if (typeof value !== "string" || !URL.canParse(value)) throw new ProtocolError(CODE.invalidParams, "delivery.url must be an absolute URL")
  return new URL(value)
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

/** G2: id = hash(principal, url, name, canonical arguments). 다른 주체는 같은 id 를 만들 수 없다 */
export function subscriptionId(owner: string, url: string, name: string, args: Record<string, unknown>): string {
  return `sub_${createHash("sha256").update(canonicalJson([owner, url, name, args])).digest("hex").slice(0, 24)}`
}

function snapshot(principal: Principal): Principal {
  return structuredClone(principal)
}

/** 검증 캐시: MextState.store (여러 인스턴스 공유) 또는 프로세스 메모리. 값 = 키 존재 (TTL) */
function verificationCache(state: MextState | undefined, now: () => number) {
  if (state) {
    return {
      has: async (key: string) => (await state.store.get(`${VERIFIED_PREFIX}${key}`)) !== undefined,
      add: (key: string) => state.store.set(`${VERIFIED_PREFIX}${key}`, "1", { ttlMs: VERIFIED_MS }),
    }
  }
  const memory = new Map<string, number>()
  return {
    has: async (key: string) => (memory.get(key) ?? 0) > now(),
    add: async (key: string) => void memory.set(key, now() + VERIFIED_MS),
  }
}

/** hook 시간 제한: 초과 = reject (판정 실패) */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
      timer.unref?.()
    }),
  ]).finally(() => clearTimeout(timer))
}

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export type { Callback }
