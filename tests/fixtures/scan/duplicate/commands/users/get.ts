import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Get a user by ID",
  input: z.object({ id: z.string() }),
  output: z.object({ id: z.string(), name: z.string() }),
  readOnly: true,
  examples: [{ id: "usr_123" }],
  positional: ["id"],
  aliases: ["fetch", "show"],
  execute: ({ id }) => ({ id, name: "Ada" }),
})
