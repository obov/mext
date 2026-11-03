import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { markLoaded } from "../load-marker.ts"

markLoaded("ping")

export default defineCommand({
  description: "Ping",
  input: z.object({ name: z.string().default("world") }),
  readOnly: true,
  examples: [{ name: "mext" }],
  execute: ({ name }, ctx) => ({ pong: name, principal: ctx.principal.id }),
})
