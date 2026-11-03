import type { CliErrorFormatter } from "@obov/mext"

export default ((e) =>
  e.code === "SUBMIT_REJECTED"
    ? { exitCode: 3, stderr: `${JSON.stringify({ code: e.code, error: e.message, details: e.details })}\n` }
    : undefined) satisfies CliErrorFormatter
