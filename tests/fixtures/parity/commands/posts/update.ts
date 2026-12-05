import { z } from "zod"
import { defineCommand } from "@obov/mext"

// 조건식 승인: force 일 때만
export default defineCommand({
  description: "Update a post",
  input: z.object({ id: z.string(), force: z.boolean().default(false) }),
  needsApproval: (input) => input.force,
  execute: ({ id, force }) => ({ ok: "posts.update", id, force }),
})
