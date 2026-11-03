import { defineConfig } from "@obov/mext"

// Claude Code channel 형태: experimental claude/channel 선언 + 연결 시 서버 발신 알림
export default defineConfig({
  mcp: {
    name: "channel-fixture",
    instructions: "Events arrive as <channel> tags.",
    capabilities: { experimental: { "claude/channel": {} } },
    onConnect: async (conn) => {
      process.stderr.write(`onConnect ${conn.era}\n`)
      await conn.notify("notifications/claude/channel", { content: "hello", meta: { era: conn.era } })
      return async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        process.stderr.write("cleanup done\n")
      }
    },
  },
})
