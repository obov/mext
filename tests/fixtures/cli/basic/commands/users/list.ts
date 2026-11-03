import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "List users",
  input: z.object({
    status: z.enum(["active", "disabled"]).default("active"),
    limit: z.number().int().min(1).default(10).describe("Max rows"),
    tag: z.array(z.string()).optional(),
    filter: z.object({ minAge: z.number().optional(), admin: z.boolean().optional() }).optional(),
  }),
  readOnly: true,
  examples: [{ status: "disabled", tag: ["a", "b"], filter: { minAge: 30 } }],
  execute: ({ status, limit, tag, filter }) =>
    [
      { id: "usr_1", name: "Ada", status, tags: tag ?? [] },
      { id: "usr_2", name: "Grace Hopper", status, tags: [], minAge: filter?.minAge },
    ].slice(0, limit),
})
