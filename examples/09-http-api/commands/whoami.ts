import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Show the caller as the server sees it",
  input: z.object({}),
  output: z.object({ id: z.string(), surface: z.string(), role: z.string().nullable() }),
  readOnly: true,
  http: { method: "GET", path: "/me" },
  execute: (_input, ctx) => ({
    id: ctx.principal.id,
    surface: ctx.caller.surface,
    role: typeof ctx.principal.claims?.role === "string" ? ctx.principal.claims.role : null,
  }),
})
