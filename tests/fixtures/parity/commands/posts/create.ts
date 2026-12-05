import { z } from "zod"
import { defineCommand } from "@obov/mext"

// scopes · anonymous
export default defineCommand({
  description: "Create a post",
  input: z.object({ title: z.string() }),
  scopes: ["posts:write"],
  execute: ({ title }) => ({ ok: "posts.create", title }),
})
