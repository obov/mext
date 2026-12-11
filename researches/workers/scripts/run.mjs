import { Miniflare } from "miniflare"
const file = process.argv[2]
const t0 = performance.now()
const mf = new Miniflare({
  workers: [{ name: "w", modules: true, scriptPath: file, compatibilityDate: "2026-12-01", compatibilityFlags: ["nodejs_compat"], bindings: { MEXT_SECRET: "s".repeat(40) } }],
  port: 8811, host: "127.0.0.1",
})
let url
try { url = await mf.ready } catch (e) { console.log("READY FAIL", e.message.slice(0, 400)); await mf.dispose(); process.exit(1) }
const t1 = performance.now()
const res = await fetch(new URL("/hello", url), { headers: { "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "https" } })
console.log(url.href, res.status, await res.text())
const res2 = await mf.dispatchFetch("https://public.example.com/x")
console.log("dispatchFetch", res2.status, await res2.text())
const t2 = performance.now()
await mf.dispose()
console.log(`ready ${(t1 - t0).toFixed(0)}ms first-req ${(t2 - t1).toFixed(0)}ms dispose ${(performance.now() - t2).toFixed(0)}ms`)
