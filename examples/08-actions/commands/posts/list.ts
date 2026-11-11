import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "List posts",
  input: z.object({
    status: z.enum(["draft", "published"]).optional().describe("Only posts in this status"),
  }),
  readOnly: true,
  examples: [{}, { status: "draft" }],
  execute({ status }, ctx) {
    const posts = ctx.app.studio.posts
      .list()
      .filter((post) => status === undefined || post.status === status)
      .map(({ id, title, status, reviewedBy }) => ({ id, title, status, reviewed: reviewedBy !== null }))
    return { total: posts.length, posts }
  },
})
