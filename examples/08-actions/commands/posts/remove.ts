import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Delete a post",
  input: z.object({ id: z.string().describe("Post ID") }),
  positional: ["id"],
  scopes: ["posts:write"],
  destructive: true,
  // needsApproval: true 와 같다 (이전 이름). 행위자 미지정 호출자 (script 프로필) = mext 가 확인을 묻는다 (입력 요청)
  requiresConfirmation: true,
  audit: {
    target: ({ id }) => ({ type: "post", id }),
    summary: ({ id }) => `Deleted post ${id}`,
  },
  execute({ id }, ctx) {
    // 없는 ID 도 성공 (멱등)
    return { id, removed: ctx.app.studio.posts.remove(id) }
  },
})
