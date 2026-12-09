import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Report the task info the handler sees (ctx.task)",
  input: z.object({}),
  output: z.object({ taskId: z.string().nullable() }),
  task: true,
  async execute(_input, ctx) {
    return { taskId: ctx.task?.taskId ?? null }
  },
})
