import { ANONYMOUS, defineConfig, localPrincipal, memoryState, unauthenticated, type Principal } from "@obov/mext"
import { createStudio } from "./app.ts"
import { DEMO_TOKENS } from "./demo-tokens.ts"

const studio = createStudio()
const WRITE = ["posts:write"]

/**
 * 호출자 = 서버가 정한다. 같은 POST /mcp 요청도 토큰에 따라 표면 (surface) · 행위자 (actor) 가 다르다.
 * 클라이언트가 보낸 값 (clientInfo · 헤더) 으로는 정하지 않는다
 */
const PRINCIPALS: Record<string, Principal> = {
  // 웹 앱에 로그인한 사람. 표면 "web" = 확인 창을 웹 앱이 띄운다 (approval.surfaces)
  [DEMO_TOKENS.editor]: { id: "ada", kind: "token", scopes: WRITE, surface: "web", actor: { kind: "human", id: "ada" }, claims: { role: "editor" } },
  [DEMO_TOKENS.intern]: { id: "ivy", kind: "token", scopes: WRITE, surface: "web", actor: { kind: "human", id: "ivy" }, claims: { role: "intern" } },
  [DEMO_TOKENS.reader]: { id: "rin", kind: "token", scopes: [], surface: "web", actor: { kind: "human", id: "rin" }, claims: { role: "reader" } },
  // 에이전트 (MCP 클라이언트). 표면 = 어댑터 기본 "mcp"
  [DEMO_TOKENS.agent]: { id: "happy-bot", kind: "token", scopes: WRITE, actor: { kind: "agent", id: "happy-bot" } },
  // 행위자를 정하지 않은 호출자 (원격 CLI · 스크립트). 승인 = mext 가 묻는다 (ask)
  [DEMO_TOKENS.script]: { id: "nightly-script", kind: "token", scopes: WRITE },
}

export default defineConfig({
  app: () => ({ studio }),

  auth({ authorization }) {
    // 토큰 없음 = anonymous (readOnly 명령어만)
    if (authorization === undefined) return ANONYMOUS
    const principal = PRINCIPALS[authorization.replace(/^Bearer\s+/i, "")]
    // 모르는 토큰 = 401. anonymous 로 낮추지 않는다
    if (principal === undefined) throw unauthenticated("invalid_token")
    return principal
  },

  // mext run (cli 표면) = 이 PC 의 사람 편집자. stdio (MCP 클라이언트) = 기본 로컬 주체 (행위자 미지정)
  localPrincipal: ({ surface }) => {
    const local = localPrincipal()
    return surface === "cli" ? { ...local, actor: { kind: "human", id: local.id }, claims: { role: "editor" } } : local
  },

  // 승인이 필요한 호출을 누가 사람에게 확인받는가. web = 클라이언트 (확인 창 + 확인 표시). 그 외 = mext 가 묻는다 (ask)
  approval: { surfaces: { web: "client" } },

  // 변경 명령어 1건마다 이벤트 1건. 여기서는 메모리에 (audit.recent 명령어가 읽는다)
  audit: { sink: (event) => studio.audit.record(event) },

  // task (reports.build) 에 필요한 저장소. 단일 프로세스용
  state: memoryState(),

  // 타입 client 용 ./mext.gen.ts (mext dev · mext build 가 만든다)
  types: true,
})
