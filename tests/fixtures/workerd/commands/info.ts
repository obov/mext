import { z } from "zod"
import { defineCommand } from "@obov/mext"

// 런타임 관측: ctx.publicUrl · MEXT_SECRET 가 process.env 에 보이는지 (값은 싣지 않는다) · 번들 import.meta.url
export default defineCommand({
  description: "Report runtime facts (public URL, whether MEXT_SECRET is set)",
  input: z.object({}),
  readOnly: true,
  execute: (_input, ctx) => ({
    publicUrl: ctx.publicUrl?.href ?? null,
    secret: typeof process.env.MEXT_SECRET === "string" && process.env.MEXT_SECRET.length > 0,
    moduleUrl: typeof import.meta.url === "string" ? import.meta.url : null,
  }),
})
