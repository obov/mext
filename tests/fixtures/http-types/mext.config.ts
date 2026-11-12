import { defineConfig } from "@obov/mext"

// 버전별 타입 · 스키마 fixture (tests/http-types.test.ts, specs/http.md §10)
export default defineConfig({
  types: { file: "./mext.gen.ts", schemas: "./mext.schemas.gen.ts" },
  api: {
    versions: {
      v1: { status: "retired" },
      v2: { status: "deprecated", deprecatedAt: "2026-11-01" },
      v3: { status: "current" },
    },
  },
})
