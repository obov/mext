import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Close a gate",
  input: z.object({ id: z.string() }),
  execute: ({ id }) => ({ ok: "gate.strict.close", id }),
})
