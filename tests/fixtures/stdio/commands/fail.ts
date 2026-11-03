import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Always throws",
  input: z.object({}),
  readOnly: true,
  execute: () => {
    throw new Error("boom")
  },
})
