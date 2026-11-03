import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Always fails",
  input: z.object({}),
  readOnly: true,
  execute: () => {
    throw new Error("kaboom")
  },
})
