import { login, SESSION_COOKIE } from "../app.ts"

// POST /login { "user": "ada" } → Set-Cookie: sid=… (데모 로그인. 비밀번호 없음)
// 실제 서비스 = Better Auth 등이 세션을 발급한다. mext 는 api.auth (mext.config.ts) 로 세션을 읽기만 한다
export const origin = true
export const maxBodyBytes = 1024

export async function POST(request: Request): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { user?: unknown }
  const sid = typeof body.user === "string" ? login(body.user) : undefined
  if (sid === undefined) return Response.json({ error: { code: "UNKNOWN_USER", message: "Use ada (editor) or rin (reader)." } }, { status: 401 })
  return Response.json(
    { user: body.user },
    { headers: { "Set-Cookie": `${SESSION_COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Lax` } },
  )
}
