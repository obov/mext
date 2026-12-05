import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Publish a post",
  input: z.object({ id: z.string(), fail: z.boolean().optional() }),
  events: { "post.published": z.object({ id: z.string() }) },
  execute({ id, fail }, ctx) {
    ctx.emit("post.published", { id })
    if (fail) throw new CommandError("PUBLISH_REJECTED", "rejected")
    return { id, published: true }
  },
})
