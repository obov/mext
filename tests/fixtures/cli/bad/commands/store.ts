import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Store anything",
  input: z.object({ value: z.any() }),
  execute: ({ value }) => value,
})
