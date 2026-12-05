import { ANONYMOUS, defineConfig, unauthenticated } from "@obov/mext"
import { CALLERS } from "./callers.ts"
import { mextState, state } from "./state.ts"

// 모든 표면 (mext run · /mcp · stdio · HTTP API) 이 이 설정 하나를 쓴다. web 표면 = client 방식, kiosk 표면 = url 방식, 그 외 = ask
export default defineConfig({
  auth: ({ authorization }) => {
    if (authorization === undefined) return ANONYMOUS
    const principal = (CALLERS as Record<string, (typeof CALLERS)[keyof typeof CALLERS]>)[authorization.replace(/^Bearer\s+/i, "")]
    if (!principal) throw unauthenticated("invalid_token")
    return principal
  },
  localPrincipal: () => state.principal ?? CALLERS.plain,
  state: mextState,
  approval: {
    surfaces: { web: "client", kiosk: "url" },
    url: {
      page: (id) => {
        state.pages.push(id)
        return `https://parity.example/approve/${id}`
      },
    },
  },
  audit: { sink: (event) => void state.events.push(event), includeReadOnly: true, includeHidden: true },
  api: { versions: { v1: { status: "deprecated", deprecatedAt: "2026-01-01" }, v2: { status: "current" } } },
})
