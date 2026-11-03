import { readFile } from "node:fs/promises"
import { z } from "zod"
import { CommandError, defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Check local text files for trailing whitespace and a missing final newline",
  input: z.object({
    paths: z.array(z.string()).min(1).describe("Files to check (relative to the current directory)"),
  }),
  positional: ["paths"],
  readOnly: true,
  examples: [{ paths: ["samples/clean.md"] }],
  async execute({ paths }) {
    const problems = []
    for (const path of paths) {
      const text = await readFile(path, "utf8")
      const lines = text.split("\n")
      lines.forEach((line, i) => {
        if (/[ \t]+$/.test(line)) problems.push({ path, line: i + 1, rule: "trailing-space", message: "trailing whitespace" })
      })
      if (text !== "" && !text.endsWith("\n")) {
        problems.push({ path, line: lines.length, rule: "final-newline", message: "missing final newline" })
      }
    }
    // 핸들러 정의 오류: 응답 본문 = { code, message, problems }. CLI · MCP 가 같은 본문, cli.errors 가 출력 형식을 정한다
    if (problems.length > 0) {
      const files = new Set(problems.map((p) => p.path)).size
      throw new CommandError("CHECK_FAILED", `${problems.length} problem(s) in ${files} file(s)`, { problems })
    }
    return { checked: paths.length, problems: 0 }
  },
})
