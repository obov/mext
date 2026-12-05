import { z } from "zod"
import { defineCommand } from "@obov/mext"

// 명령어가 모든 표면을 열어도 상위 정책 (hidden/_policy.ts) 을 풀 수 없다
export default defineCommand({
  description: "Peek a hidden item",
  input: z.object({}),
  readOnly: true,
  expose: { "*": true },
  execute: () => ({ ok: "hidden.peek" }),
})
