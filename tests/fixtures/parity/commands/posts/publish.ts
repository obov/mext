import { z } from "zod"
import { defineCommand } from "@obov/mext"

// 항상 승인 필요
export default defineCommand({
  description: "Publish a post",
  input: z.object({ id: z.string() }),
  needsApproval: true,
  execute: ({ id }) => ({ ok: "posts.publish", id }),
})
