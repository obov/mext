import { z } from "zod"
import { defineCommand } from "@obov/mext"

// 배포 후 서버에 추가된 명령어 (빌드한 고객 CLI 의 내장 manifest 에 없음)
export default defineCommand({
  description: "Archive a note",
  input: z.object({ id: z.string() }),
  readOnly: true,
  execute: ({ id }) => ({ archived: id }),
})
