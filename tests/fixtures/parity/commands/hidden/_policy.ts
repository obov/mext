import { definePolicy } from "@obov/mext"

// 폴더 정책: web 표면에서만 보인다
export default definePolicy({ expose: { "*": false, web: true } })
