import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Greet someone",
  input: z.object({ name: z.string(), times: z.number().int().min(1).default(1) }),
  readOnly: true,
  execute: ({ name }) => ({ greeting: `hi ${name}` }),
})
