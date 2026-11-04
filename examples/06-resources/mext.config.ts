import { defineConfig } from "@obov/mext"

export default defineConfig({
  // 명령어 1개 = MCP 도구 1개 (articles.get · articles.search). output 이 있으면 outputSchema
  tools: "command",
})
