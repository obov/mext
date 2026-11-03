import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { orders, users } from "../../data.ts"

export default defineCommand({
  description: "Get an order with its user",
  input: z.object({ id: z.string().describe("Order ID (ord_…)") }),
  readOnly: true,
  positional: ["id"],
  examples: [{ id: "ord_1" }],
  execute({ id }) {
    const order = orders.find((o) => o.id === id)
    if (!order) throw new Error(`order ${id} not found`)
    return { ...order, user: users.find((u) => u.id === order.userId) ?? null }
  },
})
