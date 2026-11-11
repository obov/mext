import { defineConfig, localPrincipal, unauthenticated, type Principal } from "@obov/mext"
import { state } from "./state.ts"

// 승인 (tests/approval.test.ts): web 표면 = 클라이언트가 확인받고 확인 표시를 싣는다. 그 외 표면 = ask
const TOKENS: Record<string, Principal> = {
  web: { id: "user_1", kind: "token", scopes: ["*"], surface: "web", actor: { kind: "human", id: "user_1" } },
  bot: { id: "bot_1", kind: "token", scopes: ["*"], actor: { kind: "agent", id: "happy-bot" } },
}

export default defineConfig({
  auth: ({ authorization }) => {
    const principal = TOKENS[(authorization ?? "").replace(/^Bearer\s+/i, "")]
    if (!principal) throw unauthenticated(authorization ? "invalid_token" : "missing_token")
    return principal
  },
  localPrincipal: () => state.principal ?? localPrincipal("tester"),
  approval: { surfaces: { web: "client" } },
  audit: { sink: (event) => void state.events.push(event) },
})
