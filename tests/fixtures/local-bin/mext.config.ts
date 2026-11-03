import { defineConfig } from "@obov/mext"

// 로컬 bin (cli.local): 핸들러를 사용자 PC 에서 실행
export default defineConfig({
  cli: { bin: "lb", local: true, errors: "./cli-errors.ts" },
  mcp: { name: "lb" },
})
