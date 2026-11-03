import { z } from "zod"
import { defineCommand } from "@obov/mext"

// import 시점 stdout 출력 (stdio 에서 stderr 로 가야 함)
console.log("echo module loaded")

export default defineCommand({
  description: "Echo text, writing noise to stdout",
  input: z.object({ text: z.string(), times: z.number().int().default(1) }),
  readOnly: true,
  execute: ({ text, times }, ctx) => {
    console.log("console.log from handler")
    console.info("console.info from handler")
    process.stdout.write("process.stdout.write from handler\n")
    return { echoed: Array(times).fill(text).join(" "), greeting: (ctx.app as { greeting?: string }).greeting }
  },
})
