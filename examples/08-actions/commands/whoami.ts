import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Show the caller as the server sees it (surface, actor, principal)",
  input: z.object({}),
  readOnly: true,
  execute(_input, ctx) {
    const { surface, transport, actor, client } = ctx.caller
    const { id, kind, scopes, claims } = ctx.principal
    return {
      // 서버 (auth · localPrincipal) 가 정한 값
      surface,
      transport,
      actor: actor ?? null,
      principal: { id, kind, scopes, role: typeof claims?.role === "string" ? claims.role : null },
      // 클라이언트가 보낸 값 그대로 (검증되지 않는다. 권한 판정에 쓰지 않는다)
      client: client ?? null,
    }
  },
})
