import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "List orders",
  input: z.object({}),
  readOnly: true,
  execute: () => [],
})
