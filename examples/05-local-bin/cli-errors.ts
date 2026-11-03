import type { CliErrorFormatter } from "@obov/mext" // 타입만 (값 import 는 번들에 포함됨)

interface Problem {
  path: string
  line: number
  rule: string
  message: string
}

// CHECK_FAILED (commands/check.ts 의 CommandError) = exit 3. 사람용 = 문제마다 한 줄, --json = mext 기본 본문
// 그 외 오류 = undefined (mext 기본 출력 · exit code)
export default ((e) => {
  if (e.code !== "CHECK_FAILED") return undefined
  if (e.json) return { exitCode: 3 }
  const problems = (e.details.problems ?? []) as Problem[]
  const lines = problems.map((p) => `${`${p.path}:${p.line}`.padEnd(20)} ${p.rule.padEnd(14)} ${p.message}`)
  return { exitCode: 3, stderr: `${[...lines, e.message].join("\n")}\n` }
}) satisfies CliErrorFormatter
