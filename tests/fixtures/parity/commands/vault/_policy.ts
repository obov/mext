import { definePolicy } from "@obov/mext"

// 폴더 정책 (mext.md §4): vault.* 는 scope "vault" 필요. 명령어 파일에는 scopes 가 없다
export default definePolicy({ scopes: ["vault"] })
