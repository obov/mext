import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Job status (not a task)",
  input: z.object({ id: z.string() }),
  readOnly: true,
  async execute({ id }) {
    return { id, status: "ok" }
  },
})
