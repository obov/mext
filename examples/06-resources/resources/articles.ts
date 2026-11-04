import { CommandError, defineResource } from "@obov/mext"
import { articles, completeSlug, findArticle } from "../data.ts"

// 템플릿 자원 (RFC 6570 level 1). read 의 { slug } 타입 = 템플릿 변수에서 추론
export default defineResource({
  uri: "docs://articles/{slug}",
  title: "Article",
  description: "Article body as Markdown",
  mimeType: "text/markdown",
  // resources/list 에 구체 URI 를 싣는다 (resources/templates/list 에는 템플릿)
  list: () => articles.map((a) => ({ uri: `docs://articles/${a.slug}`, name: a.slug, title: a.title })),
  // completion/complete (ref/resource 의 변수 slug)
  complete: { slug: (value) => completeSlug(value) },
  read({ slug }) {
    const article = findArticle(slug)
    // CommandError = JSON-RPC -32000 + data { code, message, ...details }
    if (!article) throw new CommandError("NOT_FOUND", `Article ${slug} not found`, { slug })
    return article.body
  },
})
