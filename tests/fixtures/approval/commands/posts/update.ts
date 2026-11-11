import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { state } from "../../state.ts"

// 조건부 승인: 발행된 글을 덮어쓸 때만 (force)
export default defineCommand({
  description: "Update a post",
  input: z.object({ id: z.string(), force: z.boolean().default(false) }),
  needsApproval: (input) => input.force,
  execute({ id, force }) {
    state.ran.push(`update:${id}:${String(force)}`)
    return { id, updated: true, force }
  },
})
