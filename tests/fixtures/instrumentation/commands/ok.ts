import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { record } from "../record.ts"

export default defineCommand({
  description: "Echo the name",
  input: z.object({ name: z.string() }),
  readOnly: true,
  execute: ({ name }) => {
    record.seenRegisters.push(record.registers)
    return { hello: name }
  },
})
