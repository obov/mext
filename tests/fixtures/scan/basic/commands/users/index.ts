import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "User summary",
  input: z.object({}),
  readOnly: true,
  execute: () => ({ total: 1 }),
})
