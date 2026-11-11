import { z } from "zod"
import { defineCommand } from "@obov/mext"

// output 스키마가 없는 명령어: 반환 타입 = execute 반환 (JSON 으로 전송된 모양: Date → string, undefined 속성 → 선택, 함수 제거)
export default defineCommand({
  description: "List users",
  input: z.object({ limit: z.number().default(10), role: z.enum(["admin", "member"]).optional() }),
  readOnly: true,
  async execute({ limit }) {
    return {
      total: 1,
      limit,
      items: [{ id: "usr_1", createdAt: new Date(0), nickname: undefined as string | undefined, format: () => "x" }],
    }
  },
})
