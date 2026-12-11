import { z } from "zod"
import { defineCommand } from "@obov/mext"

// 화면 (MCP Apps UI 자원) 이 있는 명령어. feedback.view 소스맵 해석 = _views/explode.ts 의 원본 위치
export default defineCommand({
  description: "Show the board",
  input: z.object({}),
  readOnly: true,
  ui: "./_views/board.html",
  execute: () => ({ ok: true }),
})
