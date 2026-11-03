import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Health check",
  input: z.object({}),
  readOnly: true,
  execute: (_input, ctx) => ({ pong: true, principal: ctx.principal.id, app: ctx.app }),
})
