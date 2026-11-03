import { loadConfig, type MextConfig } from "../config.ts"
import { DEFAULT_HOST, DEFAULT_PORT, MCP_PATH } from "../mcp/constants.ts"
import { mcpInstallText } from "../mcp/install.ts"
import { table } from "./help.ts"
import type { CliIo } from "./io.ts"
import { EXIT, exitCodeOf, formatError } from "./output.ts"

export const MCP_PROG = "mext mcp"

/**
 * mext mcp install [--name] [--url]  MCP 클라이언트 등록 안내 출력 (설정 파일은 쓰지 않음)
 * 서버 형태 (mext mcp · mext mcp --stdio) 는 제거: mext dev · mext dev --stdio (운영 = mext start)
 */
export async function mcpCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseMcpArgs(argv)
  if (typeof parsed === "string") {
    io.stderr.write(`error: ${parsed}\nRun "${MCP_PROG} --help" for usage.\n`)
    return EXIT.usage
  }
  if (parsed.help) {
    io.stdout.write(mcpHelp())
    return EXIT.ok
  }
  return install(parsed, io)
}

interface McpArgs {
  help: boolean
  name?: string
  url?: string
}

/** 반환 문자열 = 사용법 오류 메시지 */
export function parseMcpArgs(argv: readonly string[]): McpArgs | string {
  const [first, ...rest] = argv
  if (first === "--help" || first === "-h") return { help: true }
  if (first !== "install") {
    if (argv.includes("--stdio")) return `"${MCP_PROG} --stdio" was removed. Use "mext dev --stdio"`
    if (first === undefined || first.startsWith("--")) {
      return `the "${MCP_PROG}" server was removed. Use "mext dev" (development) or "mext start" (production)`
    }
    return `unknown subcommand "${first}"`
  }
  const args: McpArgs = { help: false }
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!
    if (tok === "--help" || tok === "-h") {
      args.help = true
      continue
    }
    if (!tok.startsWith("--")) return `unexpected argument "${tok}"`
    const eq = tok.indexOf("=")
    const name = eq < 0 ? tok.slice(2) : tok.slice(2, eq)
    if (name !== "name" && name !== "url") return `unknown flag --${name} for ${MCP_PROG} install`
    const value = eq < 0 ? rest[++i] : tok.slice(eq + 1)
    if (value === undefined || value === "") return `--${name} requires a value`
    if (name === "name") args.name = value
    else args.url = value
  }
  return args
}

async function install(args: McpArgs, io: CliIo): Promise<number> {
  let config: MextConfig
  try {
    config = await loadConfig(io.cwd)
  } catch (error) {
    io.stderr.write(formatError(error, MCP_PROG))
    return exitCodeOf(error)
  }
  const host = config.server?.host ?? DEFAULT_HOST
  const port = config.server?.port ?? DEFAULT_PORT
  const url = args.url ?? `http://${host.includes(":") ? `[${host}]` : host}:${port}${MCP_PATH}`
  io.stdout.write(`${mcpInstallText({ name: args.name ?? "mext", url, auth: config.auth !== undefined })}\n`)
  return EXIT.ok
}

export function mcpHelp(): string {
  const lines = [
    "Print MCP client registration commands (does not modify client config files).",
    "",
    "Usage:",
    `  ${MCP_PROG} install [--name <name>] [--url <url>]`,
    "",
    "Flags:",
    ...table([
      ["--name <name>", 'Server name to register (default "mext")'],
      ["--url <url>", "Streamable HTTP endpoint (default from mext.config.ts server)"],
      ["-h, --help", "Show help"],
    ]).map((l) => `  ${l}`),
    "",
    'The MCP server itself runs with "mext dev" (development; --stdio for stdio) or "mext start" (production).',
  ]
  return `${lines.join("\n")}\n`
}
