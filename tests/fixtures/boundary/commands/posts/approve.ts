import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"
import { state } from "../../state.ts"

// 승인 = 사람만 · 명시적 확인 플래그 필요 (authorize 가드). scopes 검사는 가드보다 먼저
export default defineCommand({
  description: "Approve a reviewed post",
  input: z.object({ id: z.string(), versionHash: z.string(), confirm: z.boolean().default(false) }),
  scopes: ["posts:approve"],
  audit: {
    target: (input) => ({ type: "post", id: input.id, version: input.versionHash }),
    summary: (input) => `Approved post ${input.id}`,
  },
  authorize(input, ctx) {
    if (ctx.caller.actor?.kind !== "human") return false
    if (!input.confirm) throw new CommandError("CONFIRM_REQUIRED", "Pass confirm: true to approve.")
    return true
  },
  execute({ id, versionHash }, ctx) {
    state.approved++
    return { id, versionHash, approvedBy: ctx.caller.actor?.id, surface: ctx.caller.surface }
  },
})
