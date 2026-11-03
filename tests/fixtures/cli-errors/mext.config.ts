import { defineConfig } from "@obov/mext"

// cli.errors: 모든 오류 = exit 1 + stderr JSON { error, reasons } (기존 CLI 계약 유지 예)
export default defineConfig({
  cli: { bin: "errcli", url: "http://127.0.0.1:9/mcp", errors: "./cli-errors.ts" },
  localPrincipal: { id: "local:tester", kind: "local", scopes: [] },
})
