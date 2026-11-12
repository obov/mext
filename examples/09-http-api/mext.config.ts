import { ANONYMOUS, defineConfig, unauthenticated } from "@obov/mext"
import { createNotes, sessionOf } from "./app.ts"

/** /mcp 용 Bearer 토큰 (에이전트). 데모 값 = 공개 */
export const AGENT_TOKEN = "demo-agent-token"

const WRITE = ["notes:write"]

export default defineConfig({
  app: () => ({ notes: createNotes() }),

  // /mcp: Bearer 만 읽는다 (에이전트). 쿠키를 읽는 auth 를 /mcp 에 두지 않는다 (CSRF 검사는 HTTP API 에만 있다)
  auth({ authorization }) {
    if (authorization === undefined) return ANONYMOUS
    if (authorization !== `Bearer ${AGENT_TOKEN}`) throw unauthenticated("invalid_token")
    return { id: "notes-bot", kind: "token", scopes: WRITE, actor: { kind: "agent", id: "notes-bot" } }
  },

  api: {
    // v2 = 지금 commands/ 가 구현하는 계약. v1 = versions/v1/ 변환 파일로 v2 를 거쳐 실행
    versions: {
      v1: { status: "deprecated", deprecatedAt: "2026-11-01", sunset: "2027-06-30" },
      v2: { status: "current" },
    },
    basePath: "/api",
    // HTTP API: 쿠키 세션 (routes/login.ts 가 발급). 표면 web = 확인 창을 웹 앱이 띄운다 (approval)
    auth({ headers }) {
      const found = sessionOf(headers.get("cookie"))
      if (found === undefined) return ANONYMOUS
      const { user, role } = found.session
      return { id: user, kind: "token", scopes: role === "editor" ? WRITE : [], surface: "web", actor: { kind: "human", id: user }, claims: { role } }
    },
    openapi: { title: "Notes API", cookie: "sid" },
    docs: "/docs",
  },

  // 승인이 필요한 호출: 웹 = 클라이언트가 확인 (확인 창 + Mext-Approval: confirmed). 그 외 = mext 가 묻는다
  approval: { surfaces: { web: "client" } },

  // GET /.well-known/mext · /health
  meta: "public",

  // 타입 (Commands<"v1"> · Commands<"v2">) + 클라이언트 검사용 JSON Schema. mext dev · mext build · mext types 가 만든다
  types: { file: "./mext.gen.ts", schemas: "./mext.schemas.gen.ts" },
})
