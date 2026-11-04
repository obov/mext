import { ANONYMOUS, defineConfig, unauthenticated } from "@obov/mext"

// Bearer reader = users:read, 없음 = anonymous, 그 외 = 401
export default defineConfig({
  app: () => ({ greeting: "hello" }) as never,
  auth({ authorization }) {
    if (authorization === undefined) return ANONYMOUS
    if (authorization === "Bearer reader") return { id: "reader", kind: "token", scopes: ["users:read"] }
    throw unauthenticated("invalid_token")
  },
})
