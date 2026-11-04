import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { articles } from "../../data.ts"

export default defineCommand({
  description: "Search articles by title or tag",
  input: z.object({
    q: z.string().optional().describe("Text in the title (case-insensitive)"),
    tag: z.string().optional().describe("Only articles with this tag"),
  }),
  // outputSchema 의 원본. 모든 어댑터 (CLI · MCP) 가 반환값을 검증하고, 결과 = 파싱한 값 (스키마 밖 키 제거)
  output: z.object({
    total: z.number(),
    items: z.array(z.object({ slug: z.string(), title: z.string(), uri: z.string() })),
  }),
  readOnly: true,
  positional: ["q"],
  examples: [{ q: "deploy" }, { tag: "intro" }],
  execute({ q, tag }) {
    const items = articles
      .filter((a) => q === undefined || a.title.toLowerCase().includes(q.toLowerCase()))
      .filter((a) => tag === undefined || a.tags.includes(tag))
      // uri = resources/articles.ts 의 자원. MCP 클라이언트는 resources/read 로 본문을 읽는다
      .map((a) => ({ slug: a.slug, title: a.title, uri: `docs://articles/${a.slug}`, tags: a.tags }))
    // tags 는 output 에 없어 결과에서 빠진다
    return { total: items.length, items }
  },
})
