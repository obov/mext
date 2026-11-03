import { defineConfig } from "@obov/mext"

export default defineConfig({
  // 로컬 bin: mext build → .mext/bin.js. 핸들러가 사용자 PC 에서 실행 (서버 · login 없음)
  // package.json bin { "textcheck": ".mext/bin.js" } · files [".mext"] · dependencies @obov/mext 로 패키지 자체를 배포
  cli: {
    bin: "textcheck",
    local: true,
    errors: "./cli-errors.ts", // CHECK_FAILED 를 "경로:줄 규칙 메시지" 줄 · exit 3 으로
  },
  // textcheck mcp serve = stdio MCP 서버 (serverInfo.name)
  mcp: { name: "textcheck" },
})
