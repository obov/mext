import { defineConfig } from "@obov/mext"

export default defineConfig({
  localPrincipal: { id: "builder", kind: "local", scopes: ["tasks:write"] },
})
