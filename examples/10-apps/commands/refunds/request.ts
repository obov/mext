import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Request a refund for an order (pending until a person approves it with refunds.approve)",
  input: z.object({
    orderId: z.string().describe("Order ID"),
    amount: z.number().positive().describe("Refund amount"),
    reason: z.string().min(1).max(200).describe("Reason"),
  }),
  scopes: ["refunds:request"],
  // 화면 전용 (visibility app): 모델 목록에서 빼는 것은 호스트. 보안 경계가 아니다 (specs/apps.md §6).
  // 모델 · 에이전트가 불러도 안전하게 authorize 로 지킨다: 주문 금액 이하 · 같은 주문에 열린 요청 없음
  ui: { visibility: ["app"] },
  authorize({ orderId, amount }, ctx) {
    const order = ctx.app.shop.orders.find((o) => o.id === orderId)
    if (order === undefined || amount > order.amount) return false
    return ![...ctx.app.shop.refunds.values()].some((r) => r.orderId === orderId && r.status === "pending")
  },
  audit: {
    target: ({ orderId }) => ({ type: "order", id: orderId }),
    summary: ({ orderId, amount }) => `Requested refund ${amount} for ${orderId}`,
  },
  // 도메인 상태 승인 (specs/apps.md §8): 요청은 상태를 pending 으로 남기기만. 승인 표시 · 확인 응답에 기대지 않는다
  execute({ orderId, amount, reason }, ctx) {
    const refunds = ctx.app.shop.refunds
    const id = `r-${refunds.size + 1}`
    if (refunds.has(id)) throw new CommandError("CONFLICT", `Refund ${id} already exists.`, { id })
    refunds.set(id, { id, orderId, amount, reason, status: "pending", requestedBy: ctx.caller.actor?.id ?? ctx.principal.id })
    return { id, status: "pending" as const, next: `a person approves it: refunds approve ${id} (web surface or CLI)` }
  },
})
