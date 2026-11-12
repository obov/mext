import { defineVersion } from "@obov/mext"
import { noteV1, toV1 } from "./_note.ts"

export default defineVersion({
  output: noteV1,
  down: toV1,
})
