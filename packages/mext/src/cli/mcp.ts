import { Writable } from "node:stream"
import { loadConfig, resolveCommandsDir, resolveLocalPrincipal, type MextConfig } from "../config.ts"
import { loadProjectInstrumentation } from "../instrumentation.ts"
import { DEFAULT_HOST, DEFAULT_PORT, MCP_PATH } from "../mcp/constants.ts"
import { startMcpHttpServer } from "../mcp/http.ts"
import { mcpInstallText } from "../mcp/install.ts"
import { redirectStdout, serveMcpStdio } from "../mcp/stdio.ts"
import { loadRegistry } from "../scan.ts"
import { table } from "./help.ts"
import type { CliIo, CliWriter } from "./io.ts"
import { EXIT, exitCodeOf, formatError } from "./output.ts"

export const MCP_PROG = "mext mcp"

/**
 * mext mcp [--port <n>] [--host <h>]  Streamable HTTP 서버 (mext.config.ts 의 app · auth · tools · server)
 * mext mcp --stdio                     stdio 서버 (로컬 모드)
 * mext mcp install [--name] [--url]    MCP 클라이언트 등록 안내 출력 (설정 파일은 쓰지 않음)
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
  if (parsed.mode === "install") return install(parsed, io)
  if (parsed.mode === "stdio") return stdio(io)
  return http(parsed, io)
}

interface McpArgs {
  mode: "http" | "stdio" | "install"
  help: boolean
  port?: number
  host?: string
  name?: string
  url?: string
}

const VALUE_FLAGS: Record<McpArgs["mode"], readonly string[]> = {
  http: ["port", "host"],
  stdio: [],
  install: ["name", "url"],
}

/** 반환 문자열 = 사용법 오류 메시지 */
export function parseMcpArgs(argv: readonly string[]): McpArgs | string {
  const args: McpArgs = { mode: "http", help: false }
  let rest = argv
  if (rest[0] === "install") {
    args.mode = "install"
    rest = rest.slice(1)
  }
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!
    if (tok === "--help" || tok === "-h") {
      args.help = true
      continue
    }
    if (tok === "--stdio" && args.mode === "http") {
      args.mode = "stdio"
      continue
    }
    if (!tok.startsWith("--")) return `unexpected argument "${tok}"`
    const eq = tok.indexOf("=")
    const name = eq < 0 ? tok.slice(2) : tok.slice(2, eq)
    if (!VALUE_FLAGS[args.mode].includes(name)) {
      return `unknown flag --${name}${args.mode === "http" ? "" : ` for ${MCP_PROG}${args.mode === "stdio" ? " --stdio" : " install"}`}`
    }
    const value = eq < 0 ? rest[++i] : tok.slice(eq + 1)
    if (value === undefined || value === "") return `--${name} requires a value`
    if (name === "port") {
      const port = Number(value)
      if (!Number.isInteger(port) || port < 0 || port > 65_535) return `--port must be an integer between 0 and 65535`
      args.port = port
    } else if (name === "host") args.host = value
    else if (name === "name") args.name = value
    else args.url = value
  }
  // --stdio 뒤의 --port 등은 위에서 stdio 의 VALUE_FLAGS 로 거부. 앞에 온 경우도 거부
  if (args.mode === "stdio" && (args.port !== undefined || args.host !== undefined)) {
    return "--port and --host do not apply to --stdio"
  }
  return args
}

async function http(args: McpArgs, io: CliIo): Promise<number> {
  let server: Awaited<ReturnType<typeof startMcpHttpServer>>
  try {
    const instrumentation = await loadProjectInstrumentation(io.cwd)
    const config = await loadConfig(io.cwd)
    const registry = await loadRegistry(resolveCommandsDir(io.cwd, config))
    server = await startMcpHttpServer({
      registry,
      instrumentation,
      ...(config.app ? { app: config.app } : {}),
      ...(config.auth ? { auth: config.auth } : {}),
      ...(config.tools ? { tools: config.tools } : {}),
      ...(config.oauth ? { oauth: config.oauth } : {}),
      server: {
        ...config.server,
        ...(args.host !== undefined ? { host: args.host } : {}),
        ...(args.port !== undefined ? { port: args.port } : {}),
      },
      onerror: (error) => io.stderr.write(`mcp: ${error.message}\n`),
    })
  } catch (error) {
    return report(error, io)
  }
  io.stderr.write(`MCP server (Streamable HTTP) listening on ${server.url}\n`)
  // SIGINT (io.signal) 까지 실행
  await new Promise<void>((resolve) => {
    if (io.signal?.aborted) return resolve()
    io.signal?.addEventListener("abort", () => resolve(), { once: true })
  })
  await server.close()
  return EXIT.ok
}

/**
 * stdio: stdout = MCP 메시지만. D4: 이 프로세스의 그 외 stdout 쓰기 (console.log · process.stdout.write) 는
 * 명령어 import 전부터 종료까지 stderr 로 돌린다. stdin EOF = 연결 종료 → 바로 반환 (bin 이 exit).
 */
async function stdio(io: CliIo): Promise<number> {
  const redirect = io.stdout === process.stdout ? redirectStdout() : undefined
  const wire = redirect?.wire ?? writerStream(io.stdout)
  try {
    const instrumentation = await loadProjectInstrumentation(io.cwd)
    const config = await loadConfig(io.cwd)
    const registry = await loadRegistry(resolveCommandsDir(io.cwd, config))
    const principal = await resolveLocalPrincipal(config)
    const server = serveMcpStdio({
      registry,
      instrumentation,
      principal,
      ...(config.app ? { app: config.app } : {}),
      ...(config.tools ? { tools: config.tools } : {}),
      stdin: io.stdin,
      stdout: wire,
      onerror: (error) => io.stderr.write(`mcp: ${error.message}\n`),
    })
    const onAbort = (): void => void server.close()
    if (io.signal?.aborted) onAbort()
    io.signal?.addEventListener("abort", onAbort, { once: true })
    await server.closed
    io.signal?.removeEventListener("abort", onAbort)
    return io.signal?.aborted ? EXIT.interrupted : EXIT.ok
  } catch (error) {
    return report(error, io)
  }
  // redirect 는 원복하지 않는다: 종료 중 남은 핸들러 출력도 stdout 에 섞이지 않게 (프로세스는 곧 exit)
}

async function install(args: McpArgs, io: CliIo): Promise<number> {
  let config: MextConfig
  try {
    config = await loadConfig(io.cwd)
  } catch (error) {
    return report(error, io)
  }
  const host = config.server?.host ?? DEFAULT_HOST
  const port = config.server?.port ?? DEFAULT_PORT
  const url = args.url ?? `http://${host.includes(":") ? `[${host}]` : host}:${port}${MCP_PATH}`
  io.stdout.write(`${mcpInstallText({ name: args.name ?? "mext", url, auth: config.auth !== undefined })}\n`)
  return EXIT.ok
}

function report(error: unknown, io: CliIo): number {
  io.stderr.write(formatError(error, MCP_PROG))
  return exitCodeOf(error)
}

/** 주입된 CliWriter (테스트) → transport 용 Writable */
function writerStream(writer: CliWriter): Writable {
  return new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      writer.write(typeof chunk === "string" ? chunk : chunk.toString("utf8"))
      callback()
    },
  })
}

export function mcpHelp(): string {
  const lines = [
    "Serve commands/ as an MCP server (MCP 2026-07-28).",
    "",
    "Usage:",
    `  ${MCP_PROG} [--port <n>] [--host <host>]`,
    `  ${MCP_PROG} --stdio`,
    `  ${MCP_PROG} install [--name <name>] [--url <url>]`,
    "",
    "Modes:",
    ...table([
      [MCP_PROG, `Streamable HTTP at POST http://${DEFAULT_HOST}:${DEFAULT_PORT}${MCP_PATH} (mext.config.ts: app · auth · tools · server)`],
      [`${MCP_PROG} --stdio`, "stdio (line-delimited JSON-RPC). Local principal; other stdout output goes to stderr"],
      [`${MCP_PROG} install`, "Print MCP client registration commands (does not modify client config files)"],
    ]).map((l) => `  ${l}`),
    "",
    "Flags:",
    ...table([
      ["--port <n>", `HTTP port (default server.port or ${DEFAULT_PORT}; 0 = any free port)`],
      ["--host <host>", `HTTP bind address (default server.host or ${DEFAULT_HOST})`],
      ["--stdio", "Serve over stdin/stdout instead of HTTP"],
      ["--name <name>", 'install: server name to register (default "mext")'],
      ["--url <url>", "install: Streamable HTTP endpoint (default from mext.config.ts server)"],
      ["-h, --help", "Show help"],
    ]).map((l) => `  ${l}`),
  ]
  return `${lines.join("\n")}\n`
}
