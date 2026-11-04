/** 예제 데이터 (commands/ · resources/ · prompts/ 밖이라 어디에도 등록되지 않음) */
export interface Article {
  slug: string
  title: string
  tags: readonly string[]
  body: string
}

export const articles: readonly Article[] = [
  {
    slug: "commands",
    title: "Writing commands",
    tags: ["intro", "cli"],
    body: "# Writing commands\n\nOne file = one command. The same command runs from the CLI and over MCP.\n",
  },
  {
    slug: "deploying",
    title: "Deploying",
    tags: ["ops"],
    body: "# Deploying\n\nmext build writes .mext/. mext start serves it without the sources.\n",
  },
  {
    slug: "getting-started",
    title: "Getting started",
    tags: ["intro"],
    body: "# Getting started\n\nInstall @obov/mext and write commands/greet.ts.\n",
  },
]

export const findArticle = (slug: string): Article | undefined => articles.find((a) => a.slug === slug)

/** completion 후보: 입력 중인 값으로 시작하는 slug */
export const completeSlug = (value: string): string[] => articles.map((a) => a.slug).filter((s) => s.startsWith(value))
