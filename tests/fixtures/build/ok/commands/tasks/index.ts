import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "List tasks",
  input: z.object({}),
  readOnly: true,
  execute: () => [],
})
