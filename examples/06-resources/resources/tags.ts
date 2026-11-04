import { defineResource } from "@obov/mext"
import { articles } from "../data.ts"

// 고정 URI 자원. 객체 반환 = JSON text (mimeType application/json)
export default defineResource({
  uri: "docs://tags",
  title: "Tags",
  description: "Article count per tag",
  read() {
    const counts: Record<string, number> = {}
    for (const tag of articles.flatMap((a) => a.tags)) counts[tag] = (counts[tag] ?? 0) + 1
    return counts
  },
})
