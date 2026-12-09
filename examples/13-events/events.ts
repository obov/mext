import { join } from "node:path"
import { z } from "zod"
import { defineEvent, type McpEventsConfig } from "@obov/mext"

/**
 * 주문 이벤트 (specs/mext.md §11.3). 정의는 경로 중립이다: 어느 경로로 내보낼지는 mext.config.ts 의 events.mcp 가 정한다.
 * 명령어 (commands/orders/pay.ts) 는 events: [orderPaid] 로 참조하고 ctx.emit(orderPaid, …) 로 낸다. order.shipped = 명령어가 아니라 배치 (scripts/ship-batch.ts) 가 낸다
 */

/** 구독 · 수신권 공통: 고객은 자기 주문, 운영 (orders:admin) 은 모든 주문 */
const canSee = (customer: string, subscriber: { id: string; scopes: readonly string[] }): boolean => subscriber.id === customer || subscriber.scopes.includes("orders:admin")

export const orderPaid = defineEvent({
  name: "order.paid",
  title: "Order paid",
  description: "Fires when an order you can see is paid. currency / minTotal = only matching orders",
  // customer · note = 수신권 판정 · 내부 메모 재료. 밖으로는 보내지 않는다 (external)
  payload: z.object({ orderId: z.string(), customer: z.string(), total: z.number().int(), currency: z.string(), note: z.string().optional() }),
  // 구독 필터 (구독자가 고른다): 인자 없음 = 모두 통과
  arguments: z.object({
    currency: z.string().length(3).optional().describe("Only orders in this currency (ISO 4217, e.g. USD)"),
    minTotal: z.number().int().min(0).optional().describe("Only orders whose total (minor units) is at least this"),
  }),
  match: (args, payload) => (args.currency === undefined || args.currency === payload.currency) && (args.minTotal === undefined || payload.total >= args.minTotal),
  // 구독권: 구독 · 갱신 때 필요한 scope
  scopes: ["orders:events"],
  // 수신권: 전송 시도마다 (필수). 이 구독자가 이 주문을 볼 수 있는가
  canReceive: (payload, subscriber) => canSee(payload.customer, subscriber),
  // 외부 표현: 밖으로 나가는 값 (events/list 의 payloadSchema). customer · note 는 나가지 않는다
  external: {
    schema: z.object({ orderId: z.string(), total: z.number().int(), currency: z.string() }),
    data: (payload) => ({ orderId: payload.orderId, total: payload.total, currency: payload.currency }),
  },
})

export const orderShipped = defineEvent({
  name: "order.shipped",
  title: "Order shipped",
  description: "Fires when an order you can see is handed to a carrier. carrier = only that carrier",
  payload: z.object({ orderId: z.string(), customer: z.string(), carrier: z.string(), trackingNo: z.string() }),
  arguments: z.object({ carrier: z.string().min(1).max(40).optional().describe("Only shipments by this carrier (e.g. dhl)") }),
  match: (args, payload) => args.carrier === undefined || args.carrier === payload.carrier,
  scopes: ["orders:events"],
  canReceive: (payload, subscriber) => canSee(payload.customer, subscriber),
  external: {
    schema: z.object({ orderId: z.string(), carrier: z.string(), trackingNo: z.string() }),
    data: (payload) => ({ orderId: payload.orderId, carrier: payload.carrier, trackingNo: payload.trackingNo }),
  },
})

/** 공유 SQLite 파일 (서버 · CLI · 배치가 같은 경로를 쓴다). ORDERS_EVENTS_DB 없음 = 이 예제의 .mext/orders-events.db */
export function ordersDbPath(env: Record<string, string | undefined>): string {
  return env.ORDERS_EVENTS_DB ?? join(import.meta.dirname, ".mext", "orders-events.db")
}

/**
 * MCP Events 노출. callback 호스트 = ORDERS_CALLBACK_HOSTS (쉼표 목록, 기본 = ChatGPT 커넥터 호스트). 사람이 확인한 호스트만 넣는다
 * (첫 구독에 나타난 도메인을 그대로 믿지 않는다). ORDERS_EVENT_TTL_MS = 구독 기본 · 최대 유지시간 (ms, 최소 60000)
 */
export function orderEvents(env: Record<string, string | undefined>): McpEventsConfig {
  const hosts = (env.ORDERS_CALLBACK_HOSTS ?? "connectors.api.openai.com").split(",").map((s) => s.trim()).filter(Boolean)
  const ttl = env.ORDERS_EVENT_TTL_MS === undefined ? undefined : Number(env.ORDERS_EVENT_TTL_MS)
  if (ttl !== undefined && !(Number.isInteger(ttl) && ttl >= 60_000)) throw new TypeError("ORDERS_EVENT_TTL_MS must be an integer >= 60000")
  return { expose: [orderPaid, orderShipped], callbackHosts: hosts, ...(ttl !== undefined ? { ttl: { defaultMs: ttl, maxMs: ttl } } : {}) }
}
