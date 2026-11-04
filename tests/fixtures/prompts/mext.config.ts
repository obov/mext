import { ANONYMOUS, defineConfig, unauthenticated } from "@obov/mext"

// Bearer reader = repo:read · users:read, 없음 = anonymous, 그 외 = 401
export default defineConfig({
  app: () => ({ org: "acme" }) as never,
  auth({ authorization }) {
    if (authorization === undefined) return ANONYMOUS
    if (authorization === "Bearer reader") return { id: "reader", kind: "token", scopes: ["repo:read", "users:read"] }
    throw unauthenticated("invalid_token")
  },
})
