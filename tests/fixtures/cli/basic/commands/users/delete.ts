import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Delete a user",
  input: z.object({ id: z.string() }),
  destructive: true,
  requiresConfirmation: true,
  scopes: ["users:write"],
  positional: ["id"],
  async execute({ id }, ctx) {
    const ok = await ctx.ask({ kind: "confirm", message: `Delete ${id}?` })
    return ok ? { deleted: id } : { deleted: null }
  },
})
