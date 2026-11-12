/**
 * 예제 저장소 (메모리, 프로세스 하나). 매출 · 환불 요청.
 * 환불 = 도메인 상태 승인 (specs/apps.md §8): 화면은 요청 (pending) 만 남기고, 승인 · 실행은 사람 표면 (CLI) 의 명령어가 한다
 */

export const REGIONS = ["kr", "us"] as const
export type Region = (typeof REGIONS)[number]

export interface Order {
  id: string
  region: Region
  month: string
  amount: number
}

export interface RefundRequest {
  id: string
  orderId: string
  amount: number
  reason: string
  status: "pending" | "refunded" | "rejected"
  requestedBy: string
  decidedBy?: string
}

export interface Shop {
  orders: readonly Order[]
  refunds: Map<string, RefundRequest>
}

export function createShop(): Shop {
  const orders: Order[] = [
    { id: "o-101", region: "kr", month: "2026-09", amount: 120 },
    { id: "o-102", region: "kr", month: "2026-10", amount: 80 },
    { id: "o-103", region: "kr", month: "2026-10", amount: 45 },
    { id: "o-201", region: "us", month: "2026-09", amount: 300 },
    { id: "o-202", region: "us", month: "2026-10", amount: 150 },
  ]
  return { orders, refunds: new Map() }
}

/** 지역 매출 (월별 합계 · 주문 · 환불 요청). 환불된 금액은 합계에서 뺀다 */
export function salesReport(shop: Shop, region: Region) {
  const orders = shop.orders.filter((o) => o.region === region)
  const refunds = [...shop.refunds.values()].filter((r) => orders.some((o) => o.id === r.orderId))
  const refunded = (orderId: string): number =>
    refunds.filter((r) => r.orderId === orderId && r.status === "refunded").reduce((sum, r) => sum + r.amount, 0)
  const months = new Map<string, number>()
  for (const o of orders) months.set(o.month, (months.get(o.month) ?? 0) + o.amount - refunded(o.id))
  return {
    region,
    months: [...months].map(([month, total]) => ({ month, total })),
    orders: orders.map((o) => ({ id: o.id, month: o.month, amount: o.amount, refunded: refunded(o.id) })),
    refunds: refunds.map((r) => ({ id: r.id, orderId: r.orderId, amount: r.amount, status: r.status })),
  }
}

declare module "@obov/mext" {
  interface MextApp {
    shop: Shop
  }
}
