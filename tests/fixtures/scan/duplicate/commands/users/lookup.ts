import { z } from "zod"
import { defineCommand } from "@obov/mext"

// 별칭 users.get = 다른 명령어 ID 와 중복
export default defineCommand({
  description: "Lookup a user",
  input: z.object({ id: z.string() }),
  readOnly: true,
  aliases: ["get"],
  execute: ({ id }) => ({ id }),
})
