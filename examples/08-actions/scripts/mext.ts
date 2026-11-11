// mext CLI 를 데모 환경변수 (프로필의 토큰) 와 함께 실행한다.
//   npm run inspect -- commands --as editor,agent      = node scripts/mext.ts inspect commands --as editor,agent
//   node scripts/mext.ts inspect call --as agent posts.publish p1
import { spawn } from "node:child_process"
import { demoEnv, mextArgv, PROJECT } from "./env.ts"

const child = spawn(process.execPath, mextArgv(process.argv.slice(2)), { cwd: PROJECT, env: demoEnv(), stdio: "inherit" })
// Ctrl-C 는 터미널이 자식에게도 보낸다: 자식이 정리하고 끝나기를 기다린다
process.on("SIGINT", () => {})
process.on("SIGTERM", () => child.kill("SIGTERM"))
child.on("error", (error) => {
  process.stderr.write(`error: ${error.message}\n`)
  process.exit(1)
})
child.on("close", (code, signal) => process.exit(code ?? (signal === "SIGINT" ? 130 : 1)))
