import { z } from "zod"
import { defineCommand } from "@obov/mext"

// CLI_UNCONVERTIBLE (z.never 는 플래그 · JSON 으로 표현 불가)
export default defineCommand({
  description: "Store nothing",
  input: z.object({ value: z.never() }),
  execute: ({ value }) => value,
})
