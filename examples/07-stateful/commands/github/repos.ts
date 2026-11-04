import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"

export default defineCommand({
  description: "List GitHub repositories (connects GitHub first via a URL)",
  input: z.object({}),
  readOnly: true,
  async execute(_input, ctx) {
    const user = ctx.principal.id
    // URL 모드: 제3자 인가처럼 MCP 클라이언트를 거치면 안 되는 입력. ask 의 true = URL 열기 동의 (완료 의미 아님)
    // MRTR 은 라운드마다 재실행하므로 "저장소 조회 → 없으면 ask → 다시 조회" 순서
    if (!ctx.app.github.connected(user)) {
      const url = ctx.app.github.connectUrl(user)
      await ctx.ask({ kind: "url", message: "Connect your GitHub account", url })
      if (!ctx.app.github.connected(user)) throw new CommandError("NOT_CONNECTED", "GitHub is not connected", { url })
    }
    return { user, repos: [`${user}/api`, `${user}/web`] }
  },
})
