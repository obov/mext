import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Greet someone by name",
  input: z.object({
    name: z.string().describe("Who to greet"),
    excited: z.boolean().default(false).describe("End with an exclamation mark"),
  }),
  readOnly: true,
  positional: ["name"],
  examples: [{ name: "Ada" }, { name: "Ada", excited: true }],
  execute({ name, excited }) {
    return { message: `Hello, ${name}${excited ? "!" : "."}` }
  },
})
