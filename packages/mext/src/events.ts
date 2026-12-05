import { createHmac, randomUUID } from "node:crypto"
import type * as z from "zod"
import { callerFields, type AuditContext, type AuditEvent } from "./audit.ts"
import { traceIdOf } from "./invocation.ts"

/**
 * 이벤트 (spec §11.2). 명령어가 선언한 도메인 이벤트를 핸들러가 ctx.emit 으로 내고, 성공한 호출의 이벤트만 config.events.sink 로 넘긴다.
 * 감사 (§11.1) · resourceUpdated (§12.5) 와 독립이다. 재시도 · 영속은 core 밖 (sink 안에서 도입 프로젝트가 한다)
 */

/** defineCommand 의 events: { "<이름>": Zod 스키마 } */
export type EventSchemas = Record<string, z.ZodType>

/** mext.config.ts 의 events */
export interface EventsConfig {
  /** 이벤트 1건 전달. 응답 전에 await 한다 (emit 순서). 예외 = onerror (응답 불변), 다음 이벤트 계속 */
  sink: (event: MextEvent) => unknown
  /** sink 예외 보고. 기본 stderr 1줄 */
  onerror?: (error: unknown) => void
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

/** 이벤트 이름: 소문자 · 숫자 · - · _ 세그먼트를 . 으로 잇는다 (post.published) */
const EVENT_NAME = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/
const EVENT_NAME_MAX = 128

/** defineCommand 의 events 형식 문제. 없으면 undefined */
export function commandEventsProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return 'events must be an object ({ "<name>": zod schema })'
  for (const [name, schema] of Object.entries(value)) {
    if (name.length > EVENT_NAME_MAX || !EVENT_NAME.test(name)) {
      return `events: invalid event name "${name}" (lowercase dot-separated segments, e.g. "post.published", at most ${EVENT_NAME_MAX} characters)`
    }
    if (!isZodSchema(schema)) return `events["${name}"] must be a zod schema`
  }
  return undefined
}

function isZodSchema(value: unknown): value is z.ZodType {
  return typeof value === "object" && value !== null && "_zod" in value && typeof (value as { safeParse?: unknown }).safeParse === "function"
}

/** mext.config.ts 의 events 형식 문제. 없으면 undefined */
export function eventsConfigProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "events must be an object ({ sink })"
  const e = value as Record<string, unknown>
  const unknown = Object.keys(e).filter((k) => k !== "sink" && k !== "onerror")
  if (unknown.length > 0) return `unknown events key${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`
  if (typeof e.sink !== "function") return "events.sink must be a function"
  if (e.onerror !== undefined && typeof e.onerror !== "function") return "events.onerror must be a function"
  return undefined
}

/** startEvents 의 입력 (InvokeOptions 의 부분) */
export interface EventsContext extends AuditContext {
  events?: EventsConfig
}

/** 호출 1건의 이벤트 버퍼. deliver · drop 중 먼저 온 것만 적용, 그 뒤 emit = 버린다 */
export interface EventBuffer {
  /** ctx.emit. 미선언 이름 · 스키마 불일치 = TypeError */
  emit(name: string, payload: unknown): void
  /** 성공: 버퍼의 이벤트를 emit 순서대로 sink 에 넘긴다 (거부하지 않는다) */
  deliver(taskId?: string): Promise<void>
  /** 실패 · 취소 · 입력 대기 라운드: 버린다 */
  drop(): void
}

/** 호출 1건의 이벤트 버퍼. schemas = 로드한 명령어의 events (없음 = 모든 이름 미선언) */
export function startEvents(command: string, schemas: EventSchemas | undefined, context: EventsContext): EventBuffer {
  let pending: MextEvent[] | undefined = []
  return {
    emit(name, payload) {
      if (typeof name !== "string" || schemas === undefined || !Object.hasOwn(schemas, name)) {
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
      if (pending === undefined || context.events === undefined) return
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
      const config = context.events
      if (!events || !config) return
      for (const event of events) {
        if (taskId !== undefined) event.taskId = taskId
        try {
          await config.sink(event)
        } catch (error) {
          report(config, error)
        }
      }
    },
    drop() {
      pending = undefined
    },
  }
}

function report(config: EventsConfig, error: unknown): void {
  try {
    ;(config.onerror ?? defaultOnError)(error)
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
