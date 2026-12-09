#!/usr/bin/env node
import { AbortReason } from "../errors.ts"
import { runCli } from "./main.ts"

// 첫 SIGINT = ctx.signal abort (핸들러 정리 후 exit 130), 두 번째 = 즉시 종료
const controller = new AbortController()
process.on("SIGINT", () => {
  if (controller.signal.aborted) process.exit(130)
  controller.abort(new AbortReason("cancelled", "Interrupted."))
})

const code = await runCli(process.argv.slice(2), { signal: controller.signal })
// 파이프 출력이 비워진 뒤 종료 (남은 핸들이 프로세스를 붙잡지 않게)
process.stdout.write("", () => process.stderr.write("", () => process.exit(code)))
