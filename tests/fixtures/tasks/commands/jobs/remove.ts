import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Remove a job (confirmation, then task)",
  input: z.object({ id: z.string() }),
  requiresConfirmation: true,
  task: true,
  async execute({ id }) {
    return { removed: id }
  },
})
