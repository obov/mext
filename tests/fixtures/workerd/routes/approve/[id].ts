import type { RouteContext } from "@obov/mext"

// URL 승인 페이지 (approval.url.page). GET = 대기 요청, POST = 로그인한 주체로 grant. ctx.approvals = approval.url + state 가 있을 때만
export const auth = true

export async function GET(_request: Request, ctx: RouteContext): Promise<Response> {
  const pending = await ctx.approvals?.read(ctx.params.id!)
  if (pending === undefined || pending.principal.id !== ctx.principal!.id) return Response.json({ error: "not_found" }, { status: 404 })
  return Response.json(pending)
}

export async function POST(_request: Request, ctx: RouteContext): Promise<Response> {
  if (ctx.approvals === undefined) return Response.json({ error: "not_found" }, { status: 404 })
  const result = await ctx.approvals.grant(ctx.params.id!, { principalId: ctx.principal!.id })
  return Response.json(result, { status: result.ok ? 200 : 403 })
}
