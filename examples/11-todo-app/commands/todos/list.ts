import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { listFor } from "../../data.ts"

export default defineCommand({
  description: "Show my todo list. Hosts with MCP Apps show it as an interactive view (check, remove, add)",
  // entrypoint 표시 (specs/extensions.md §3.3): ChatGPT 사이드바 · 대화 탭의 이름 · 아이콘. entrypoints 가 있으면 필수
  title: "Todos",
  // theme 없는 타일형 하나: 호스트가 theme 을 보지 않아도 밝은 · 어두운 배경 모두에서 보인다 (2026-12-01 다크 모드 사이드바 실측)
  icons: [{ src: "./_icons/list.svg", sizes: ["any"] }],
  input: z.object({}),
  readOnly: true,
  // 화면 진입 도구: _meta.ui.resourceUri = ui://todo/todos.list. 모델 · 화면 모두 부른다 (visibility 기본)
  ui: "./_views/todos.html",
  // entrypoints (specs/apps.md §5.1): 사용자가 사이드바 (global) · 대화 탭 (thread) 에서 직접 연다. 호스트는 입력 {} 로 부른다
  // displayModes = UI 자원 (ui://todo/todos.list) content item _meta["openai/ui"]: 전체 화면 허용 · 처음은 inline
  extensions: {
    "com.openai": {
      entrypoints: ["global", "thread"],
      displayModes: { availableDisplayModes: ["inline", "fullscreen"], preferredDisplayMode: "inline" },
    },
  },
  // hideCompleted · order = ChatGPT plugin 설정 (mext.config.ts settings)
  execute: (_input, ctx) => listFor(ctx),
})
