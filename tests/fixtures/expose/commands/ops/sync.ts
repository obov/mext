import { z } from "zod"
import { defineCommand } from "@obov/mext"

// 숨김 목록: cli 에서만 숨긴다 (ops 네임스페이스의 유일한 명령어 = cli 에서는 네임스페이스도 없다)
export default defineCommand({
  description: "Sync the search index",
  input: z.object({}),
  expose: { cli: false },
  execute: (_input, ctx) => ({ synced: true, surface: ctx.caller.surface }),
})
