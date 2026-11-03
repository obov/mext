import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { record } from "../record.ts"

export default defineCommand({
  description: "Always throws",
  input: z.object({ secret: z.string().optional() }),
  readOnly: true,
  execute: () => {
    record.seenRegisters.push(record.registers)
    throw new Error("boom failed")
  },
})
