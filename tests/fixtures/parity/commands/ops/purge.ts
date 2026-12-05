import { z } from "zod"
import { defineCommand } from "@obov/mext"

// 별도 도구 (mext.md §12.2): execute · split 에서도 명령어 ID 도구. 권한 판정은 노출 방식과 무관하게 같다
export default defineCommand({
  description: "Purge caches",
  input: z.object({ target: z.string() }),
  scopes: ["posts:write"],
  tool: "standalone",
  execute: ({ target }) => ({ ok: "ops.purge", target }),
})
