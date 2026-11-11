import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Sign off a draft so it can be published (editors only)",
  input: z.object({ id: z.string().describe("Post ID") }),
  positional: ["id"],
  scopes: ["posts:write"],
  examples: [{ id: "p2" }],
  // 허용 목록: 사람 표면 (web · cli) 에만 있다. 그 외 표면 (mcp · stdio) 에서는 없는 명령어와 같다 (목록에 없고, 호출 = UNKNOWN_COMMAND)
  expose: { "*": false, web: true, cli: true },
  // 보이는 표면에서도 호출마다 판정: 사람이고 편집자여야 한다. true 가 아니면 PERMISSION_DENIED (reason "authorize")
  authorize: (_input, ctx) => ctx.caller.actor?.kind === "human" && ctx.principal.claims?.role === "editor",
  audit: {
    target: ({ id }) => ({ type: "post", id }),
    summary: ({ id }) => `Reviewed post ${id}`,
  },
  execute({ id }, ctx) {
    const post = ctx.app.studio.posts.get(id)
    if (!post) throw new CommandError("POST_NOT_FOUND", `No post ${id}.`, { id })
    post.reviewedBy = ctx.caller.actor?.id ?? ctx.principal.id
    return post
  },
})
