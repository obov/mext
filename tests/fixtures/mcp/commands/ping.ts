import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Check that the server is up",
  input: z.object({}),
  readOnly: true,
  execute: (_input, ctx) => ({ pong: true, principal: ctx.principal.id }),
})
