import type { CliErrorFormatter } from "@obov/mext"

export default ((e) => ({
  exitCode: e.code === "SUBMIT_REJECTED" ? 3 : e.exitCode,
  stderr: `${JSON.stringify({ code: e.code, error: e.message, details: e.details })}\n`,
})) satisfies CliErrorFormatter
