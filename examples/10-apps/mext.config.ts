import { ANONYMOUS, defineConfig, localPrincipal, unauthenticated, type Principal } from "@obov/mext"
import { createShop } from "./data.ts"
import { DEMO_TOKENS } from "./demo-tokens.ts"

const shop = createShop()

const PRINCIPALS: Record<string, Principal> = {
  // 호스트 (에이전트 + 화면). 표면 = 어댑터 기본 mcp. 화면의 호출과 모델의 호출은 서버에서 구분되지 않는다 (specs/apps.md §6)
  [DEMO_TOKENS.host]: { id: "demo-host", kind: "token", scopes: ["refunds:request"], actor: { kind: "agent", id: "demo-host" } },
  // 승인자. 표면 web = refunds.approve 가 보이는 표면 (expose)
  [DEMO_TOKENS.admin]: { id: "ada", kind: "token", scopes: [], surface: "web", actor: { kind: "human", id: "ada" } },
}

export default defineConfig({
  app: () => ({ shop }),

  // UI 자원 URI = ui://shop/<명령어 ID>
  mcp: { name: "shop" },

  auth({ authorization }) {
    if (authorization === undefined) return ANONYMOUS
    const principal = PRINCIPALS[authorization.replace(/^Bearer\s+/i, "")]
    if (principal === undefined) throw unauthenticated("invalid_token")
    return principal
  },

  // mext run (cli 표면) = 이 PC 의 사람. stdio (화면을 띄우는 MCP 호스트) = 환불 요청까지
  localPrincipal: ({ surface }) => {
    const local = localPrincipal()
    return surface === "cli"
      ? { ...local, actor: { kind: "human", id: local.id } }
      : { ...local, scopes: ["refunds:request"], actor: { kind: "agent", id: "stdio-host" } }
  },

  // 확인 (refunds.approve requiresConfirmation): web = 클라이언트가 확인 표시를 싣는다 (원격 CLI --yes). 그 외 = mext 가 묻는다
  approval: { surfaces: { web: "client" } },
})
