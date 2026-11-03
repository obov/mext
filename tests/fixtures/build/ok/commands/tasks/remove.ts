import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Remove a task",
  input: z.object({ id: z.string() }),
  destructive: true,
  requiresConfirmation: true,
  scopes: ["tasks:write"],
  aliases: ["rm"],
  execute: ({ id }) => ({ removed: id }),
})
