import { definePolicy } from "@obov/mext"

// 폴더 정책: force 일 때 승인 필요 (조건식). 명령어의 조건식과 OR
export default definePolicy({ needsApproval: (input) => input.force === true })
