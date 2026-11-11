import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { state } from "../../state.ts"

// destructive = 확인 요청 (ask 방식 표면에서는 MRTR confirm)
export default defineCommand({
  description: "Delete a post",
  input: z.object({ id: z.string() }),
  scopes: ["posts:write"],
  destructive: true,
  requiresConfirmation: true,
  execute({ id }) {
    state.ran.push(`remove:${id}`)
    return { id, removed: state.posts.delete(id) }
  },
})
