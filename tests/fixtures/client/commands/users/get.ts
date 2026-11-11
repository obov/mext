import { z } from "zod"
import { defineCommand } from "@obov/mext"

// output 스키마가 있는 명령어: client 의 반환 타입 = z.output<output> (핸들러가 돌려준 passwordHash 는 스키마 밖이라 빠진다)
export default defineCommand({
  description: "Get a user",
  input: z.object({ id: z.string() }),
  output: z.object({ id: z.string(), name: z.string(), tags: z.array(z.string()).default([]) }),
  readOnly: true,
  examples: [{ id: "usr_1" }],
  execute: ({ id }) => ({ id, name: "Ada", passwordHash: "x" }),
})
