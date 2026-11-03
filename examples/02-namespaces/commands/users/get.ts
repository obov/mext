import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { users } from "../../data.ts"

export default defineCommand({
  description: "Get a user by ID",
  input: z.object({ id: z.string().describe("User ID (usr_…)") }),
  readOnly: true,
  positional: ["id"],
  aliases: ["show"],
  examples: [{ id: "usr_1" }],
  execute({ id }) {
    const user = users.find((u) => u.id === id)
    if (!user) throw new Error(`user ${id} not found`)
    return user
  },
})
