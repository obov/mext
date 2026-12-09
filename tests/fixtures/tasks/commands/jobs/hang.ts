import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { state } from "../../state.ts"

export default defineCommand({
  description: "Run until cancelled or released",
  input: z.object({}),
  task: true,
  async execute(_input, ctx) {
    ctx.progress({ progress: 3 })
    await new Promise<void>((resolve, reject) => {
      state.release = resolve
      ctx.signal.addEventListener("abort", () => {
        state.aborted++
        state.reasons.push(ctx.signal.reason)
        reject(ctx.signal.reason)
      })
    })
    return { released: true }
  },
})
