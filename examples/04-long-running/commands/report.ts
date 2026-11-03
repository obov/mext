import { setTimeout as sleep } from "node:timers/promises"
import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Build a report step by step (reports progress, stops on cancel)",
  input: z.object({
    steps: z.number().int().min(1).max(1000).default(5).describe("Number of steps"),
    delayMs: z.number().int().min(0).max(60_000).default(500).describe("Time per step in milliseconds"),
    failAt: z.number().int().min(1).optional().describe("Throw at this step (demo: instrumentation.ts onCommandError)"),
  }),
  readOnly: true,
  examples: [{ steps: 3, delayMs: 200 }],
  async execute({ steps, delayMs, failAt }, ctx) {
    const rows: string[] = []
    for (let step = 1; step <= steps; step++) {
      try {
        // ctx.signal: CLI = SIGINT (Ctrl-C), MCP HTTP = 응답 스트림 종료, stdio = notifications/cancelled
        await sleep(delayMs, undefined, { signal: ctx.signal })
      } catch (error) {
        // 정리 작업 위치. 로그는 stderr (stdio 의 stdout 은 MCP 메시지 전용)
        console.error(`report: cancelled after ${step - 1}/${steps} steps`)
        throw error
      }
      // 핸들러 예외 (MextError 외) = 응답 EXECUTION_ERROR + instrumentation.ts 의 onCommandError
      if (step === failAt) throw new Error(`report failed at step ${step}`)
      rows.push(`row ${step}`)
      // CLI = stderr "[n/total] message", MCP = notifications/progress (요청에 progressToken 이 있을 때)
      ctx.progress({ progress: step, total: steps, message: `step ${step}` })
    }
    return { steps, rows }
  },
})
