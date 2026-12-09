import { z } from "zod"
import { defineCommand, unauthenticated } from "@obov/mext"

/** 실패 · 취소 · 진행률 · 입력 요청 경로를 한 명령어로 */
export default defineCommand({
  description: "Run a job",
  input: z.object({ mode: z.enum(["ok", "fail", "auth", "wait", "ask", "url", "badurl"]) }),
  positional: ["mode"],
  async execute({ mode }, ctx) {
    ctx.progress({ progress: 1, total: 2, message: "started" })
    if (mode === "fail") throw new Error("job failed")
    if (mode === "auth") throw unauthenticated("invalid_token")
    if (mode === "wait") {
      await new Promise((_, reject) => {
        ctx.signal.addEventListener(
          "abort",
          () => {
            ;(globalThis as Record<string, unknown>).__mextCliAbortReason = ctx.signal.reason
            reject(new Error("aborted"))
          },
          { once: true },
        )
      })
    }
    if (mode === "ask") {
      const answer = await ctx.ask({ kind: "input", message: "Who?", schema: z.object({ name: z.string(), age: z.number() }) })
      return answer
    }
    if (mode === "url" || mode === "badurl") {
      const url = mode === "url" ? "https://example.test/connect/github" : "/connect/github"
      return { accepted: await ctx.ask({ kind: "url", message: "Connect GitHub", url }) }
    }
    ctx.progress({ progress: 2, total: 2 })
    return "done"
  },
})
