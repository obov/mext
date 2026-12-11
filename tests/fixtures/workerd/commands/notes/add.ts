import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Add a note (needs notes:write)",
  input: z.object({ text: z.string() }),
  scopes: ["notes:write"],
  http: { method: "POST", path: "/notes" },
  execute: ({ text }, ctx) => ({ text, by: ctx.principal.id }),
})
