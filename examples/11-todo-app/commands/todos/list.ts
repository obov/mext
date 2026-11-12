import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { listOf } from "../../data.ts"

export default defineCommand({
  description: "Show my todo list. Hosts with MCP Apps show it as an interactive view (check, remove, add)",
  input: z.object({}),
  readOnly: true,
  // 화면 진입 도구: _meta.ui.resourceUri = ui://todo/todos.list. 모델 · 화면 모두 부른다 (visibility 기본)
  ui: "./_views/todos.html",
  execute: (_input, ctx) => listOf(ctx.app.todos, ctx.principal.id),
})
