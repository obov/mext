import { definePolicy } from "@obov/mext"

// 하위 폴더 정책: 항상 승인 필요 (상위 조건식보다 강한 쪽)
export default definePolicy({ needsApproval: true })
