import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { clearDone, listFor } from "../../data.ts"

export default defineCommand({
  description: "Delete all checked todos from my list (asks for approval)",
  title: "Clear completed",
  input: z.object({}),
  scopes: ["todos:write"],
  destructive: true,
  // 승인 경로 실측용. 화면에서도 부르므로 빌드 경고 1줄 (specs/apps.md §8: 호스트가 화면 호출의 확인 표시 · MRTR 을 전달하지 않을 수 있다).
  // 여기서는 경고를 그대로 두고 호스트 동작을 기록한다 (README). 실제 서비스의 사람 확인 = 도메인 상태 승인 (examples/10-apps)
  needsApproval: true,
  ui: "./_views/todos.html",
  audit: {
    target: () => ({ type: "todo-list" }),
    summary: (_input, result) => `Cleared ${(result as { cleared?: number } | undefined)?.cleared ?? 0} checked todos`,
  },
  async execute(_input, ctx) {
    const cleared = clearDone(ctx.app.todos, ctx.principal.id)
    return { ...(await listFor(ctx)), cleared }
  },
})
