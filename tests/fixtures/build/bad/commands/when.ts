import { z } from "zod"
import { defineCommand } from "@obov/mext"

// SCHEMA_UNREPRESENTABLE (Date 는 JSON Schema 로 변환 불가)
export default defineCommand({
  description: "Schedule",
  input: z.object({ at: z.date() }),
  execute: ({ at }) => ({ at: at.toISOString() }),
})
