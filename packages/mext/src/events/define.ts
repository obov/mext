import type * as z from "zod"
import type { Principal } from "../principal.ts"

/**
 * 이벤트 정의 (spec §11.3 '정의'). 경로 중립: 이름 · 설명 · payload · 구독 필터 · 권한 · 외부 표현만 둔다.
 * 어느 경로 (MCP Events 등) 로 내보낼지 · TTL · 재시도는 config 의 경로 설정이 정한다.
 * 명령어 events: [def] · config events.mcp.expose: [def] 가 이 객체를 import 로 참조한다 (파일 스캔 없음)
 */

/** 구독 인자 스키마가 없으면 인자 = {} */
type ArgsOf<A> = A extends z.ZodType ? z.output<A> : Record<string, never>

/** 외부 표현: 밖으로 나가는 값 · 그 스키마 (events/list 의 payloadSchema) */
export interface EventExternal<P extends z.ZodType, X extends z.ZodType> {
  schema: X
  data(payload: z.output<P>, subscriber: Principal): z.input<X> | Promise<z.input<X>>
}

/** defineEvent 입력 */
export interface EventDefinition<N extends string, P extends z.ZodType, A extends z.ZodType | undefined, X extends z.ZodType> {
  /** 소문자 · 숫자 · - · _ 세그먼트를 . 으로 잇는다 (todo.created), 128자 이하 */
  name: N
  /** events/list 설명. 외부로 내보내는 이벤트에는 필수 (시작 시 검사) */
  description?: string
  title?: string
  payload: P
  /** 구독 인자 (→ inputSchema). 없음 = 인자 없음 */
  arguments?: A
  /** 구독 필터 (fanout 때). 없음 = 모두 통과 */
  match?(args: ArgsOf<A>, payload: z.output<P>): boolean
  /** 구독권: 구독 · 갱신 때 필요한 scopes */
  scopes?: readonly string[]
  /** 구독권: 인자가 가리키는 자원에 접근할 수 있는가 (구독 · 갱신 때) */
  canSubscribe?(args: ArgsOf<A>, principal: Principal): boolean | Promise<boolean>
  /** 수신권: 구독자가 이 데이터를 볼 수 있는가 (전송 시도마다). 외부로 내보내면 필수 */
  canReceive?(payload: z.output<P>, subscriber: Principal): boolean | Promise<boolean>
  /** 외부 표현. 없음 = payload 그대로 */
  external?: EventExternal<P, X>
}

/** defineEvent 결과 (동결). 이름 · payload 타입을 담는다 */
export type EventDef<N extends string = string, P extends z.ZodType = z.ZodType, A extends z.ZodType | undefined = z.ZodType | undefined, X extends z.ZodType = z.ZodType> = Readonly<
  EventDefinition<N, P, A, X>
> & { readonly name: N; readonly payload: P }

// 정의 객체 판별 (명령어 events 배열 · expose 검사). 구조가 같은 일반 객체는 정의가 아니다
const DEFINITIONS = new WeakSet<object>()

export function isEventDef(value: unknown): value is EventDef {
  return typeof value === "object" && value !== null && DEFINITIONS.has(value)
}

/** 이벤트 이름: 소문자 · 숫자 · - · _ 세그먼트를 . 으로 잇는다 (post.published) */
const EVENT_NAME = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/
export const EVENT_NAME_MAX = 128

export function isEventName(name: string): boolean {
  return name.length <= EVENT_NAME_MAX && EVENT_NAME.test(name)
}

export function isZodSchema(value: unknown): value is z.ZodType {
  return typeof value === "object" && value !== null && "_zod" in value && typeof (value as { safeParse?: unknown }).safeParse === "function"
}

export function defineEvent<const N extends string, P extends z.ZodType, A extends z.ZodType | undefined = undefined, X extends z.ZodType = P>(
  definition: EventDefinition<N, P, A, X>,
): EventDef<N, P, A, X> {
  const d = definition as Partial<EventDefinition<N, P, A, X>> | undefined
  if (typeof d !== "object" || d === null) throw new TypeError("defineEvent: definition must be an object")
  if (typeof d.name !== "string" || !isEventName(d.name)) {
    throw new TypeError(`defineEvent: invalid event name ${JSON.stringify(d.name)} (lowercase dot-separated segments, e.g. "todo.created", at most ${EVENT_NAME_MAX} characters)`)
  }
  const at = `defineEvent("${d.name}")`
  if (!isZodSchema(d.payload)) throw new TypeError(`${at}: payload must be a zod schema`)
  for (const key of ["description", "title"] as const) {
    if (d[key] !== undefined && (typeof d[key] !== "string" || d[key].trim() === "")) throw new TypeError(`${at}: ${key} must be a non-empty string`)
  }
  if (d.arguments !== undefined && !isZodSchema(d.arguments)) throw new TypeError(`${at}: arguments must be a zod schema`)
  for (const key of ["match", "canSubscribe", "canReceive"] as const) {
    if (d[key] !== undefined && typeof d[key] !== "function") throw new TypeError(`${at}: ${key} must be a function`)
  }
  if (d.scopes !== undefined && (!Array.isArray(d.scopes) || !d.scopes.every((s) => typeof s === "string" && s !== ""))) {
    throw new TypeError(`${at}: scopes must be an array of non-empty strings`)
  }
  if (d.external !== undefined) {
    const x = d.external as Partial<EventExternal<P, X>>
    if (typeof x !== "object" || x === null || !isZodSchema(x.schema) || typeof x.data !== "function") {
      throw new TypeError(`${at}: external must be { schema: zod schema, data: function }`)
    }
  }
  const def = Object.freeze({
    ...d,
    ...(d.scopes !== undefined ? { scopes: Object.freeze([...d.scopes]) } : {}),
    ...(d.external !== undefined ? { external: Object.freeze({ ...d.external }) } : {}),
  }) as EventDef<N, P, A, X>
  DEFINITIONS.add(def)
  return def
}
