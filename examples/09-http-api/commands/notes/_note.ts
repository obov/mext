import { z } from "zod"

// `_` 접두 = private (명령어 아님). v2 (current) 의 노트 모양. v1 모양 = versions/v1/notes/_note.ts
export const note = z.object({
  id: z.string(),
  title: z.string(),
  content: z.string(),
  tags: z.array(z.string()),
  status: z.enum(["draft", "published"]),
  author: z.string(),
})
