import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Publish a reviewed post",
  input: z.object({ id: z.string().describe("Post ID") }),
  positional: ["id"],
  scopes: ["posts:write"],
  examples: [{ id: "p1" }],
  // 항상 승인 필요. 확인 방식은 표면마다 (mext.config.ts approval.surfaces):
  //   web (client)  = 웹 앱이 확인 창을 띄우고 확인 표시를 실어 다시 호출. 표시 없음 = APPROVAL_REQUIRED (unconfirmed)
  //   그 외 (ask)    = mext 가 묻는다 (CLI [y/N] · --yes, MCP 입력 요청)
  //   에이전트       = 어느 방식이든 승인할 수 없다 = APPROVAL_REQUIRED (human_required)
  needsApproval: true,
  audit: {
    target: ({ id }) => ({ type: "post", id }),
    summary: ({ id }) => `Published post ${id}`,
  },
  execute({ id }, ctx) {
    const post = ctx.app.studio.posts.get(id)
    if (!post) throw new CommandError("POST_NOT_FOUND", `No post ${id}.`, { id })
    if (post.reviewedBy === null) throw new CommandError("NOT_REVIEWED", `Post ${id} has not been reviewed.`, { id, next: "posts.review" })
    post.status = "published"
    return { id, status: post.status, publishedBy: ctx.caller.actor?.id ?? ctx.principal.id, surface: ctx.caller.surface }
  },
})
