import { createHmac, randomUUID } from "node:crypto"
import type * as z from "zod"
import { callerFields, type AuditContext, type AuditEvent } from "./audit.ts"
import { traceIdOf } from "./invocation.ts"
import type { Instrumentation } from "./instrumentation.ts"
import { EVENT_NAME_MAX, isEventDef, isEventName, isZodSchema, type EventDef } from "./events/define.ts"
import { eventHash } from "./events/hash.ts"
import { notifyAppend } from "./events/notify.ts"
import { memoryEventStore, type EventStore } from "./events/store.ts"

/**
 * 이벤트 (spec §11.2). 명령어가 선언한 도메인 이벤트를 핸들러가 ctx.emit 으로 내고, 성공한 호출의 이벤트만 config.events.sink 로 넘긴다.
 * 감사 (§11.1) · resourceUpdated (§12.5) 와 독립이다. 재시도 · 영속은 core 밖 (sink 안에서 도입 프로젝트가 한다)
 */

/** defineCommand 의 events: { "<이름>": Zod 스키마 } */
export type EventSchemas = Record<string, z.ZodType>

/** mext.config.ts 의 events */
export interface EventsConfig {
  /** 이벤트 1건 전달. 응답 전에 await 한다 (emit 순서). 예외 = onerror (응답 불변), 다음 이벤트 계속. mcp 가 있으면 선택 */
  sink?: (event: MextEvent) => unknown
  /** sink · 저장 · 전달 예외 보고. 기본 stderr 1줄 */
  onerror?: (error: unknown) => void
  /** MCP Events 저장소 (§11.3). 없음 = 서버 프로세스 메모리 (durable: false) */
  store?: EventStore
  /** MCP Events 노출 (§11.3). 없음 = events/* 미등록 · 미광고 · 저장 안 함 */
  mcp?: McpEventsConfig
}

/** config.events.mcp (§11.3) */
export interface McpEventsConfig {
  /** MCP 로 내보낼 이벤트 (defineEvent 결과). 비어 있으면 안 된다 */
  expose: readonly EventDef<string, any, any, any>[]
  /** callback 호스트 allowlist (hostname 정확히 일치). 비어 있으면 안 된다 */
  callbackHosts: readonly string[]
  /** 구독 유지시간. 기본 { defaultMs: 15분, minMs: 1분, maxMs: 24시간 } */
  ttl?: { defaultMs?: number; minMs?: number; maxMs?: number }
  /** 전달 재시도 한도. 기본 { maxAttempts: 10, maxAgeMs: 24시간 } */
  retry?: { maxAttempts?: number; maxAgeMs?: number }
}

export interface MextEvent {
  /** "evt_<uuid>". 이벤트마다 새 값 (webhook-id) */
  id: string
  /** 선언한 이름 */
  name: string
  /** 스키마로 파싱한 값 */
  payload: unknown
  /** 정식 명령어 ID */
  command: string
  /** emit 시각 (ISO 8601) */
  at: string
  surface: AuditEvent["surface"]
  transport: AuditEvent["transport"]
  actor?: AuditEvent["actor"]
  /** 자가 신고 clientInfo */
  client?: AuditEvent["client"]
  principal: AuditEvent["principal"]
  /** 요청 traceparent 의 traceId */
  traceId?: string
  /** 분리 실행 (§12.6) 의 taskId */
  taskId?: string
  /** HTTP API 요청 경로 버전 */
  apiVersion?: string
}

/** defineCommand 의 events 형식 문제 (객체 { "<이름>": 스키마 } 또는 defineEvent 결과 배열). 없으면 undefined */
export function commandEventsProblem(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const seen = new Set<string>()
    for (const def of value) {
      if (!isEventDef(def)) return "events array items must be defineEvent results"
      if (seen.has(def.name)) return `events: duplicate event "${def.name}"`
      seen.add(def.name)
    }
    return undefined
  }
  if (typeof value !== "object" || value === null) return 'events must be an object ({ "<name>": zod schema }) or an array of defineEvent results'
  for (const [name, schema] of Object.entries(value)) {
    if (!isEventName(name)) {
      return `events: invalid event name "${name}" (lowercase dot-separated segments, e.g. "post.published", at most ${EVENT_NAME_MAX} characters)`
    }
    if (!isZodSchema(schema)) return `events["${name}"] must be a zod schema`
  }
  return undefined
}

/** 검사를 통과한 events 선언 → { 이름: payload 스키마 } (배열 = 정의의 name · payload) */
export function eventSchemasOf(value: EventSchemas | readonly EventDef[]): EventSchemas {
  return Array.isArray(value) ? Object.fromEntries(value.map((def) => [def.name, def.payload])) : { ...(value as EventSchemas) }
}

/** mext.config.ts 의 events 형식 문제. 없으면 undefined */
export function eventsConfigProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "events must be an object ({ sink, store, mcp })"
  const e = value as Record<string, unknown>
  const unknown = Object.keys(e).filter((k) => !["sink", "onerror", "store", "mcp"].includes(k))
  if (unknown.length > 0) return `unknown events key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`
  if (e.sink === undefined && e.mcp === undefined) return "events needs sink or mcp"
  if (e.sink !== undefined && typeof e.sink !== "function") return "events.sink must be a function"
  if (e.onerror !== undefined && typeof e.onerror !== "function") return "events.onerror must be a function"
  if (e.store !== undefined) {
    const store = e.store as Record<string, unknown> | null
    if (typeof store !== "object" || store === null || typeof store.durable !== "boolean" || !STORE_METHODS.every((m) => typeof store[m] === "function")) {
      return `events.store must be an EventStore ({ durable, ${STORE_METHODS.join(", ")} })`
    }
  }
  if (e.mcp !== undefined) return mcpEventsProblem(e.mcp)
  return undefined
}

const STORE_METHODS = ["upsertSubscription", "getSubscription", "removeSubscription", "countSubscriptions", "findSubscriptions", "appendEvent", "getEvent", "fanout", "pendingFanouts", "claim", "settle", "cancelPending", "purge"] as const

function mcpEventsProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "events.mcp must be an object ({ expose, callbackHosts })"
  const m = value as Record<string, unknown>
  const unknown = Object.keys(m).filter((k) => !["expose", "callbackHosts", "ttl", "retry"].includes(k))
  if (unknown.length > 0) return `unknown events.mcp key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`
  if (!Array.isArray(m.expose) || m.expose.length === 0) return "events.mcp.expose must be a non-empty array of defineEvent results"
  const seen = new Set<string>()
  for (const def of m.expose) {
    if (!isEventDef(def)) return "events.mcp.expose items must be defineEvent results"
    if (seen.has(def.name)) return `events.mcp.expose: duplicate event "${def.name}"`
    seen.add(def.name)
    if (def.description === undefined) return `events.mcp.expose: "${def.name}" needs a description (events/list)`
    if (def.canReceive === undefined) return `events.mcp.expose: "${def.name}" needs canReceive (who may receive it)`
  }
  const hosts = m.callbackHosts
  if (!Array.isArray(hosts) || hosts.length === 0 || !hosts.every((h) => typeof h === "string" && h !== "")) {
    return "events.mcp.callbackHosts must be a non-empty array of host names"
  }
  const ttl = numbers(m.ttl, "events.mcp.ttl", ["defaultMs", "minMs", "maxMs"])
  if (typeof ttl === "string") return ttl
  const { defaultMs, minMs, maxMs } = { ...TTL_DEFAULTS, ...ttl }
  if (!(minMs <= defaultMs && defaultMs <= maxMs)) return "events.mcp.ttl must satisfy minMs <= defaultMs <= maxMs"
  const retry = numbers(m.retry, "events.mcp.retry", ["maxAttempts", "maxAgeMs"])
  if (typeof retry === "string") return retry
  return undefined
}

/** 선택 객체의 양의 정수 필드 검사. 문제 = 문자열 */
function numbers(value: unknown, label: string, keys: readonly string[]): Record<string, number> | string {
  if (value === undefined) return {}
  if (typeof value !== "object" || value === null || Array.isArray(value)) return `${label} must be an object`
  const record = value as Record<string, unknown>
  const unknown = Object.keys(record).filter((k) => !keys.includes(k))
  if (unknown.length > 0) return `unknown ${label} key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`
  for (const [k, v] of Object.entries(record)) {
    if (v !== undefined && !(Number.isSafeInteger(v) && (v as number) > 0)) return `${label}.${k} must be a positive integer`
  }
  return record as Record<string, number>
}

/** 구독 유지시간 기본값 (§11.3) */
export const TTL_DEFAULTS = { defaultMs: 900_000, minMs: 60_000, maxMs: 86_400_000 } as const
/** 재시도 한도 기본값 (§11.3) */
export const RETRY_DEFAULTS = { maxAttempts: 10, maxAgeMs: 86_400_000 } as const

const defaultStores = new WeakMap<EventsConfig, EventStore>()

/** MCP Events 저장소: config.events.store, 없으면 설정 객체당 메모리 store 1개 (같은 프로세스의 어댑터 · 수집이 공유). mcp 없음 = undefined */
export function mcpEventStore(config: EventsConfig | undefined): EventStore | undefined {
  if (config?.mcp === undefined) return undefined
  if (config.store) return config.store
  let store = defaultStores.get(config)
  if (store === undefined) defaultStores.set(config, (store = memoryEventStore()))
  return store
}

/** 기본 수집 경로: events.mcp 의 expose 이름만 store 에 append. mcp 없음 = undefined */
function defaultPersist(config: EventsConfig | undefined): ((event: MextEvent) => Promise<void>) | undefined {
  const store = mcpEventStore(config)
  if (store === undefined) return undefined
  const exposed = new Set(config!.mcp!.expose.map((def) => def.name))
  return async (event) => {
    if (!exposed.has(event.name)) return
    const meta = { command: event.command, ...(event.traceId !== undefined ? { traceId: event.traceId } : {}), ...(event.taskId !== undefined ? { taskId: event.taskId } : {}) }
    const result = await store.appendEvent({ id: event.id, name: event.name, payload: event.payload, hash: eventHash(event.name, event.payload), at: Date.parse(event.at), meta }, Date.now())
    if (result === "conflict") throw new Error("event id conflict")
    if (result === "appended") notifyAppend(store)
  }
}

/** startEvents 의 입력 (InvokeOptions 의 부분) */
export interface EventsContext extends AuditContext {
  events?: EventsConfig
  /**
   * 이벤트 저장 (§11.3, MCP Events 수집 경로). 성공 = persisted. 예외 = 저장 실패: 명령 결과는 그대로,
   * onerror · 감사 eventsNotPersisted · OTel 에 남긴다. sink 와 독립 (store 먼저)
   */
  persistEvent?: (event: MextEvent) => Promise<void>
  instrumentation?: Instrumentation
}

/** 호출 1건의 이벤트 버퍼. deliver · drop 중 먼저 온 것만 적용, 그 뒤 emit = 버린다 */
export interface EventBuffer {
  /** ctx.emit. 이름 또는 정의 객체 (defineEvent 결과). 미선언 이름 · 정의 · 스키마 불일치 = TypeError */
  emit(name: string | EventDef, payload: unknown): void
  /** 성공: 버퍼의 이벤트를 emit 순서대로 저장 (persistEvent) · sink 에 넘긴다 (거부하지 않는다). 반환 = 저장하지 못한 eventId */
  deliver(taskId?: string): Promise<string[]>
  /** 실패 · 취소 · 입력 대기 라운드: 버린다 */
  drop(): void
}

/** 호출 1건의 이벤트 버퍼. schemas = 로드한 명령어의 events (없음 = 모든 이름 미선언) */
export function startEvents(command: string, schemas: EventSchemas | undefined, context: EventsContext): EventBuffer {
  let pending: MextEvent[] | undefined = []
  const persistEvent = context.persistEvent ?? defaultPersist(context.events)
  return {
    emit(target, payload) {
      // 정의 객체 = 명령어 events 에 같은 이름 · 같은 payload 스키마로 선언된 것만 (이름만 같은 다른 정의는 미선언)
      const name = isEventDef(target) ? target.name : target
      if (typeof name !== "string" || schemas === undefined || !Object.hasOwn(schemas, name) || (isEventDef(target) && schemas[name] !== target.payload)) {
        throw new TypeError(`ctx.emit: event ${JSON.stringify(name)} is not declared in ${command} events`)
      }
      let parsed: ReturnType<z.ZodType["safeParse"]>
      try {
        parsed = schemas[name]!.safeParse(payload)
      } catch (error) {
        // 비동기 refine 등 동기 파싱이 안 되는 스키마 = 불일치
        throw new TypeError(`ctx.emit: payload for "${name}" does not match its schema: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.length > 0 ? i.path.join(".") : "(root)"}: ${i.message}`).join("; ")
        throw new TypeError(`ctx.emit: payload for "${name}" does not match its schema: ${issues}`)
      }
      // 끝난 호출의 emit (기다리지 않은 비동기 작업) · 설정 없음 = 검사만
      if (pending === undefined || (context.events === undefined && persistEvent === undefined)) return
      const traceId = traceIdOf(context.traceContext)
      pending.push({
        id: `evt_${randomUUID()}`,
        name,
        payload: parsed.data,
        command,
        at: new Date().toISOString(),
        ...callerFields(context),
        ...(traceId !== undefined ? { traceId } : {}),
      })
    },
    async deliver(taskId) {
      const events = pending
      pending = undefined
      const notPersisted: string[] = []
      if (!events) return notPersisted
      const config = context.events
      for (const event of events) {
        if (taskId !== undefined) event.taskId = taskId
        // store 먼저, 그다음 sink. 서로 독립 (한쪽 실패가 다른 쪽을 막지 않는다)
        if (persistEvent) {
          try {
            await persistEvent(event)
          } catch (error) {
            notPersisted.push(event.id)
            const failure = new Error(`mext: event ${event.id} (${event.name}) was not persisted: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
            report(config, failure)
            recordNotPersisted(context.instrumentation, event, failure)
          }
        }
        if (!config?.sink) continue
        try {
          await config.sink(event)
        } catch (error) {
          report(config, error)
        }
      }
      return notPersisted
    },
    drop() {
      pending = undefined
    },
  }
}

/** 저장 실패 = 활성 명령 span 의 예외 이벤트 (payload 없음) */
function recordNotPersisted(instrumentation: Instrumentation | undefined, event: MextEvent, error: Error): void {
  try {
    const span = instrumentation?.otel?.trace.getActiveSpan?.()
    if (!span) return
    span.setAttribute("mext.event.id", event.id)
    span.setAttribute("mext.event.name", event.name)
    span.recordException(error)
  } catch {
    // 관측은 결과를 바꾸지 않는다
  }
}

function report(config: EventsConfig | undefined, error: unknown): void {
  try {
    ;(config?.onerror ?? defaultOnError)(error)
  } catch {
    // 보고는 응답을 바꾸지 않는다
  }
}

function defaultOnError(error: unknown): void {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
  process.stderr.write(`mext: events threw: ${message}\n`)
}

/** webhookSink 옵션 (Standard Webhooks, spec §11.2) */
export interface WebhookSinkOptions {
  /** https URL. http = 루프백 (localhost · 127.0.0.1 · [::1]) 만 */
  url: string
  /** "whsec_" + base64 (디코드 24–64 바이트) */
  secret: string
  /** 추가 헤더 (서명 헤더 · Content-Type 은 덮어쓸 수 없다) */
  headers?: Record<string, string>
  /** 요청 시간 상한 (ms). 기본 10000 */
  timeoutMs?: number
  /** 기본 globalThis.fetch */
  fetch?: typeof fetch
}

const WEBHOOK_TIMEOUT_MS = 10_000
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"])

/**
 * Standard Webhooks 서명 JSON POST sink. 이벤트 1건 = POST 1회, 재시도 없음.
 * 헤더 webhook-id (= event.id) · webhook-timestamp (초) · webhook-signature "v1,<base64 HMAC-SHA256(key, `${id}.${timestamp}.${body}`)>".
 * 2xx 아님 · 네트워크 오류 · 시간 초과 · 리디렉션 = 예외 (config.events.onerror)
 */
export function webhookSink(options: WebhookSinkOptions): (event: MextEvent) => Promise<void> {
  const url = webhookUrl(options?.url)
  const key = webhookKey(options?.secret)
  const timeoutMs = options.timeoutMs ?? WEBHOOK_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new TypeError("webhookSink: timeoutMs must be a positive integer")
  // 서명 헤더 · Content-Type 은 덮어쓸 수 없다 (대소문자 무관)
  const extra = Object.fromEntries(
    Object.entries(options.headers ?? {}).filter(([name]) => !/^(content-type|webhook-(id|timestamp|signature))$/i.test(name)),
  )
  const send = options.fetch ?? globalThis.fetch
  return async (event) => {
    const body = JSON.stringify(event)
    const timestamp = Math.floor(Date.now() / 1000).toString()
    const response = await send(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        ...extra,
        "content-type": "application/json",
        ...webhookHeaders(key, event.id, timestamp, body),
      },
      body,
    })
    // 본문은 읽지 않는다 (연결 정리)
    await response.body?.cancel().catch(() => {})
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`webhookSink: ${url} responded ${response.status} for event ${event.id} (${event.name})`)
    }
  }
}

/** Standard Webhooks 서명 헤더 */
function webhookHeaders(key: Uint8Array, id: string, timestamp: string, body: string): Record<string, string> {
  const signature = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")
  return { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": `v1,${signature}` }
}

function webhookUrl(value: unknown): string {
  const parsed = typeof value === "string" && URL.canParse(value) ? new URL(value) : undefined
  const ok = parsed !== undefined && (parsed.protocol === "https:" || (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)))
  if (!ok) throw new TypeError("webhookSink: url must be an https URL (http only for localhost)")
  return parsed.href
}

/** "whsec_<base64>" → key 바이트 (24–64) */
function webhookKey(value: unknown): Uint8Array {
  const match = typeof value === "string" ? /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(value) : null
  const key = match ? Buffer.from(match[1]!, "base64") : undefined
  if (key === undefined || key.length < 24 || key.length > 64) {
    throw new TypeError('webhookSink: secret must be "whsec_" followed by base64 of 24 to 64 bytes')
  }
  return key
}
