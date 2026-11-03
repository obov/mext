import { readFile } from "node:fs/promises"
import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Count lines of local text files",
  input: z.object({
    paths: z.array(z.string()).min(1).describe("Files to read (relative to the current directory)"),
    pattern: z.string().optional().describe("Count only lines containing this text"),
  }),
  positional: ["paths"],
  readOnly: true,
  examples: [{ paths: ["samples/clean.md"] }, { paths: ["samples/clean.md", "samples/messy.md"], pattern: "mext" }],
  async execute({ paths, pattern }) {
    const files = []
    for (const path of paths) {
      const lines = (await readFile(path, "utf8")).split("\n").filter((l) => l !== "" && (pattern === undefined || l.includes(pattern)))
      files.push({ path, lines: lines.length })
    }
    return files
  },
})
