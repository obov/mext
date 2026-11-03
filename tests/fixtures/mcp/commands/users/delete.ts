import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Delete a user",
  input: z.object({ id: z.string() }),
  destructive: true,
  scopes: ["users:write"],
  execute: ({ id }) => ({ deleted: id }),
})
