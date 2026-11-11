import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Get a post",
  input: z.object({ id: z.string() }),
  readOnly: true,
  execute: ({ id }) => ({ id, title: "Hello" }),
})
