import { z } from "zod"
import { definePrompt } from "@obov/mext"

export default definePrompt({
  description: "Team member summary",
  args: z.object({ org: z.string().describe("Organization"), member: z.enum(["ann", "bob"]) }),
  complete: { member: (value, ctx) => [`${ctx.arguments.org ?? "-"}/${value}`, ctx.principal.id] },
  render: ({ org, member }) => `${org}/${member}`,
})
