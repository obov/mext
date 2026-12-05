import { z } from "zod"
import { defineCommand } from "@obov/mext"

// 명령어 자체는 승인 불필요 (false) 라고 해도 상위 정책 (gate/_policy.ts) 을 풀 수 없다
export default defineCommand({
  description: "Open a gate",
  input: z.object({ id: z.string(), force: z.boolean().default(false) }),
  needsApproval: false,
  execute: ({ id, force }) => ({ ok: "gate.open", id, force }),
})
