import { readFileSync } from "node:fs"
import { closest } from "../suggest.ts"
import { table } from "./help.ts"
import { resolveIo, type CliIo } from "./io.ts"
import { EXIT } from "./output.ts"
import { runBuild } from "./build.ts"
import { runLogin } from "./login.ts"
import { devCommand } from "./dev.ts"
import { runLogout } from "./logout.ts"
import { mcpCommand } from "./mcp.ts"
import { runCommand } from "./run.ts"
import { serveCommand } from "./serve.ts"
import { startCommand } from "./start.ts"
import { typesCommand } from "./types.ts"
import { openApiCommand } from "./openapi.ts"

/** mext 의 하위 명령 (run · dev · mcp install · login · logout · build · start) */
export interface CliSubcommand {
  name: string
  /** mext help 한 줄 설명 */
  summary: string
  /** 하위 명령 이름 뒤의 argv. 반환 = exit code */
  run(argv: readonly string[], io: CliIo): Promise<number>
}

/**
 * 하위 명령 표. 이후 단계가 항목을 추가한다 (mcp · mcp --stdio · mcp install · login · build · run --url).
 * 순서 = help 표시 순서.
 */
export const SUBCOMMANDS: CliSubcommand[] = [
  { name: "run", summary: "Run a command locally, or remotely with --url (mext run help)", run: runCommand },
  { name: "dev", summary: "Development MCP server with file watching (mext dev, mext dev --stdio)", run: devCommand },
  { name: "serve", summary: "Production MCP server from source, no build, no file watching (mext serve --help)", run: serveCommand },
  { name: "mcp", summary: "Print MCP client registration commands (mext mcp install)", run: mcpCommand },
  { name: "login", summary: "Log in to a remote server (mext login --url <url>)", run: runLogin },
  { name: "logout", summary: "Revoke and remove stored credentials (mext logout --url <url>)", run: runLogout },
  { name: "build", summary: "Build .mext/ for production: bundle, manifest, server.js (mext build --help)", run: (argv, io) => runBuild(argv, io) },
  { name: "start", summary: "Production MCP server from .mext/ (mext start, mext start --stdio)", run: startCommand },
  { name: "types", summary: "Generate command types for the typed client (mext types --help)", run: typesCommand },
  { name: "openapi", summary: "Generate the OpenAPI documents of the HTTP API (mext openapi --help)", run: openApiCommand },
  {
    name: "api",
    summary: "Check API · MCP contracts against snapshots: diff, check, bump, snapshot (mext api --help)",
    run: async (argv, io) => (await import("./api.ts")).apiCommand(argv, io),
  },
  // inspect 는 실행할 때만 읽는다 (mext start · run 이 inspector 코드를 import 하지 않게)
  {
    name: "inspect",
    summary: "Inspect a server: commands, calls as caller profiles, scenarios (mext inspect --help)",
    run: async (argv, io) => (await import("./inspect.ts")).inspectCommand(argv, io),
  },
  {
    name: "test",
    summary: "Test a client plugin bundle against a server: artifacts, checks, mock host, codex · claude validate (mext test --target openai · claude · all)",
    run: async (argv, io) => (await import("./test.ts")).testCommand(argv, io),
  },
]

/**
 * mext CLI 진입점. argv = 실행 파일 뒤 인자 (process.argv.slice(2)). 반환 = exit code.
 * io 는 테스트용 주입 (stdin · stdout · stderr · isTTY · env · cwd · signal), 생략 = process.
 */
export async function runCli(argv: readonly string[], io: Partial<CliIo> = {}): Promise<number> {
  const resolved = resolveIo(io)
  const subcommands = SUBCOMMANDS
  const [first, ...rest] = argv
  if (first === undefined) {
    resolved.stderr.write(rootHelp(subcommands))
    return EXIT.usage
  }
  if (first === "help" || first === "--help" || first === "-h") {
    resolved.stdout.write(rootHelp(subcommands))
    return EXIT.ok
  }
  if (first === "--version" || first === "-v") {
    resolved.stdout.write(`${packageVersion()}\n`)
    return EXIT.ok
  }
  const sub = subcommands.find((s) => s.name === first)
  if (!sub) {
    const suggested = closest(first, subcommands.map((s): [string, string] => [s.name, s.name]))
    const hint = suggested.length > 0 ? ` Did you mean "mext ${suggested[0]}"?` : ""
    resolved.stderr.write(`error: unknown command "${first}".${hint}\nRun "mext help" for available commands.\n`)
    return EXIT.usage
  }
  return sub.run(rest, resolved)
}

function rootHelp(subcommands: readonly CliSubcommand[]): string {
  const lines = [
    "mext — file-based commands as a CLI and an MCP server",
    "",
    "Usage:",
    "  mext <command> [args]",
    "",
    "Commands:",
    ...table(subcommands.map((s) => [s.name, s.summary])).map((l) => `  ${l}`),
    "",
    "Flags:",
    ...table([
      ["-h, --help", "Show help"],
      ["-v, --version", "Print the version"],
    ]).map((l) => `  ${l}`),
  ]
  return `${lines.join("\n")}\n`
}

function packageVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: string }
  return pkg.version ?? "0.0.0"
}
