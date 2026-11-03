import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Merge options (intersection input)",
  input: z.object({ opts: z.intersection(z.object({ a: z.string() }), z.object({ b: z.string() })) }),
  async execute({ opts }) {
    return `${opts.a}+${opts.b}`
  },
})
