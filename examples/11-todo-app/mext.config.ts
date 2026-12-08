import { z } from "zod"
import { ANONYMOUS, defineConfig, localPrincipal, memoryState, unauthenticated, type Principal } from "@obov/mext"
import { createStore } from "./data.ts"
import { DEMO_TOKENS } from "./demo-tokens.ts"
import { logFile, ndjson } from "./log.ts"

const todos = createStore()

const PRINCIPALS: Record<string, Principal> = {
  // 호스트. 모델의 호출 · 화면의 호출 · 사람의 승인 응답이 한 토큰으로 온다 (specs/apps.md §6). 행위자를 정하지 않는다:
  // needsApproval = ask (MRTR 확인 요청). 호스트가 사람에게 묻는지가 실측 항목 (§8). agent 로 두면 늘 human_required
  [DEMO_TOKENS.host]: { id: "demo-host", kind: "token", scopes: ["todos:write"] },
  // 읽기 전용 (scopes 없음): 목록만. 추가 · 체크 · 삭제 = PERMISSION_DENIED (프로필 비교용)
  [DEMO_TOKENS.viewer]: { id: "demo-viewer", kind: "token", scopes: [] },
  // 다른 사람 (web 표면, 사람). 자기 목록만 바꾼다 (authorize). 승인 = 클라이언트 확인 표시 (원격 CLI --yes)
  [DEMO_TOKENS.other]: { id: "ada", kind: "token", scopes: ["todos:write"], surface: "web", actor: { kind: "human", id: "ada" } },
}

/** 쉼표 목록 환경변수 (L4 터널 주소). 없음 = [] */
const list = (name: string): string[] => (process.env[name] ?? "").split(",").map((s) => s.trim()).filter(Boolean)

/** ChatGPT 에 등록한 MCP 연결 (Plugins > Add custom MCP server > Create as a plugin) 의 ID (브라우저 URL 의 plugin_asdk_app… 그대로, mext 가 접두를 뗀다) → .app.json */
const appId = process.env.TODO_APP_ID

/**
 * MCP Events 실험 (specs/mext.md §11.2, README L6). TODO_EVENTS=1 일 때만 events/* 를 연다.
 * callback 호스트 = TODO_EVENT_CALLBACK_HOSTS (쉼표 목록, 필수). 사람이 확인한 호스트만 넣는다 (첫 구독 도메인을 믿지 않는다)
 */
const mcpEvents =
  process.env.TODO_EVENTS === "1"
    ? {
        events: {
          "todo.created": {
            title: "Todo created",
            description: "Fires when a todo is added to your list. keyword = only todos whose text contains it",
            arguments: z.object({ keyword: z.string().min(1).max(100).optional().describe("Only todos whose text contains this") }),
            match: (args: Record<string, unknown>, event: { payload: unknown }) =>
              typeof args.keyword !== "string" || (event.payload as { text: string }).text.toLowerCase().includes(args.keyword.toLowerCase()),
            // 수신 권한 = 구독자가 이 할 일을 볼 수 있는가. 할 일은 추가한 주체의 목록에만 있다 (data.ts owner = principal.id)
            canReceive: (event: { principal: { id: string } }, subscriber: Principal) => event.principal.id === subscriber.id,
          },
        },
        callbackHosts: list("TODO_EVENT_CALLBACK_HOSTS"),
      }
    : undefined

export default defineConfig({
  app: () => ({ todos }),

  // settings 저장 (주체별, 프로세스 메모리 = 재시작에 사라진다). 여러 인스턴스 = 공유 store (Redis 등)
  state: memoryState(),

  // UI 자원 URI = ui://todo/<명령어 ID>. icons = serverInfo.icons (앱 아이콘. entrypoint 는 도구 icons 가 우선)
  mcp: {
    name: "todo",
    icons: [{ src: "./assets/todo.svg", sizes: ["any"] }],
    // ChatGPT plugin 상세 화면의 설정 (specs/extensions.md §3.3 com.openai/settings). mext 가 settings.read · settings.update 도구와
    // capability 를 만든다. 명령어는 ctx.settings() 로 읽는다 (data.ts arrange). tool 항목 = 버튼 (MCP App 도구 = 화면을 modal 로)
    extensions: {
      "com.openai": {
        settings: {
          schema: {
            properties: {
              hideCompleted: { type: "boolean", title: "Hide completed todos" },
              order: { type: "string", title: "Order", description: "open-first = unchecked items on top", enum: ["added", "open-first"] },
            },
          },
          values: { hideCompleted: false, order: "added" },
          layout: [
            {
              kind: "group",
              title: "List",
              items: [
                { kind: "property", property: "hideCompleted" },
                { kind: "property", property: "order" },
                { kind: "tool", tool: "todos.list" },
              ],
            },
          ],
        },
      },
    },
  },

  // ChatGPT · Codex plugin 묶음 (mext build --target openai → .mext/targets/openai/, README L5). skills/ 는 그대로 복사
  // mcp.url = 공개 주소 (L4 터널 · 배포 주소). 여기서는 mext dev 주소. 묶음 종류가 하나만 고른다:
  // --bundle upload = apps (.app.json) 만, --bundle local = mcp (mcp.json) 만
  plugin: {
    name: "todo",
    version: "0.1.0",
    description: "Todo list with a view",
    author: { name: "mext examples" },
    license: "MIT",
    mcp: { url: process.env.TODO_MCP_URL ?? "http://127.0.0.1:3310/mcp" },
    extensions: {
      "com.openai": {
        // logo · composerIcon = 플러그인 목록 · 입력창 아이콘 (없으면 기본 아이콘). svg = 정사각형 · 48 이상 (specs/extensions.md §3.3 로고 파일)
        interface: {
          displayName: "Todo",
          shortDescription: "My todos with a view",
          category: "Productivity",
          defaultPrompt: "Show my todos",
          logo: "./assets/todo.svg",
          composerIcon: "./assets/todo.svg",
        },
        // 설치 뒤 Setup = skills/todo-setup/SKILL.md (plugin.json 에는 ./skills/todo-setup/SKILL.md)
        onboardingSkill: "todo-setup",
        ...(appId !== undefined ? { apps: { todo: { id: appId } } } : {}),
      },
      // Claude plugin (mext build --target claude → .mext/targets/claude/, README L5). 공통 필드 (name · version · mcp) 는 위와 같다
      // marketplace = 묶음 폴더가 곧 marketplace (claude plugin marketplace add ./.mext/targets/claude). owner = author
      "com.anthropic": {
        displayName: "Todo",
        marketplace: { name: "mext-todo" },
      },
    },
  },

  // 기본 = 이 PC 만 (loopback). 공개 터널 = TODO_ALLOWED_HOSTS (터널 호스트 이름) · TODO_ALLOWED_ORIGINS (README L4)
  server: {
    allowedHosts: ["loopback", ...list("TODO_ALLOWED_HOSTS")],
    allowedOrigins: ["loopback", ...list("TODO_ALLOWED_ORIGINS")],
  },

  auth({ authorization }) {
    // 시험 전용 (README L4): TODO_DEMO_ANON=1 = 토큰 없는 요청도 host 주체 (쓰기 가능). 공개 주소에 켜면 누구나 목록을 바꾼다
    if (authorization === undefined) return process.env.TODO_DEMO_ANON === "1" ? PRINCIPALS[DEMO_TOKENS.host]! : ANONYMOUS
    const principal = PRINCIPALS[authorization.replace(/^Bearer\s+/i, "")]
    if (principal === undefined) throw unauthenticated("invalid_token")
    return principal
  },

  // mext run (cli) = 이 PC 의 사람. stdio (화면을 띄우는 MCP 호스트) = host 토큰과 같은 권한 · 행위자 미지정
  localPrincipal: ({ surface }) => {
    const local = localPrincipal()
    return surface === "cli" ? { ...local, actor: { kind: "human", id: local.id } } : { ...local, scopes: ["todos:write"] }
  },

  // web (other) = 클라이언트 확인 표시. 그 외 (mcp · stdio · cli) = mext 가 묻는다 (MRTR · 프롬프트)
  approval: { surfaces: { web: "client" } },

  ...(mcpEvents !== undefined ? { experimental: { mcpEvents } } : {}),

  // 실측 기록: 모든 호출 (readOnly · 숨긴 명령어 포함). client = 호스트의 clientInfo (자가 신고), approval = 승인 판정
  // capabilities · 요청 _meta 는 감사 이벤트에 없다 → request-log.ts (요청 기록 프록시)
  audit: {
    sink: ndjson(logFile("audit.ndjson")),
    includeReadOnly: true,
    includeHidden: true,
  },
})
