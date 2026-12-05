import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Roll back an environment to idle",
  input: z.object({ env: z.enum(["staging", "prod"]).describe("Target environment") }),
  positional: ["env"],
  destructive: true,
  // 승인 필요. 확인 방식 = 표면마다 (mext.config.ts approval.surfaces): mcp = url (승인 페이지), 그 외 (cli · stdio) = ask
  needsApproval: true,
  async execute({ env }, ctx) {
    ctx.app.deploys.set({ env, state: "idle", step: 0, steps: 0 })
    await ctx.resourceUpdated(`deploys://${env}/status`)
    return { env, status: "rolled_back" }
  },
})
