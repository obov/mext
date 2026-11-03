import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Purge everything",
  input: z.object({ id: z.string() }),
  destructive: true,
  scopes: ["admin"],
  execute: () => ({ purged: true }),
})
