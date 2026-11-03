import { ANONYMOUS, defineConfig, unauthenticated } from "@obov/mext"

// Bearer writer = tasks:write, 없음 = anonymous, 그 외 = 401
export default defineConfig({
  auth({ authorization }) {
    if (authorization === undefined) return ANONYMOUS
    if (authorization === "Bearer writer") return { id: "writer", kind: "token", scopes: ["tasks:write"] }
    throw unauthenticated("invalid_token")
  },
  oauth: { authorizationServers: ["https://auth.example.com"] },
  server: { allowedOrigins: ["https://app.example.com"] },
  localPrincipal: { id: "starter", kind: "local", scopes: ["tasks:write"] },
})
