import type { RouteContext } from "@obov/mext"

// URL 승인 페이지 (approval.surfaces mcp = "url", 실험적). 승인 요청을 보여주고 로그인한 사용자로 승인 · 거절한다.
// GET  /approve/<id>                          → 승인 요청 (명령어 · 입력 · 주체 · 만료). 없거나 만료 = 404
// POST /approve/<id>  { "decision": "approve" | "deny" }
//
// 실제 페이지:
//   - 세션 쿠키 로그인 + CSRF 방어 (이 데모 = Bearer demo-<name>, origin = /mcp 와 같은 Origin 규칙)
//   - 승인 직전 passkey 재확인 (WebAuthn, userVerification: "required"). 특히 approval.url.allowAgent: true 일 때 필수:
//     브라우저를 조작하는 에이전트가 사용자 세션으로 승인 버튼을 누를 수 있다. 사용자 확인 (지문 · PIN) 은 에이전트가 대신할 수 없다
//   - approvals.grant 는 요청 주체와 승인자가 다르면 거부한다 (principal_mismatch). 승인자 = 페이지가 확인한 로그인 사용자
export const auth = true
export const origin = true

export async function GET(_request: Request, ctx: RouteContext): Promise<Response> {
  const request = await ctx.approvals!.read(ctx.params.id!)
  if (request === undefined || request.principal.id !== ctx.principal!.id) return Response.json({ error: "not_found" }, { status: 404 })
  return Response.json(request)
}

export async function POST(request: Request, ctx: RouteContext): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { decision?: unknown }
  const id = ctx.params.id!
  if (body.decision === "deny") {
    const pending = await ctx.approvals!.read(id)
    if (pending === undefined || pending.principal.id !== ctx.principal!.id) return Response.json({ error: "not_found" }, { status: 404 })
    await ctx.approvals!.deny(id)
    return Response.json({ ok: true, decision: "deny" })
  }
  if (body.decision !== "approve") return Response.json({ error: 'decision must be "approve" or "deny"' }, { status: 400 })
  // 실제 = 여기서 passkey (userVerification: "required") 검증을 통과해야 grant
  const result = await ctx.approvals!.grant(id, { principalId: ctx.principal!.id })
  return Response.json(result, { status: result.ok ? 200 : result.reason === "not_found" ? 404 : 403 })
}
