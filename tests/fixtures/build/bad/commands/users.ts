import { z } from "zod"
import { defineCommand } from "@obov/mext"

// users.ts + users/ = PATH_COLLISION (users/ 쪽이 건너뛰어짐, 이 파일은 정상 명령어)
export default defineCommand({
  description: "Users",
  input: z.object({}),
  readOnly: true,
  execute: () => [],
})
