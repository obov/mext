import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "List notes",
  input: z.object({ owner: z.string().optional().describe("Only notes of this owner") }),
  readOnly: true,
  scopes: ["notes:read"],
  execute({ owner }, ctx) {
    return ctx.app.notes.list().filter((n) => owner === undefined || n.owner === owner)
  },
})
