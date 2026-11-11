import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"
import { state } from "../../state.ts"

// 항상 승인 필요 (web 표면 = 요청의 확인 표시, 에이전트 = 승인할 수 없다)
export default defineCommand({
  description: "Publish a post",
  input: z.object({ id: z.string() }),
  scopes: ["posts:write"],
  needsApproval: true,
  execute({ id }, ctx) {
    const post = state.posts.get(id)
    if (!post) throw new CommandError("POST_NOT_FOUND", `No post ${id}.`, { id })
    post.status = "published"
    state.ran.push(`publish:${id}`)
    return { id, status: post.status, surface: ctx.caller.surface }
  },
})
