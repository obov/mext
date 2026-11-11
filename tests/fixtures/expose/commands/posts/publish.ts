import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Publish a post",
  input: z.object({ id: z.string() }),
  aliases: ["release"],
  execute: ({ id }, ctx) => ({ id, published: true, surface: ctx.caller.surface }),
})
