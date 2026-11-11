import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Recent audit events recorded by this project's audit sink (who changed what, from which surface)",
  input: z.object({
    limit: z.number().int().min(1).max(100).default(10).describe("Maximum number of events (newest first)"),
  }),
  readOnly: true,
  // 사람 표면에만. 에이전트 · 스크립트에게는 없는 명령어
  expose: { "*": false, web: true, cli: true },
  examples: [{ limit: 5 }],
  execute({ limit }, ctx) {
    // mext.config.ts 의 audit.sink 가 모은 이벤트. 기본 = 변경 명령어만 (readOnly 는 includeReadOnly: true 일 때)
    const events = ctx.app.studio.audit.recent(limit).map((event) => ({
      at: event.at,
      command: event.command,
      outcome: event.outcome,
      surface: event.surface,
      actor: event.actor ?? null,
      principal: event.principal.id,
      ...(event.error ? { error: event.error.code } : {}),
      ...(event.approval ? { approval: event.approval } : {}),
      ...(event.target ? { target: event.target } : {}),
      ...(event.summary !== undefined ? { summary: event.summary } : {}),
    }))
    return { total: events.length, events }
  },
})
