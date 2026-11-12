import { z } from "zod"
import { defineVersion } from "@obov/mext"
import { noteV1, toV1 } from "./_note.ts"

export default defineVersion({
  output: z.object({ notes: z.array(noteV1) }),
  down: (o: { notes: Parameters<typeof toV1>[0][] }) => ({ notes: o.notes.map(toV1) }),
})
