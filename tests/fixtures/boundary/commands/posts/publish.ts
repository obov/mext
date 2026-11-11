import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { state } from "../../state.ts"

export default defineCommand({
  description: "Publish a post",
  input: z.object({ id: z.string(), versionHash: z.string().default("v1"), note: z.string().optional() }),
  aliases: ["release"],
  audit: {
    target: (input, result) => ({
      type: "post",
      id: input.id,
      version: input.versionHash,
      ...(result !== undefined ? { revision: (result as { revision: number }).revision } : {}),
    }),
    summary: (input) => `Published post ${input.id}`,
    input: (input) => ({ ...input, ...(input.note !== undefined ? { note: "[redacted]" } : {}) }),
  },
  execute({ id }) {
    state.published++
    return { id, revision: 2 }
  },
})
