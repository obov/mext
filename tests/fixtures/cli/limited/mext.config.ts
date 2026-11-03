import { defineConfig } from "@obov/mext"

export default defineConfig({
  commandsDir: "cmds",
  localPrincipal: { id: "local:limited", kind: "local", scopes: ["reports:read"] },
})
