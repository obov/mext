import { z } from "zod"
import { definePrompt } from "@obov/mext"

export default definePrompt({
  description: "Always throws (handler bug)",
  args: z.object({ q: z.string().optional() }),
  complete: { q: () => 42 as never },
  render() {
    throw new Error("boom")
  },
})
