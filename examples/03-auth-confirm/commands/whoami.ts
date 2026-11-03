import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Show the caller (principal) as the server sees it",
  input: z.object({}),
  readOnly: true,
  execute(_input, ctx) {
    const { id, kind, scopes } = ctx.principal
    return { id, kind, scopes }
  },
})
