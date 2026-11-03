import type { CliErrorFormatter } from "@obov/mext"

export default ((e) => {
  if (e.code === "SUBMIT_REJECTED") return { exitCode: 3, stderr: `${JSON.stringify({ code: e.code, error: e.message, details: e.details })}\n` }
  // 내장 명령 (mcp) 사용법 오류도 formatter 를 거친다
  if (e.code === "INVALID_ARGUMENT" && e.message.startsWith("unknown argument")) return { exitCode: 4, stderr: `formatted: ${e.message}\n` }
  return undefined
}) satisfies CliErrorFormatter
