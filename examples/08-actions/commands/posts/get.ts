import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Get a post",
  input: z.object({ id: z.string().describe("Post ID") }),
  positional: ["id"],
  readOnly: true,
  examples: [{ id: "p1" }],
  execute({ id }, ctx) {
    const post = ctx.app.studio.posts.get(id)
    if (!post) throw new CommandError("POST_NOT_FOUND", `No post ${id}.`, { id })
    return post
  },
})
