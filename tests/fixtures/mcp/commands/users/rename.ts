import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Rename a user",
  input: z.object({ id: z.string(), name: z.string().min(1) }),
  execute: ({ id, name }, ctx) => ({ id, name, by: ctx.principal.id }),
})
