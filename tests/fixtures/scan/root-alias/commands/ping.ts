import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Health check",
  input: z.object({}),
  readOnly: true,
  aliases: ["p"],
  execute: () => "pong",
})
