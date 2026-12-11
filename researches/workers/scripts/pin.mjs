import https from "node:https"
export default {
  async fetch() {
    let called = false
    const lookup = (host, opts, cb) => { called = true; opts.all ? cb(null, [{ address: "203.0.113.1", family: 4 }]) : cb(null, "203.0.113.1", 4) }
    const result = await new Promise((resolve) => {
      const req = https.request("https://example.com/", { method: "GET", lookup, servername: "example.com", timeout: 4000 }, (res) => { res.resume(); resolve(`status ${res.statusCode}`) })
      req.on("error", (e) => resolve("error " + e.message)); req.on("timeout", () => { req.destroy(); resolve("timeout") }); req.end()
    })
    return new Response(`lookupCalled=${called} ${result}`)
  },
}
