import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"
import { note } from "./_note.ts"

export default defineCommand({
  description: "Publish a note",
  input: z.object({ id: z.string().describe("Note ID") }),
  output: note,
  positional: ["id"],
  scopes: ["notes:write"],
  // 항상 승인 필요. 웹 (client 방식) = 확인 창 → Mext-Approval: confirmed. 에이전트 = APPROVAL_REQUIRED (human_required)
  needsApproval: true,
  http: { method: "POST", path: "/notes/{id}/publish", errors: { NOTE_NOT_FOUND: 404 } },
  execute({ id }, ctx) {
    const found = ctx.app.notes.get(id)
    if (!found) throw new CommandError("NOTE_NOT_FOUND", `No note ${id}.`, { id })
    found.status = "published"
    return found
  },
})
