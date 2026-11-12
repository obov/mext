import { logout, SESSION_COOKIE, sessionOf } from "../app.ts"

// POST /logout → 세션 삭제 + 쿠키 만료
export const origin = true

export function POST(request: Request): Response {
  logout(sessionOf(request.headers.get("cookie"))?.sid)
  return new Response(null, { status: 204, headers: { "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` } })
}
