import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { orders } from "../../data.ts"

export default defineCommand({
  description: "List orders",
  input: z.object({
    status: z.enum(["open", "shipped", "cancelled"]).optional().describe("Only orders in this status"),
    userId: z.string().optional().describe("Only orders of this user"),
  }),
  readOnly: true,
  examples: [{ status: "open" }, { userId: "usr_2" }],
  execute({ status, userId }) {
    return orders.filter((o) => (status === undefined || o.status === status) && (userId === undefined || o.userId === userId))
  },
})
