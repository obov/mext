import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Submit tasks. Rejects tasks without a file",
  input: z.object({ tasks: z.array(z.string()) }),
  readOnly: true,
  execute: ({ tasks }) => {
    const reasons = tasks
      .filter((t) => !t.includes(":"))
      .map((task) => ({ task, file: `${task}.json`, path: "file", code: "missing", reason: "file is required" }))
    if (reasons.length > 0) throw new CommandError("SUBMIT_REJECTED", `${reasons.length} task(s) failed validation`, { reasons })
    return { submitted: tasks.length }
  },
})
