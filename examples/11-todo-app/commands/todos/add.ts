import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"
import { add, listFor, MAX_ITEMS } from "../../data.ts"
import { todoCreated } from "../../events.ts"
import { redactText } from "../../log.ts"

export default defineCommand({
  description: "Add a todo to my list. Returns the whole list (shown in the todo view)",
  title: "Add todo",
  input: z.object({ text: z.string().trim().min(1).max(200).describe("What to do") }),
  positional: ["text"],
  examples: [{ text: "Buy milk" }],
  scopes: ["todos:write"],
  // 도메인 이벤트 (specs/mext.md §11.2). TODO_EVENTS=1 이면 MCP Events 로 구독자에게 전달한다 (mext.config.ts events.mcp)
  events: [todoCreated],
  // 같은 화면: 에이전트가 추가한 결과도 목록 화면으로 그려진다 (호스트가 이 결과에 새 화면을 띄운다)
  ui: "./_views/todos.html",
  audit: {
    target: (_input, result) => ({ type: "todo", id: (result as { added?: { id: string } } | undefined)?.added?.id }),
    summary: "Added a todo",
    // 할 일 문장 = 길이만
    input: ({ text }) => ({ text: redactText(text) }),
  },
  async execute({ text }, ctx) {
    const added = add(ctx.app.todos, ctx.principal.id, text)
    if (added === undefined) throw new CommandError("LIST_FULL", `A list holds at most ${MAX_ITEMS} todos.`, { max: MAX_ITEMS })
    ctx.emit("todo.created", { id: added.id, owner: ctx.principal.id, text: added.text })
    return { ...(await listFor(ctx)), added }
  },
})
