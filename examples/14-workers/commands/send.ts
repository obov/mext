import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Send a message (demo: nothing is delivered). Asks for a signature, then for confirmation",
  input: z.object({
    to: z.string().describe("Recipient"),
    text: z.string().min(1).describe("Message text"),
  }),
  scopes: ["messages:write"],
  positional: ["to", "text"],
  examples: [{ to: "ada", text: "Deployed to Workers" }],
  async execute({ to, text }, ctx) {
    // MCP = 라운드마다 InputRequiredResult → 클라이언트가 inputResponses (+ 2라운드부터 requestState) 로 재시도 (MRTR).
    // requestState = MEXT_SECRET 으로 서명. 재시도가 다른 isolate 로 가도 검증되려면 모든 isolate 가 같은 MEXT_SECRET 을 써야 한다
    // CLI = 프롬프트 (TTY 없음 = INPUT_UNAVAILABLE)
    const { signature } = await ctx.ask({
      kind: "input",
      message: `Sign the message to ${to}`,
      schema: z.object({ signature: z.string().min(1).describe("Signature") }),
    })
    if (!(await ctx.ask({ kind: "confirm", message: `Send "${text}" to ${to} as ${signature}?` }))) {
      throw new CommandError("SEND_DECLINED", "Sending was declined", { to })
    }
    return { to, text, signature, sentBy: ctx.principal.id }
  },
})
