import { readFile } from "node:fs/promises"
import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Count lines of local files",
  input: z.object({ paths: z.array(z.string()).min(1), pattern: z.string().optional() }),
  positional: ["paths"],
  readOnly: true,
  async execute({ paths, pattern }, ctx) {
    const out = []
    for (const path of paths) {
      const lines = (await readFile(path, "utf8")).split("\n").filter((l) => l !== "" && (!pattern || l.includes(pattern)))
      out.push({ path, lines: lines.length })
    }
    return { principal: ctx.principal.kind, files: out }
  },
})
