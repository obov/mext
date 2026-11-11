import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { state } from "../../state.ts"

export default defineCommand({
  description: "Create a draft post",
  input: z.object({ title: z.string(), tags: z.array(z.string()).default([]) }),
  scopes: ["posts:write"],
  execute({ title, tags }, ctx) {
    const id = `p${state.posts.size + 1}`
    const post = { id, title, status: "draft" }
    state.posts.set(id, post)
    state.ran.push(`create:${id}`)
    return { ...post, tags, author: ctx.caller.actor?.id ?? null }
  },
})
