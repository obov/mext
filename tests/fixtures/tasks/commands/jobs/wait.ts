import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { state } from "../../state.ts"

export default defineCommand({
  description: "Ask for a name, then greet",
  input: z.object({}),
  task: { ttlMs: 60_000 },
  async execute(_input, ctx) {
    state.waitStarted++
    const { name } = await ctx.ask({ kind: "input", message: "Your name?", schema: z.object({ name: z.string() }) })
    const ok = await ctx.ask({ kind: "confirm", message: `Greet ${name}?` })
    return { greeting: ok ? `hello ${name}` : "skipped" }
  },
})
