import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Ping",
  input: z.object({ name: z.string().default("world") }),
  readOnly: true,
  execute: ({ name }) => ({ pong: name }),
})
