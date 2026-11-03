import { defineConfig } from "@obov/mext"

// Claude Code channel 형태: experimental claude/channel 선언 + 연결 시 서버 발신 알림
export default defineConfig({
  mcp: {
    name: "channel-fixture",
    instructions: "Events arrive as <channel> tags.",
    capabilities: { experimental: { "claude/channel": {} } },
    // 기본 = legacy (claude/channel 선언). CHANNEL_ERA=auto = 2026-07-28 경로 테스트
    stdioEra: process.env.CHANNEL_ERA as "auto" | "legacy" | undefined,
    onConnect: async (conn) => {
      process.stderr.write(`onConnect ${conn.era}\n`)
      // 권한 승인 relay: 요청 → 같은 request_id 로 allow 응답
      conn.onNotification("notifications/claude/channel/permission_request", async (params) => {
        await conn.notify("notifications/claude/channel/permission", { request_id: params.request_id, behavior: "allow" })
      })
      // 해제: 첫 수신 후 해제 → 두 번째는 무시
      const off = conn.onNotification("notifications/test/once", async () => {
        off()
        await conn.notify("notifications/test/seen", {})
      })
      await conn.notify("notifications/claude/channel", { content: "hello", meta: { era: conn.era } })
      return async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        process.stderr.write("cleanup done\n")
      }
    },
  },
})
