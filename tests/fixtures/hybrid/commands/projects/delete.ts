import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Delete a project",
  input: z.object({ id: z.string() }),
  destructive: true,
  aliases: ["rm"],
  tool: "standalone",
  execute: ({ id }) => ({ deleted: id }),
})
