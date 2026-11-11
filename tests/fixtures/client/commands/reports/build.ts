import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { stamp } from "../_shared.ts"

// 반환 없는 명령어 (client 반환 = null) · 필수 입력
export default defineCommand({
  description: "Build a report",
  input: z.object({ month: z.string(), sections: z.array(z.enum(["sales", "costs"])) }),
  aliases: ["make"],
  async execute({ month }) {
    stamp(month)
  },
})
