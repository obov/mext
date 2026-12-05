import { defineConfig } from "@obov/mext"

// 별도 도구 (spec §12.2 tool: "standalone") 빌드 테스트 (tests/mcp-hybrid.test.ts). 노출 방식 = execute (기본)
export default defineConfig({
  cli: { bin: "hybrid", url: "http://127.0.0.1:9/mcp" },
})
