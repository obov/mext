import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { state } from "../../state.ts"

// 사람 표면 (web) 에만 노출 + 사람만 (authorize)
export default defineCommand({
  description: "Approve a post for publishing",
  input: z.object({ id: z.string() }),
  scopes: ["posts:write"],
  expose: { "*": false, web: true },
  authorize: (_input, ctx) => ctx.caller.actor?.kind === "human" && ctx.caller.actor.id !== "intern",
  execute({ id }) {
    state.ran.push(`approve:${id}`)
    return { id, approved: true }
  },
})
