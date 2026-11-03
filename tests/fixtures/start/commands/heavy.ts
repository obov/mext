import { setTimeout as sleep } from "node:timers/promises"
import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { markLoaded } from "../load-marker.ts"

markLoaded("heavy")

export default defineCommand({
  description: "Write with progress",
  input: z.object({ steps: z.number().int().min(1).max(10) }),
  scopes: ["tasks:write"],
  async execute({ steps }, ctx) {
    for (let step = 1; step <= steps; step++) {
      await sleep(5, undefined, { signal: ctx.signal })
      ctx.progress({ progress: step, total: steps, message: `step ${step}` })
    }
    return { steps, by: ctx.principal.id }
  },
})
