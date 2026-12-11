import { spawn } from "node:child_process"
const t0 = performance.now()
const child = spawn("./node_modules/.bin/workerd", ["serve", "config.capnp", "--experimental", "--socket-addr", "http=127.0.0.1:0", "--control-fd", "3"], { stdio: ["ignore", "inherit", "pipe", "pipe"] })
const port = await new Promise((resolve, reject) => {
  let buf = ""
  child.stdio[3].on("data", (d) => { buf += d; for (const line of buf.split("\n")) { try { const m = JSON.parse(line); if (m.event === "listen") resolve(m.port) } catch {} } })
  child.once("exit", (c) => reject(new Error("exit " + c)))
})
const t1 = performance.now()
const r = await fetch(`http://127.0.0.1:${port}/a`)
console.log("port", port, r.status, (await r.json()).host, `listen ${(t1 - t0).toFixed(0)}ms`)
child.kill(); 
