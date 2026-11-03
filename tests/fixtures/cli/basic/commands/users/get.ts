import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Get a user by ID",
  input: z.object({
    id: z.string().describe("User ID"),
    verbose: z.boolean().optional(),
  }),
  readOnly: true,
  examples: [{ id: "usr_123" }, { id: "usr_123", verbose: true }],
  positional: ["id"],
  aliases: ["fetch"],
  execute: ({ id, verbose }) => (verbose ? { id, name: "Ada", email: "ada@example.com" } : { id, name: "Ada" }),
})
