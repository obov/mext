import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"
import { orderPaid } from "../../events.ts"

export default defineCommand({
  description: "Record a payment for an order. Emits order.paid (delivered to subscribers when the call succeeds)",
  title: "Pay order",
  input: z.object({
    orderId: z.string().min(1).describe("Order ID"),
    total: z.number().int().positive().describe("Amount in minor units (cents)"),
    currency: z.string().length(3).default("USD").describe("ISO 4217 code"),
    customer: z.string().min(1).optional().describe("Customer ID (default = the caller; another customer needs orders:admin)"),
    note: z.string().max(200).optional().describe("Internal note (never sent to subscribers)"),
  }),
  positional: ["orderId", "total"],
  examples: [{ orderId: "o-1", total: 4200 }],
  scopes: ["orders:write"],
  // 이벤트 참조 = 정의 객체. 낼 때도 같은 객체를 넘긴다 (이름 오타 없음, 타입 = payload)
  events: [orderPaid],
  async execute({ orderId, total, currency, customer, note }, ctx) {
    const owner = customer ?? ctx.principal.id
    if (owner !== ctx.principal.id && !ctx.principal.scopes.includes("orders:admin")) {
      throw new CommandError("FORBIDDEN", "Paying for another customer needs orders:admin.", { customer: owner })
    }
    // 호출이 성공하면 store (공유 SQLite) 에 저장된다. 서버 worker 가 구독마다 전달한다 (이 호출이 CLI 프로세스여도 같다)
    ctx.emit(orderPaid, { orderId, customer: owner, total, currency, ...(note !== undefined ? { note } : {}) })
    return { orderId, customer: owner, total, currency, paid: true }
  },
})
