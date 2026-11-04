import { z } from "zod"
import { CommandError, definePrompt } from "@obov/mext"
import { completeSlug, findArticle } from "../../data.ts"

// prompts/articles/summarize.ts → 프롬프트 이름 articles.summarize (고객이 MCP 클라이언트에서 고르는 템플릿)
export default definePrompt({
  title: "Summarize an article",
  description: "Summarize an article for a given audience",
  // 문자열 필드만 (MCP 프롬프트 인자 = 문자열). .describe() = 인자 설명
  args: z.object({
    slug: z.string().describe("Article slug"),
    audience: z.string().optional().describe("Who the summary is for"),
  }),
  complete: { slug: (value) => completeSlug(value) },
  render({ slug, audience }) {
    const article = findArticle(slug)
    if (!article) throw new CommandError("NOT_FOUND", `Article ${slug} not found`, { slug })
    // 배열 = PromptMessage 그대로 (string 반환 = user 메시지 1개). 자원 본문을 함께 싣는다
    return [
      {
        role: "user",
        content: { type: "resource", resource: { uri: `docs://articles/${slug}`, mimeType: "text/markdown", text: article.body } },
      },
      {
        role: "user",
        content: { type: "text", text: `Summarize "${article.title}" in three bullet points${audience ? ` for ${audience}` : ""}.` },
      },
    ]
  },
})
