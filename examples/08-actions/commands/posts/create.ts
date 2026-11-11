import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Create a draft post",
  input: z.object({
    title: z.string().min(1).describe("Title"),
    body: z.string().default("").describe("Body text"),
  }),
  // readOnly 가 아닌 명령어 = anonymous 거부. scopes = 토큰에 이 scope 가 있어야 한다
  scopes: ["posts:write"],
  examples: [{ title: "Hello" }],
  audit: {
    target: (_input, result) => ({ type: "post", id: (result as { id?: string } | undefined)?.id }),
    summary: (input) => `Created draft "${input.title}"`,
  },
  execute({ title, body }, ctx) {
    // 누가 만들었는지 = 서버가 정한 행위자. 에이전트가 만든 초안도 여기에 남는다
    const author = ctx.caller.actor?.id ?? ctx.principal.id
    return ctx.app.studio.posts.create({ title, body, author })
  },
})
