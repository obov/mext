import { definePolicy } from "@obov/mext"

// 폴더 정책 (spec §4): admin/ 아래 모든 명령어 = 쓰기 권한 · 사람 표면 (web · cli) 에만 · 항상 승인.
// 명령어 파일에 같은 규칙을 반복해 적지 않는다. 하위 폴더 · 명령어는 이 규칙을 풀 수 없다 (좁히기만)
export default definePolicy({
  scopes: ["posts:write"],
  expose: { "*": false, web: true, cli: true },
  needsApproval: true,
})
