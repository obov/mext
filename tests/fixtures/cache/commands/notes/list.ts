import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "List notes",
  input: z.object({ owner: z.string().optional() }),
  readOnly: true,
  execute: ({ owner }) => ({ notes: [], owner: owner ?? null }),
})
