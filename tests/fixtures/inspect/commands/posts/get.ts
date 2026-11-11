import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"
import { state } from "../../state.ts"

export default defineCommand({
  description: "Get a post",
  input: z.object({ id: z.string() }),
  positional: ["id"],
  readOnly: true,
  scopes: ["posts:read"],
  examples: [{ id: "p1" }],
  execute({ id }) {
    const post = state.posts.get(id)
    if (!post) throw new CommandError("POST_NOT_FOUND", `No post ${id}.`, { id })
    return post
  },
})
