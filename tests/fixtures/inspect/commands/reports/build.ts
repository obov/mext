import { z } from "zod"
import { defineCommand } from "@obov/mext"

// 진행률 + 입력 요청 (form)
export default defineCommand({
  description: "Build a report",
  input: z.object({ month: z.string().default("2026-01") }),
  readOnly: true,
  async execute({ month }, ctx) {
    ctx.progress({ progress: 1, total: 2, message: "collecting" })
    const { format } = await ctx.ask({ kind: "input", message: "Which format?", schema: z.object({ format: z.enum(["pdf", "csv"]) }) })
    ctx.progress({ progress: 2, total: 2, message: "rendering" })
    return { month, format }
  },
})
