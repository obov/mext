import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { state } from "../../state.ts"

// 항상 승인 필요
export default defineCommand({
  description: "Publish a reviewed post",
  input: z.object({ id: z.string() }),
  needsApproval: true,
  audit: { target: (input) => ({ type: "post", id: input.id }) },
  execute({ id }, ctx) {
    state.ran.push(`publish:${id}`)
    return { id, published: true, by: ctx.caller.actor?.id ?? null, surface: ctx.caller.surface }
  },
})
