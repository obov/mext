import { lookup } from "node:dns/promises"
import * as http from "node:http"
import * as https from "node:https"
import * as net from "node:net"
let controller
let pending
let ticks = 0
const enc = new TextEncoder()
export default {
  async fetch(request, env, ctx) {
    const p = new URL(request.url).pathname
    if (p === "/listen") {
      const ts = new TransformStream()
      controller = ts.writable.getWriter()
      controller.write(enc.encode(": open\n\n"))
      return new Response(ts.readable, { headers: { "content-type": "text/event-stream" } })
    }
    if (p === "/listen2") {
      const rs = new ReadableStream({ start(c) { controller = { write: (b) => c.enqueue(b) }; c.enqueue(enc.encode(": open\n\n")) } })
      return new Response(rs, { headers: { "content-type": "text/event-stream" } })
    }
    if (p === "/push") {
      try { await controller.write(enc.encode("data: pushed\n\n")); return new Response("push ok") } catch (e) { return new Response("push error: " + e.message, { status: 500 }) }
    }
    if (p === "/wait") {
      let resolve
      pending = new Promise((r) => (resolve = r)); pending.resolve = resolve
      const t = new Promise((r) => setTimeout(() => r("timeout"), 2000))
      return new Response("wait: " + (await Promise.race([pending, t])))
    }
    if (p === "/resolve") { pending.resolve("resolved"); return new Response("resolved sent") }
    if (p === "/bg") {
      const iv = setInterval(() => ticks++, 100)
      ctx.waitUntil(new Promise((r) => setTimeout(() => { clearInterval(iv); r() }, 1500)))
      return new Response("bg started")
    }
    if (p === "/ticks") return new Response("ticks " + ticks)
    if (p === "/env") return Response.json({ http: typeof http.request, https: typeof https.request, net: typeof net.isIP, ip: net.isIP("1.2.3.4") })
    if (p === "/dns") { try { return Response.json(await lookup("example.com", { all: true, verbatim: true })) } catch (e) { return new Response("dns error: " + e.message, { status: 500 }) } }
    return new Response("?")
  },
}
