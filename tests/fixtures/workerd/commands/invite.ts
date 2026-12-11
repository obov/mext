import { z } from "zod"
import { defineCommand } from "@obov/mext"

// MRTR 2 라운드: 입력 → 확인 (2번째 재시도부터 서명된 requestState)
export default defineCommand({
  description: "Invite a user: asks for an email, then for confirmation",
  input: z.object({ team: z.string() }),
  async execute({ team }, ctx) {
    const { email } = await ctx.ask({ kind: "input", message: `Email to invite to ${team}?`, schema: z.object({ email: z.string().email() }) })
    const ok = await ctx.ask({ kind: "confirm", message: `Send invite to ${email}?` })
    return ok ? { invited: email, team } : { invited: null, team }
  },
})
