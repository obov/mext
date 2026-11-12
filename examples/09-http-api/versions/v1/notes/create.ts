import { z } from "zod"
import { defineVersion } from "@obov/mext"
import { noteV1, toV1 } from "./_note.ts"

// v1 요청 = { title, body } → v2 { title, content } (up). v1 응답 = v1 노트 (down)
export default defineVersion({
  input: z.object({ title: z.string().min(1), body: z.string() }),
  up: ({ title, body }) => ({ title, content: body }),
  output: noteV1,
  down: toV1,
})
