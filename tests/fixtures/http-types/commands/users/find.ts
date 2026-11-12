import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Find users by name",
  input: z.object({ q: z.string().min(1), limit: z.number().int().max(50).default(10) }),
  readOnly: true,
  http: { since: "v3" },
  execute: ({ q, limit }) => ({ items: [{ userId: "u1", displayName: q }].slice(0, limit) }),
})
