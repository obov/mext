import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { state } from "../../state.ts"

export default defineCommand({
  description: "Wait ms (or until cancelled), optionally reporting progress first",
  input: z.object({ ms: z.number().int(), report: z.boolean().default(false) }),
  readOnly: true,
  async execute({ ms, report }, ctx) {
    state.started++
    if (report) ctx.progress({ progress: 1, total: 2, message: "started" })
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms)
      ctx.signal.addEventListener("abort", () => {
        clearTimeout(timer)
        state.aborted++
        resolve()
      })
    })
    return { waited: !ctx.signal.aborted }
  },
})
