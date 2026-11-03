import { z } from "zod"
import { defineCommand } from "@obov/mext"

/** 진행률 1회 보고 후 signal abort 까지 대기. 테스트가 globalThis 로 abort 를 관찰 */
export const state: { started: number; aborted: number } = ((globalThis as Record<string, unknown>).__mextJobsWait ??= {
  started: 0,
  aborted: 0,
}) as { started: number; aborted: number }

export default defineCommand({
  description: "Report progress, then wait until cancelled",
  input: z.object({ ms: z.number().int().default(10_000) }),
  readOnly: true,
  async execute({ ms }, ctx) {
    state.started++
    ctx.progress({ progress: 1, total: 2, message: "started" })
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
