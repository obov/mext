import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Delete a note",
  input: z.object({ id: z.string().describe("Note ID") }),
  destructive: true,
  // CLI = [y/N] 프롬프트 또는 --yes, MCP = InputRequiredResult (elicitation) 후 재시도에서만 실행
  requiresConfirmation: true,
  scopes: ["notes:write"],
  positional: ["id"],
  examples: [{ id: "n1" }],
  execute({ id }, ctx) {
    ctx.app.notes.remove(id)
    return { deleted: id }
  },
})
