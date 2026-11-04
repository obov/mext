import { z } from "zod"
import { definePrompt } from "@obov/mext"

/** 후보 150개 ("100" … "249") */
const PRS = Array.from({ length: 150 }, (_, i) => String(100 + i))

export default definePrompt({
  title: "Review PR",
  description: "Review a pull request",
  args: z.object({ pr: z.string().describe("PR number"), focus: z.string().optional() }),
  complete: { pr: (value) => PRS.filter((pr) => pr.startsWith(value)) },
  scopes: ["repo:read"],
  render: ({ pr, focus }, ctx) => `Review ${(ctx.app as { org: string }).org} PR #${pr}${focus ? ` focusing on ${focus}` : ""}`,
})
