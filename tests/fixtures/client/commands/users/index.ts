import { z } from "zod"
import { defineCommand } from "@obov/mext"

// 네임스페이스 자체 명령어 (ID = users)
export default defineCommand({
  description: "Count users",
  input: z.object({}),
  readOnly: true,
  execute: () => 3,
})
