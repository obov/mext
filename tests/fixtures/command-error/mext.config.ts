import { defineConfig } from "@obov/mext"

export default defineConfig({
  cli: { bin: "cecli", url: "http://127.0.0.1:9/mcp", errors: "./cli-errors.ts" },
})
