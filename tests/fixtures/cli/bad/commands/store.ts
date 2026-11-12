import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Store nothing",
  input: z.object({ value: z.never() }),
  execute: ({ value }) => value,
})
