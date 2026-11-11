import { setTimeout as sleep } from "node:timers/promises"
import { z } from "zod"
import { defineCommand } from "@obov/mext"

const FORMATS = ["summary", "table"] as const

export default defineCommand({
  description: "Build a report of posts step by step (progress, task, asks for a format when none is given)",
  input: z.object({
    format: z.enum(FORMATS).optional().describe("Report format. Omit to be asked"),
    steps: z.number().int().min(1).max(20).default(5).describe("Number of steps"),
    delayMs: z.number().int().min(0).max(10_000).default(1000).describe("Time per step in milliseconds"),
  }),
  readOnly: true,
  examples: [{ format: "summary" }, {}],
  // tasks 확장을 선언한 클라이언트 (타입 client · inspector) = task 로 실행 (만들고 → 상태 조회). 그 외 = 동기 실행
  task: true,
  async execute({ format, steps, delayMs }, ctx) {
    // 입력 요청: format 이 없으면 묻는다. 묻는 것은 부수효과 앞에 둔다 (동기 MCP 는 답을 받은 뒤 처음부터 다시 실행한다)
    const chosen = format ?? (await ctx.ask({ kind: "input", message: "Which report format?", schema: z.object({ format: z.enum(FORMATS) }) })).format
    for (let step = 1; step <= steps; step++) {
      // 취소 (CLI Ctrl-C · tasks/cancel · 응답 스트림 종료) = 여기서 예외
      await sleep(delayMs, undefined, { signal: ctx.signal })
      // CLI = stderr "[n/total] message", task = statusMessage, 동기 MCP = notifications/progress
      ctx.progress({ progress: step, total: steps, message: `step ${step}/${steps}` })
    }
    const posts = ctx.app.studio.posts.list()
    const drafts = posts.filter((post) => post.status === "draft").length
    const published = posts.length - drafts
    return chosen === "table"
      ? { format: chosen, rows: [{ status: "draft", count: drafts }, { status: "published", count: published }] }
      : { format: chosen, text: `${posts.length} posts: ${drafts} draft, ${published} published` }
  },
})
