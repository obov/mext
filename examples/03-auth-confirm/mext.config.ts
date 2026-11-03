import { ANONYMOUS, defineConfig, unauthenticated } from "@obov/mext"
import { createNotesStore } from "./app.ts"
import { authIssuer, verifyToken } from "./auth/token.ts"

export default defineConfig({
  app: () => ({ notes: createNotesStore() }),

  // HTTP (mext dev) 요청마다 실행. 원격 CLI (mext run --url) 와 MCP 클라이언트가 같은 함수를 거친다
  auth({ authorization }) {
    // 토큰 없음 = anonymous (readOnly · scopes 없는 명령어만). 로그인을 강제하려면 unauthenticated("missing_token")
    if (authorization === undefined) return ANONYMOUS
    const token = /^Bearer\s+(\S+)$/i.exec(authorization)?.[1]
    const claims = token === undefined ? undefined : verifyToken(token)
    // 잘못된 토큰 = 401. anonymous 로 낮추지 않는다
    if (claims === undefined) throw unauthenticated("invalid_token")
    return { id: claims.sub, kind: "token", scopes: claims.scope.split(" ").filter(Boolean), claims: { ...claims } }
  },

  // 보호 자원 메타데이터 (RFC 9728): mext login · MCP 클라이언트가 여기서 인가 서버를 찾는다
  oauth: {
    authorizationServers: [authIssuer()],
    scopesSupported: ["notes:read", "notes:write"],
  },

  // 고객 CLI (mext build → .mext/cli/, npm publish .mext/cli). url = 배포 서버. 실행 시 MYAPP_URL 환경변수가 우선
  cli: {
    bin: "myapp",
    url: "http://127.0.0.1:3100/mcp",
  },
})
