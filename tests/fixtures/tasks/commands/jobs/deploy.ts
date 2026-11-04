import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Deploy an environment",
  input: z.object({ env: z.string(), fail: z.boolean().optional() }),
  output: z.object({ env: z.string(), deployed: z.boolean() }),
  task: true,
  async execute({ env, fail }, ctx) {
    ctx.progress({ progress: 1, total: 2, message: `deploying ${env}` })
    await new Promise((resolve) => setTimeout(resolve, 20))
    if (fail) throw new CommandError("DEPLOY_FAILED", `deploy to ${env} failed`, { env })
    return { env, deployed: true, extra: "stripped by output" }
  },
})
