import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { markLoaded } from "../../load-marker.ts"

markLoaded("tasks.remove")

export default defineCommand({
  description: "Remove a task",
  input: z.object({ id: z.string() }),
  destructive: true,
  requiresConfirmation: true,
  scopes: ["tasks:write"],
  aliases: ["rm"],
  positional: ["id"],
  execute: ({ id }) => ({ removed: id }),
})
