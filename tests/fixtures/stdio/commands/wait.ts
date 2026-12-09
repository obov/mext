import { z } from "zod"
import { defineCommand } from "@obov/mext"

/** signal abort 까지 대기. 다른 프로세스에서 관찰하도록 stderr 에 표시 */
export default defineCommand({
  description: "Wait until cancelled",
  input: z.object({ ms: z.number().int().default(30_000) }),
  async execute({ ms }, ctx) {
    process.stderr.write("wait:started\n")
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms)
      ctx.signal.addEventListener("abort", () => {
        clearTimeout(timer)
        process.stderr.write(`wait:aborted:${(ctx.signal.reason as { kind?: string }).kind}\n`)
        resolve()
      })
    })
    return { waited: !ctx.signal.aborted }
  },
})
