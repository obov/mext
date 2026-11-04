import { defineResource } from "@obov/mext"

// 리터럴 문자 수 = notes/second.ts 와 같음 → 파일 경로 순으로 먼저
export default defineResource({
  uri: "notes://a{rest}",
  mimeType: "text/plain",
  description: "Notes starting with a",
  read: ({ rest }) => `first:${rest}`,
})
