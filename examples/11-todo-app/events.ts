import { z } from "zod"
import { defineEvent, type McpEventsConfig } from "@obov/mext"

/**
 * 도메인 이벤트 (specs/mext.md §11.2 · §11.3). 명령어 (commands/todos/add.ts) 가 events: [todoCreated] 로 참조하고,
 * MCP Events 노출은 mext.config.ts 의 events.mcp (todoEvents) 가 정한다
 */
export const todoCreated = defineEvent({
  name: "todo.created",
  title: "Todo created",
  description: "Fires when a todo is added to your list. keyword = only todos whose text contains it",
  // owner = 할 일 소유자 (data.ts owner = principal.id). 수신권 판정 재료이고 밖으로는 보내지 않는다 (external)
  payload: z.object({ id: z.string(), owner: z.string(), text: z.string() }),
  arguments: z.object({ keyword: z.string().min(1).max(100).optional().describe("Only todos whose text contains this") }),
  match: (args, payload) => args.keyword === undefined || payload.text.toLowerCase().includes(args.keyword.toLowerCase()),
  // 수신권 = 구독자가 이 할 일을 볼 수 있는가. 할 일은 추가한 주체의 목록에만 있다
  canReceive: (payload, subscriber) => payload.owner === subscriber.id,
  external: { schema: z.object({ id: z.string(), text: z.string() }), data: (payload) => ({ id: payload.id, text: payload.text }) },
})

/**
 * MCP Events 노출 (README L7). TODO_EVENTS=1 일 때만 값이 있다. callback 호스트 = TODO_EVENT_CALLBACK_HOSTS (쉼표 목록, 필수).
 * 사람이 확인한 호스트만 넣는다 (첫 구독에 나타난 도메인을 그대로 믿지 않는다)
 */
export function todoEvents(env: Record<string, string | undefined>): McpEventsConfig | undefined {
  if (env.TODO_EVENTS !== "1") return undefined
  const ttl = env.TODO_EVENT_TTL_MS === undefined ? undefined : Number(env.TODO_EVENT_TTL_MS)
  if (ttl !== undefined && !(Number.isInteger(ttl) && ttl >= 60_000)) throw new TypeError("TODO_EVENT_TTL_MS must be an integer >= 60000")
  return {
    expose: [todoCreated],
    callbackHosts: (env.TODO_EVENT_CALLBACK_HOSTS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    // 갱신 실측용: TODO_EVENT_TTL_MS = 기본 · 최대 구독 유지시간 (ms, 최소 60000). 없음 = 서버 기본 (15분 · 최대 24h)
    ...(ttl !== undefined ? { ttl: { defaultMs: ttl, maxMs: ttl } } : {}),
  }
}
