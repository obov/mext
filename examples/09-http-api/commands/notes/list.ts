import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { note } from "./_note.ts"

export default defineCommand({
  description: "List notes",
  input: z.object({ tag: z.string().optional().describe("Only notes with this tag") }),
  output: z.object({ notes: z.array(note) }),
  readOnly: true,
  // GET /api/v2/notes?tag=… (http 없음 = POST /api/v2/actions/notes.list 만)
  http: { method: "GET", path: "/notes" },
  execute: ({ tag }, ctx) => ({ notes: ctx.app.notes.list().filter((n) => tag === undefined || n.tags.includes(tag)) }),
})
