import { defineConfig } from "@obov/mext"

// 타입 client fixture (tests/client-types.test.ts): types = mext dev · mext build 가 ./mext.gen.ts 생성
export default defineConfig({
  types: true,
})
