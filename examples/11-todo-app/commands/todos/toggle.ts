import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { listFor, ownerOf, toggle } from "../../data.ts"

export default defineCommand({
  description: "Check or uncheck a todo (from the todo view)",
  title: "Toggle todo",
  input: z.object({
    id: z.string().describe("Todo ID"),
    done: z.boolean().optional().describe("New state. Omit = flip"),
  }),
  positional: ["id"],
  scopes: ["todos:write"],
  // 화면 전용 (visibility app): 모델 목록에서 빼는 것은 호스트. 보안 경계가 아니다 (specs/apps.md §6).
  // 모델 · 다른 클라이언트가 불러도 안전하게 authorize 로 지킨다: 자기 목록의 항목만
  ui: { visibility: ["app"] },
  authorize: ({ id }, ctx) => ownerOf(ctx.app.todos, id) === ctx.principal.id,
  audit: {
    target: ({ id }) => ({ type: "todo", id }),
    summary: ({ id }, result) => `${(result as { toggled?: { done: boolean } } | undefined)?.toggled?.done ? "Checked" : "Unchecked"} ${id}`,
  },
  async execute({ id, done }, ctx) {
    const toggled = toggle(ctx.app.todos, id, done)
    return { ...(await listFor(ctx)), toggled }
  },
})
