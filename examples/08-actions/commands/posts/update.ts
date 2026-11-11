import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Edit a post (editing a published post needs approval)",
  input: z.object({
    id: z.string().describe("Post ID"),
    title: z.string().min(1).optional().describe("New title"),
    body: z.string().optional().describe("New body text"),
  }),
  positional: ["id"],
  scopes: ["posts:write"],
  examples: [{ id: "p2", title: "Pricing update (v2)" }],
  // 조건부 승인: 이 호출에 승인이 필요한지를 입력 · 상태로 판정. 초안 = 바로 실행, 게시된 글 = 승인 필요
  // (없는 글 = 승인 불필요 → execute 가 POST_NOT_FOUND)
  needsApproval: ({ id }, ctx) => ctx.app.studio.posts.get(id)?.status === "published",
  audit: {
    target: ({ id }) => ({ type: "post", id }),
    summary: ({ id }) => `Edited post ${id}`,
  },
  execute({ id, title, body }, ctx) {
    const post = ctx.app.studio.posts.get(id)
    if (!post) throw new CommandError("POST_NOT_FOUND", `No post ${id}.`, { id })
    if (title !== undefined) post.title = title
    if (body !== undefined) post.body = body
    return post
  },
})
