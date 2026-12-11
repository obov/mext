import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"

// 실패 영수증 (feedback.ref) 을 받는 명령어
export default defineCommand({
  description: "Always fails",
  input: z.object({}),
  readOnly: true,
  execute: () => {
    throw new CommandError("BOOM", "always fails")
  },
})
