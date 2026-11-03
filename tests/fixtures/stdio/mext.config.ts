import { defineConfig } from "@obov/mext"

export default defineConfig({
  app: () => {
    console.log("app() stdout noise")
    return { greeting: "hi" }
  },
  localPrincipal: { id: "local:tester", kind: "local", scopes: ["*"] },
})
