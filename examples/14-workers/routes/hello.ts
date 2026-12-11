import type { RouteContext } from "@obov/mext"

// GET /hello = 이 서버의 공개 URL (server.publicUrl > 요청 URL origin). MCP 클라이언트 등록 주소 확인용
export function GET(_request: Request, ctx: RouteContext): Response {
  return Response.json({ hello: "mext on Workers", publicUrl: ctx.publicUrl.href, mcp: new URL("mcp", ctx.publicUrl).href })
}
