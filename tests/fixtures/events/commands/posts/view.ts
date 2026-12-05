import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "View a post",
  input: z.object({ id: z.string() }),
  readOnly: true,
  events: { "post.viewed": z.object({ id: z.string(), count: z.number().int() }) },
  execute({ id }, ctx) {
    ctx.emit("post.viewed", { id, count: 1 })
    return { id }
  },
})
