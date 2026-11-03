import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { label } from "../../lib/format.ts"

export default defineCommand({
  description: "Add a task",
  input: z.object({ title: z.string() }),
  scopes: ["tasks:write"],
  positional: ["title"],
  execute: ({ title }) => ({ added: label("task", title) }),
})
