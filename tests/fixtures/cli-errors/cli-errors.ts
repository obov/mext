import type { CliErrorFormatter } from "@obov/mext"

export default ((e) => {
  // undefined = mext 기본 출력 (텍스트 · exit code)
  if (e.code === "UNKNOWN_COMMAND" && e.message.includes("namespace")) return undefined
  return {
    exitCode: e.exitCode === 130 ? 130 : 1,
    stderr: `${JSON.stringify({ error: e.message, reasons: e.reasons, code: e.code })}\n`,
  }
}) satisfies CliErrorFormatter
