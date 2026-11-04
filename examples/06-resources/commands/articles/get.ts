import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"
import { findArticle } from "../../data.ts"

export default defineCommand({
  description: "Get an article (title, tags, body)",
  input: z.object({ slug: z.string().describe("Article slug") }),
  output: z.object({ slug: z.string(), title: z.string(), tags: z.array(z.string()), body: z.string() }),
  readOnly: true,
  positional: ["slug"],
  examples: [{ slug: "getting-started" }],
  execute({ slug }) {
    const article = findArticle(slug)
    if (!article) throw new CommandError("NOT_FOUND", `Article ${slug} not found`, { slug })
    return article
  },
})
