import { defineConfig } from "@obov/mext"

// 고객 CLI 스키마 캐시 · drift 테스트 (tests/cli-cache.test.ts). 실행 시 URL = CACHECLI_URL
export default defineConfig({
  cli: { bin: "cachecli", url: "http://127.0.0.1:9/mcp" },
})
