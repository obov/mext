import { z } from "zod"
import { defineCommand } from "@obov/mext"

/** URL 모드 ctx.ask. accept = 열기 동의 (완료 의미 아님) */
export default defineCommand({
  description: "Connect GitHub through a URL-mode request",
  input: z.object({ url: z.string().default("https://example.test/connect/github") }),
  async execute({ url }, ctx) {
    return { accepted: await ctx.ask({ kind: "url", message: "Connect GitHub", url }) }
  },
})
