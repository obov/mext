import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Ping",
  input: z.object({}),
  readOnly: true,
  execute: () => "pong",
})
