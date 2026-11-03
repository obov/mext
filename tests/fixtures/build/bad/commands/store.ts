import { z } from "zod"
import { defineCommand } from "@obov/mext"

// CLI_UNCONVERTIBLE (z.any 는 플래그로 표현 불가)
export default defineCommand({
  description: "Store anything",
  input: z.object({ value: z.any() }),
  execute: ({ value }) => value,
})
