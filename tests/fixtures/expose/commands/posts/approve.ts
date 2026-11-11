import { z } from "zod"
import { defineCommand } from "@obov/mext"

// 허용 목록: 사람 표면 (cli · web) 에만 노출. mcp · stdio 를 포함한 나머지 표면에서는 없는 명령어
export default defineCommand({
  description: "Approve a post for publishing",
  input: z.object({ id: z.string() }),
  aliases: ["ok"],
  expose: { "*": false, cli: true, web: true },
  execute: ({ id }, ctx) => ({ id, approved: true, surface: ctx.caller.surface }),
})
