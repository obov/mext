import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { state } from "../../state.ts"

export default defineCommand({
  description: "Invite a user: asks for an email, then for confirmation",
  input: z.object({ team: z.string() }),
  async execute({ team }, ctx) {
    const { email } = await ctx.ask({
      kind: "input",
      message: `Email to invite to ${team}?`,
      schema: z.object({ email: z.string().email() }),
    })
    const ok = await ctx.ask({ kind: "confirm", message: `Send invite to ${email}?` })
    if (!ok) return { invited: null }
    state.invited.push(email)
    return { invited: email, team }
  },
})
