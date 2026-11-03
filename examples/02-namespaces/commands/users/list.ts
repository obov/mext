import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { users } from "../../data.ts"

export default defineCommand({
  description: "List users",
  input: z.object({
    role: z.enum(["admin", "member"]).optional().describe("Only users with this role"),
    limit: z.number().int().positive().default(10).describe("Maximum number of users"),
  }),
  readOnly: true,
  examples: [{ role: "member" }],
  execute({ role, limit }) {
    return users.filter((u) => role === undefined || u.role === role).slice(0, limit)
  },
})
