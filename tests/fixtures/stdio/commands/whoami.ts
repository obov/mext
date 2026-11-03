import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Return the request principal",
  input: z.object({}),
  readOnly: true,
  execute: (_input, ctx) => ctx.principal,
})
