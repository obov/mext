// GET /hello = route ctx.publicUrl · request.url (위조 X-Forwarded-* 무시 확인)
export function GET(request: Request, ctx: { publicUrl: URL }): Response {
  return Response.json({ hello: "workerd", publicUrl: ctx.publicUrl.href, requestUrl: request.url })
}
