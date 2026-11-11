import { defineConfig, localPrincipal } from "@obov/mext"

// 표면별 노출 (expose) 테스트 (tests/expose.test.ts). 고객 CLI = 원격 형태 (내장 manifest = mcp 표면 기준).
// 로컬 주체의 표면 = EXPO_SURFACE (테스트가 정한다). 없으면 어댑터 기본 (cli · stdio)
export default defineConfig({
  cli: { bin: "expo", url: "http://127.0.0.1:9/mcp" },
  localPrincipal: () => ({
    ...localPrincipal("tester"),
    ...(process.env.EXPO_SURFACE ? { surface: process.env.EXPO_SURFACE } : {}),
  }),
})
