import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Reply pong",
  input: z.object({}),
  readOnly: true,
  execute: () => ({ pong: true }),
})
