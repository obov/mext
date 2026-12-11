// usage: node gen.mjs <module.mjs> <port> > config.capnp
const [file, port] = process.argv.slice(2)
process.stdout.write(`using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [ (name = "main", worker = .w) ],
  sockets = [ (name = "http", address = "127.0.0.1:${port}", http = (), service = "main") ],
);
const w :Workerd.Worker = (
  modules = [ (name = "worker.mjs", esModule = embed "${file}") ],
  compatibilityDate = "2026-12-01",
  compatibilityFlags = ["nodejs_compat"],
  bindings = [ (name = "MEXT_SECRET", text = "${"s".repeat(40)}") ],
);
`)
