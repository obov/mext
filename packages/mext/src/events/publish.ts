import { createHash, randomUUID } from "node:crypto"
import { canonicalJson } from "../manifest.ts"
import type { z } from "zod"
import type { Principal } from "../principal.ts"
import { isEventDef, type EventDef } from "./define.ts"
import type { EventStore, StoredEvent } from "./store.ts"

/**
 * 요청 밖 발행 (specs/mext.md §11.3 '요청 밖 발행'). 명령 호출 없이 서버 코드 (cron · 큐 소비자 · 웹훅 수신) 가 이벤트를 낸다.
 * 성공 = persisted (store.appendEvent). fan-out · 전달 = 전달 worker. config.events.sink 로는 보내지 않는다 (명령 이벤트만)
 */

/** 요청 밖 이벤트. 명령 이벤트 (MextEvent) 와 별도 타입: origin 유무로 구분한다 */
export interface ServerEvent<N extends string = string, P = unknown> {
  origin: "server"
  id: string
  name: N
  payload: P
  /** 발행 위치 (예: "cron:digest", "webhook:stripe"). 기록용 */
  source: string
  /** ISO 시각 */
  at: string
  /** 발행 기록일 뿐 수신 권한과 무관 */
  principal?: Principal
  traceId?: string
}

export interface PublishOptions {
  /** 발행 위치 (비어 있지 않은 문자열) */
  source: string
  principal?: Principal
  /** 멱등 키. 같은 id 로 재시도 = 1건 (G11). 생략 = evt_<uuid> */
  id?: string
}

export interface PublishResult {
  id: string
  status: "appended" | "duplicate"
}

/** payload = 정의의 payload 스키마 입력 타입 (저장 값 = 스키마 통과 뒤 값) */
export type Publish = <N extends string, P extends z.ZodType>(def: EventDef<N, P, any, any>, payload: z.input<P>, options: PublishOptions) => Promise<PublishResult>

/** id 상한 (webhook-id · 헤더에 실린다) */
export const EVENT_ID_MAX = 200

/** G11 내용 hash = sha256(canonical(name, payload)). payload = 스키마 통과 뒤 값 */
export function eventHash(name: string, payload: unknown): string {
  return createHash("sha256").update(canonicalJson([name, payload])).digest("hex")
}

/**
 * store 에 묶인 publish. 핸들을 얻는 방법 (config 연동) = 어댑터가 정한다. 직접 store 를 가진 서버 코드는 이것을 쓴다.
 *
 *   const publish = createPublisher(store)
 *   await publish(todoCreated, { id, owner, text }, { source: "cron:import", id: `import:${row.id}` })
 */
export function createPublisher(store: EventStore): Publish {
  if (typeof store !== "object" || store === null || typeof store.appendEvent !== "function") {
    throw new TypeError("createPublisher: store must be an EventStore")
  }
  return async (def, payload, options) => {
    if (!isEventDef(def)) throw new TypeError("publish: def must be a defineEvent result")
    if (typeof options !== "object" || options === null) throw new TypeError("publish: options ({ source }) are required")
    if (typeof options.source !== "string" || options.source.trim() === "") throw new TypeError("publish: source must be a non-empty string")
    if (options.id !== undefined && (typeof options.id !== "string" || options.id === "" || options.id.length > EVENT_ID_MAX)) {
      throw new TypeError(`publish: id must be a non-empty string of at most ${EVENT_ID_MAX} characters`)
    }
    let parsed: ReturnType<typeof def.payload.safeParse>
    try {
      parsed = def.payload.safeParse(payload)
    } catch (error) {
      throw new TypeError(`publish: payload for "${def.name}" does not match its schema: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.length > 0 ? i.path.join(".") : "(root)"}: ${i.message}`).join("; ")
      throw new TypeError(`publish: payload for "${def.name}" does not match its schema: ${issues}`)
    }
    const id = options.id ?? `evt_${randomUUID()}`
    const now = Date.now()
    const event: StoredEvent = {
      id,
      name: def.name,
      payload: parsed.data,
      hash: eventHash(def.name, parsed.data),
      at: now,
      meta: {
        origin: "server",
        source: options.source,
        ...(options.principal !== undefined ? { principal: structuredClone(options.principal) } : {}),
      },
    }
    let status: Awaited<ReturnType<EventStore["appendEvent"]>>
    try {
      status = await store.appendEvent(event, now)
    } catch (error) {
      // payload 는 싣지 않는다
      throw new Error(`mext: event ${id} (${def.name}) was not persisted: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    if (status === "conflict") throw new Error(`mext: event ${id} (${def.name}) conflicts with a stored event of the same id and different content`)
    return { id, status }
  }
}

/** 저장된 요청 밖 이벤트 → ServerEvent (worker · 관측용). meta.origin 이 "server" 가 아니면 undefined */
export function serverEventOf(event: StoredEvent): ServerEvent | undefined {
  const meta = event.meta
  if (meta?.origin !== "server" || typeof meta.source !== "string") return undefined
  return {
    origin: "server",
    id: event.id,
    name: event.name,
    payload: event.payload,
    source: meta.source,
    at: new Date(event.at).toISOString(),
    ...(meta.principal !== undefined ? { principal: meta.principal as Principal } : {}),
    ...(typeof meta.traceId === "string" ? { traceId: meta.traceId } : {}),
  }
}
