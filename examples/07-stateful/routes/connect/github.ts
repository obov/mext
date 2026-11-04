import type { RouteContext } from "@obov/mext"

// GET /connect/github?state=… : URL 모드 ask 가 안내하는 페이지 (MCP 엔드포인트 밖, mext 가 인증하지 않음).
// 실제 = GitHub OAuth 로 리다이렉트 → callback route 에서 토큰 저장. 데모는 바로 연결 완료.
// 사용자 일치 확인 (MCP 사양 MUST) = 도입 프로젝트 몫. 여기서는 그 사용자에게 발급한 1회용 state
export function GET(request: Request, ctx: RouteContext): Response {
  const state = new URL(request.url).searchParams.get("state") ?? ""
  const user = ctx.app.github.complete(state)
  if (user === undefined) return new Response("Unknown or used link.\n", { status: 400 })
  return new Response(`GitHub connected for ${user}. Return to your client.\n`, { headers: { "Content-Type": "text/plain" } })
}
