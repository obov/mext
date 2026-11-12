import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { listOf, ownerOf, remove } from "../../data.ts"

export default defineCommand({
  description: "Remove a todo (from the todo view)",
  input: z.object({ id: z.string().describe("Todo ID") }),
  positional: ["id"],
  scopes: ["todos:write"],
  destructive: true,
  // 화면 전용 (visibility app) + authorize: 자기 목록의 항목만 (toggle 과 같은 판정, specs/apps.md §6)
  ui: { visibility: ["app"] },
  authorize: ({ id }, ctx) => ownerOf(ctx.app.todos, id) === ctx.principal.id,
  audit: {
    target: ({ id }) => ({ type: "todo", id }),
    summary: ({ id }) => `Removed ${id}`,
  },
  execute({ id }, ctx) {
    remove(ctx.app.todos, id)
    return { ...listOf(ctx.app.todos, ctx.principal.id), removed: id }
  },
})
