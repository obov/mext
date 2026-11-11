import { z } from "zod"
import { defineCommand } from "@obov/mext"

// 호출자 확인 + 받은 Authorization 헤더 값을 그대로 돌려준다 (기록에서 가려지는지 확인용)
export default defineCommand({
  description: "Show the caller",
  input: z.object({ echo: z.string().optional() }),
  readOnly: true,
  execute: ({ echo }, ctx) => ({
    id: ctx.principal.id,
    surface: ctx.caller.surface,
    actor: ctx.caller.actor ?? null,
    client: ctx.caller.client?.name ?? null,
    ...(echo !== undefined ? { echo } : {}),
  }),
})
