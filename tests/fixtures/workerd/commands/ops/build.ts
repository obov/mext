import { z } from "zod"
import { defineCommand } from "@obov/mext"

// 짧은 task (waitUntil 안에서 끝난다). tasks 확장 = state.store (DO) + 요청의 waitUntil + 클라이언트 선언
export default defineCommand({
  description: "Build an artifact (task)",
  input: z.object({ name: z.string() }),
  readOnly: true,
  task: true,
  async execute({ name }, ctx) {
    ctx.progress({ progress: 1, total: 2, message: "building" })
    await new Promise((resolve) => setTimeout(resolve, 100))
    return { built: name, task: ctx.task !== undefined }
  },
})
