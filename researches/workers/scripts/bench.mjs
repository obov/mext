import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
const [file, port] = process.argv.slice(2)
const { execFileSync } = await import("node:child_process")
writeFileSync("config.capnp", execFileSync("node", ["gen.mjs", file, port]))
const t0 = performance.now()
const child = spawn("./node_modules/.bin/workerd", ["serve", "config.capnp", "--experimental"], { stdio: ["ignore", "pipe", "pipe"] })
let err = ""; child.stderr.on("data", (d) => (err += d)); child.stdout.on("data", (d) => (err += d))
let res
for (;;) {
  try { res = await fetch(`http://127.0.0.1:${port}/hello`, { headers: { "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "https" } }); break }
  catch { if (child.exitCode !== null) { console.log("EXIT", child.exitCode, err.slice(0, 600)); process.exit(1) } await new Promise((r) => setTimeout(r, 25)) }
}
const t1 = performance.now()
console.log(res.status, await res.text())
const t2 = performance.now()
for (let i = 0; i < 20; i++) await (await fetch(`http://127.0.0.1:${port}/x`)).text()
const t3 = performance.now()
child.kill("SIGTERM")
await new Promise((r) => child.once("exit", r))
console.log(`ready+first ${(t1 - t0).toFixed(0)}ms, 20 req ${(t3 - t2).toFixed(0)}ms, stop ${(performance.now() - t3).toFixed(0)}ms`)
if (err) console.log("stderr:", err.slice(0, 800))
