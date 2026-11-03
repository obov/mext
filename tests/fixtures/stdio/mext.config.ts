import { defineConfig } from "@obov/mext"

export default defineConfig({
  app: () => {
    console.log("app() stdout noise")
    return { greeting: "hi" }
  },
  oauth: { authorizationServers: ["https://auth.example.com"] },
  localPrincipal: { id: "local:tester", kind: "local", scopes: ["*"] },
})
