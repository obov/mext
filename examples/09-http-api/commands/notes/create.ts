import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { note } from "./_note.ts"

export default defineCommand({
  description: "Create a draft note",
  input: z.object({
    title: z.string().min(1).describe("Title"),
    content: z.string().describe("Body text"),
    tags: z.array(z.string()).default([]).describe("Tags"),
  }),
  output: note,
  scopes: ["notes:write"],
  http: { method: "POST", path: "/notes" },
  execute: ({ title, content, tags }, ctx) => ctx.app.notes.create({ title, content, tags, author: ctx.caller.actor?.id ?? ctx.principal.id }),
})
