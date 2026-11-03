import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { label } from "../lib/format.ts"

// zod 는 package.json dependencies 에 없음 → UNDECLARED_DEPENDENCY 경고
export default defineCommand({
  description: "Ping",
  input: z.object({ name: z.string().default("world") }),
  readOnly: true,
  execute: ({ name }, ctx) => ({ pong: label("ping", name), principal: ctx.principal.id }),
})
