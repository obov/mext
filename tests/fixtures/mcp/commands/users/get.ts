import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Get a user by ID",
  input: z.object({ id: z.string() }),
  readOnly: true,
  examples: [{ id: "usr_123" }],
  aliases: ["fetch"],
  execute: ({ id }) => ({ id, name: "Ada" }),
})
