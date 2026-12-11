import { randomUUID } from "node:crypto"
export default {
  async fetch(request, env, ctx) {
    const u = new URL(request.url)
    let bg = "none"
    ctx.waitUntil(new Promise((r) => setTimeout(() => { bg = "done"; r() }, 10)))
    return Response.json({ path: u.pathname, host: request.headers.get("host"), xf: request.headers.get("x-forwarded-host"), uuid: randomUUID(), envSecret: typeof process !== "undefined" ? process.env.MEXT_SECRET ?? null : "noprocess" })
  },
}
