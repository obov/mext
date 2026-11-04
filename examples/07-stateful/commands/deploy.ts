import { setTimeout as sleep } from "node:timers/promises"
import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Deploy an environment step by step",
  input: z.object({
    env: z.enum(["staging", "prod"]).describe("Target environment"),
    steps: z.number().int().min(1).max(100).default(3).describe("Number of steps"),
    delayMs: z.number().int().min(0).max(60_000).default(500).describe("Time per step in milliseconds"),
  }),
  positional: ["env"],
  examples: [{ env: "staging" }],
  // MCP: state.store + 클라이언트가 tasks 확장을 선언하면 task (CreateTaskResult → tasks/get 폴링). 아니면 동기 실행
  task: true,
  async execute({ env, steps, delayMs }, ctx) {
    // task = 재실행 없이 답을 기다림 (status input_required → tasks/update). 동기 MCP = MRTR 재시도 (라운드마다 재실행)
    // 두 경로 모두 맞도록 부수효과는 ask 뒤에 둔다
    if (env === "prod" && !(await ctx.ask({ kind: "confirm", message: "Deploy to prod?" }))) {
      throw new CommandError("DEPLOY_DECLINED", "Deploy to prod was declined", { env })
    }
    const uri = `deploys://${env}/status`
    for (let step = 1; step <= steps; step++) {
      ctx.app.deploys.set({ env, state: "running", step, steps })
      // 구독 중인 subscriptions/listen 스트림에 notifications/resources/updated (state 없음 · 로컬 CLI = no-op)
      await ctx.resourceUpdated(uri)
      try {
        await sleep(delayMs, undefined, { signal: ctx.signal })
      } catch (error) {
        // 취소: CLI Ctrl-C · MCP tasks/cancel · 응답 스트림 종료
        ctx.app.deploys.set({ env, state: "cancelled", step, steps })
        await ctx.resourceUpdated(uri)
        throw error
      }
      // CLI = stderr "[n/total] message", task = statusMessage, 동기 MCP = notifications/progress
      ctx.progress({ progress: step, total: steps, message: `step ${step}/${steps}` })
    }
    ctx.app.deploys.set({ env, state: "deployed", step: steps, steps })
    await ctx.resourceUpdated(uri)
    return { env, steps, status: "deployed" }
  },
})
