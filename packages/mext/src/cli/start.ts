import { join } from "node:path"
import { BUILD_DIR } from "../build.ts"
import { startFromBuild } from "../start.ts"
import { table } from "./help.ts"
import type { CliIo } from "./io.ts"
import { EXIT } from "./output.ts"

export const START_PROG = "mext start"

/**
 * mext start [--stdio] [--port <n>] [--host <h>] = startFromBuild(<cwd>/.mext) (node .mext/server.js 와 같음).
 * .mext/ 만 읽는다 (소스 스캔 · 감시 · TypeScript 없음). 종료 = SIGINT · SIGTERM
 */
export async function startCommand(argv: readonly string[], io: CliIo): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.stdout.write(startHelp())
    return EXIT.ok
  }
  return startFromBuild(join(io.cwd, BUILD_DIR), { argv, env: io.env, stderr: io.stderr })
}

export function startHelp(): string {
  const lines = [
    "Production MCP server from .mext/ (run mext build first). No source scan, no file watching.",
    "",
    "Usage:",
    `  ${START_PROG} [--port <n>] [--host <h>]   Streamable HTTP (POST /mcp)`,
    `  ${START_PROG} --stdio                     stdio`,
    "",
    "Flags:",
    ...table([
      ["--stdio", "Serve MCP over stdin/stdout"],
      ["--port <n>", "HTTP port (default: PORT, then mext.config.ts server.port, then 3100)"],
      ["--host <h>", "HTTP host (default: HOST, then mext.config.ts server.host, then 127.0.0.1)"],
    ]).map((l) => `  ${l}`),
    "",
    "Same as: node .mext/server.js [--stdio]",
  ]
  return `${lines.join("\n")}\n`
}
