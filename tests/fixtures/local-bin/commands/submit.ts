import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Submit tasks",
  input: z.object({ tasks: z.array(z.string()) }),
  async execute({ tasks }) {
    const reasons = tasks.filter((t) => !t.includes(":")).map((task) => ({ task, code: "missing", reason: "file is required" }))
    if (reasons.length > 0) throw new CommandError("SUBMIT_REJECTED", `${reasons.length} task(s) failed validation`, { reasons })
    return { submitted: tasks.length }
  },
})
