import { readFile } from "node:fs/promises"
import { join } from "node:path"

// GET / = 웹 앱 한 장 (web/index.html). 사용자 route "/" 가 있으면 루트 메타는 /.well-known/mext 에만 있다
export async function GET(): Promise<Response> {
  const html = await readFile(join(process.cwd(), "web/index.html"), "utf8")
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } })
}
