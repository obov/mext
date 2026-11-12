import { z } from "zod"

// v1 의 노트 모양: 본문 = body, tags · author 없음 (v2 에서 content 로 이름이 바뀌고 tags · author 가 생겼다)
export const noteV1 = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  status: z.enum(["draft", "published"]),
})

/** v2 노트 → v1 노트 (응답 down) */
export const toV1 = (note: { id: string; title: string; content: string; status: "draft" | "published" }) => ({
  id: note.id,
  title: note.title,
  body: note.content,
  status: note.status,
})
