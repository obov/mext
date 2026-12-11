using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [ (name = "main", worker = .w) ],
  sockets = [ (name = "http", address = "127.0.0.1:8818", http = (), service = "main") ],
);
const w :Workerd.Worker = (
  modules = [ (name = "worker.mjs", esModule = embed "ok.mjs") ],
  compatibilityDate = "2026-12-01",
  compatibilityFlags = ["nodejs_compat"],
  bindings = [ (name = "MEXT_SECRET", text = "ssssssssssssssssssssssssssssssssssssssss") ],
);
