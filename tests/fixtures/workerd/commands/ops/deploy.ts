import { z } from "zod"
import { defineCommand } from "@obov/mext"

// 승인 필요 명령어. DO store 가 있는 서비스 = URL 승인 (approval.surfaces mcp = "url"), 없는 서비스 = ask (MRTR confirm)
export default defineCommand({
  description: "Deploy a target (needs approval)",
  input: z.object({ target: z.string() }),
  needsApproval: true,
  execute: ({ target }, ctx) => ({ deployed: target, by: ctx.principal.id }),
})
