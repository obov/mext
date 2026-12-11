import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Reply with pong",
  input: z.object({ name: z.string().optional() }),
  readOnly: true,
  http: { method: "GET", path: "/ping" },
  execute: ({ name }) => ({ pong: name ?? "world" }),
})
