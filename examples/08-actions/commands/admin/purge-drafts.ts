import { z } from "zod"
import { defineCommand } from "@obov/mext"

// scopes · expose · 승인 = admin/_policy.ts. 이 파일에는 동작만
export default defineCommand({
  description: "Delete every draft post that has not been reviewed",
  input: z.object({}),
  destructive: true,
  audit: { summary: (_input, result) => `Purged ${(result as { removed: string[] } | undefined)?.removed.length ?? 0} unreviewed drafts` },
  execute(_input, ctx) {
    const removed = ctx.app.studio.posts
      .list()
      .filter((post) => post.status === "draft" && post.reviewedBy === null)
      .map((post) => post.id)
    for (const id of removed) ctx.app.studio.posts.remove(id)
    return { removed }
  },
})
