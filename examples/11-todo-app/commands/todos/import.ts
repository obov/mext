import { z } from "zod"
import { defineCommand } from "@obov/mext"
import { listOf } from "../../data.ts"

export default defineCommand({
  description: "Import todos from a text file (one per line). The host opens it with a file; the view reads the file and adds each line",
  // 파일 열기 메뉴의 이름 · 아이콘 (entrypoint 표시)
  title: "Import todos",
  icons: [
    { src: "./_icons/import.svg", sizes: ["any"], theme: "light" },
    { src: "./_icons/import-dark.svg", sizes: ["any"], theme: "dark" },
  ],
  // FileInput (specs/apps.md §5.1): 호스트가 파일을 열어 { file: { name, resourceUri } } 로 부른다
  input: z.object({ file: z.object({ name: z.string().min(1), resourceUri: z.string().min(1) }) }),
  readOnly: true,
  ui: "./_views/todos.html",
  // file entrypoint: 사용자가 .txt · .md 파일을 이 앱으로 연다 (ChatGPT Desktop). resourceUri (host-resource://) 읽기는 호스트가 처리한다 (서버 handler 없음)
  extensions: { "com.openai": { entrypoints: [{ type: "file", extensions: [".txt", ".md"] }] } },
  // 서버는 파일을 읽지 않는다. 화면이 결과의 import 를 보고 호스트에 resources/read 한 뒤 줄마다 todos.add
  execute: ({ file }, ctx) => ({ ...listOf(ctx.app.todos, ctx.principal.id), import: file }),
})
