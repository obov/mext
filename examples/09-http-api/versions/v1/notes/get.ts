import { defineVersion } from "@obov/mext"
import { noteV1, toV1 } from "./_note.ts"

// v1 응답 = v1 노트 모양. 요청은 v2 와 같다 (input · up 없음)
export default defineVersion({
  output: noteV1,
  down: toV1,
})
