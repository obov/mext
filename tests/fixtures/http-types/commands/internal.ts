import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Not in the HTTP API",
  input: z.object({ n: z.number() }),
  http: false,
  execute: ({ n }) => n * 2,
})
