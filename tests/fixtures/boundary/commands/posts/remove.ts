import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Remove a post",
  input: z.object({ id: z.string() }),
  destructive: true,
  requiresConfirmation: true,
  scopes: ["posts:delete"],
  audit: { target: (input) => ({ type: "post", id: input.id }), summary: "Removed a post" },
  execute: ({ id }) => ({ id, removed: true }),
})
