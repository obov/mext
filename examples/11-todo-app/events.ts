import { z } from "zod"
import type { MextConfig, Principal } from "@obov/mext"

type McpEventsExperiment = NonNullable<NonNullable<MextConfig["experimental"]>["mcpEvents"]>

/**
 * MCP Events 실험 설정 (specs/mext.md §11.2, README L7). 공개 API 아님 (config.experimental.mcpEvents).
 * TODO_EVENTS=1 일 때만 값이 있다. callback 호스트 = TODO_EVENT_CALLBACK_HOSTS (쉼표 목록, 필수).
 * 사람이 확인한 호스트만 넣는다 (첫 구독에 나타난 도메인을 그대로 믿지 않는다)
 */
export function todoEvents(env: Record<string, string | undefined>): McpEventsExperiment | undefined {
  if (env.TODO_EVENTS !== "1") return undefined
  return {
    events: {
      "todo.created": {
        title: "Todo created",
        description: "Fires when a todo is added to your list. keyword = only todos whose text contains it",
        arguments: z.object({ keyword: z.string().min(1).max(100).optional().describe("Only todos whose text contains this") }),
        match: (args, event) => typeof args.keyword !== "string" || (event.payload as { text: string }).text.toLowerCase().includes(args.keyword.toLowerCase()),
        // 수신 권한 = 구독자가 이 할 일을 볼 수 있는가. 할 일은 추가한 주체의 목록에만 있다 (data.ts owner = principal.id)
        canReceive: (event, subscriber: Principal) => event.principal.id === subscriber.id,
      },
    },
    callbackHosts: (env.TODO_EVENT_CALLBACK_HOSTS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  }
}
