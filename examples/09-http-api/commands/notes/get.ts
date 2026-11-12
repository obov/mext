import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"
import { note } from "./_note.ts"

export default defineCommand({
  description: "Get a note",
  input: z.object({ id: z.string().describe("Note ID") }),
  output: note,
  positional: ["id"],
  readOnly: true,
  // CommandError code → HTTP status (기본 422)
  http: { method: "GET", path: "/notes/{id}", errors: { NOTE_NOT_FOUND: 404 } },
  execute({ id }, ctx) {
    const found = ctx.app.notes.get(id)
    if (!found) throw new CommandError("NOTE_NOT_FOUND", `No note ${id}.`, { id })
    return found
  },
})
