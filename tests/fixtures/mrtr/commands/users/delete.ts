import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { state } from "../../state.ts"

export default defineCommand({
  description: "Delete a user (asks for confirmation first)",
  input: z.object({ id: z.string() }),
  destructive: true,
  requiresConfirmation: true,
  execute: ({ id }) => {
    state.deleted.push(id)
    return { deleted: id }
  },
})
