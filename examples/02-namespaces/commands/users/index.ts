import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { users } from "../../data.ts"

// commands/users/index.ts = 네임스페이스 자체 명령어 `users`
export default defineCommand({
  description: "Summarize users by role",
  input: z.object({}),
  readOnly: true,
  execute() {
    return {
      total: users.length,
      admins: users.filter((u) => u.role === "admin").length,
      members: users.filter((u) => u.role === "member").length,
    }
  },
})
