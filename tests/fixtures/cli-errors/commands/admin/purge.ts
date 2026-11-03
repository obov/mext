import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Admin only",
  input: z.object({}),
  readOnly: true,
  scopes: ["admin"],
  execute: () => ({ purged: true }),
})
