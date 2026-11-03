import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "List users",
  input: z.object({ limit: z.number().int().default(20) }),
  readOnly: true,
  aliases: ["ls"],
  execute: ({ limit }) => ({ limit, users: [] }),
})
