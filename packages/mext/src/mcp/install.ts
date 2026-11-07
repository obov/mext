import { DEFAULT_HOST, DEFAULT_PORT, MCP_PATH } from "./constants.ts"
import { packageExec } from "../runtime.ts"

export interface McpInstallOptions {
  /** MCP 클라이언트에 등록할 서버 이름. 기본 "mext" */
  name?: string
  /** Streamable HTTP 엔드포인트. 기본 http://127.0.0.1:3100/mcp. false = HTTP 안내 생략 (로컬 bin 은 stdio 만) */
  url?: string | false
  /**
   * stdio 실행 명령. 기본 "<npx|bunx> mext dev --stdio" (운영 = "<npx|bunx> mext start --stdio", 현재 런타임 기준). false = stdio 안내 생략 (고객 CLI 는 원격만)
   */
  stdioCommand?: string | false
  /** 토큰이 필요한 서버면 Authorization 헤더 예시 포함 */
  auth?: boolean
}

/**
 * `mext mcp install` · `myapp mcp install` 의 안내 텍스트.
 * MCP 클라이언트 등록 명령만 출력한다. 클라이언트 설정 파일은 쓰지 않는다.
 */
export function mcpInstallText(options: McpInstallOptions = {}): string {
  const name = options.name ?? "mext"
  const url = options.url ?? `http://${DEFAULT_HOST}:${DEFAULT_PORT}${MCP_PATH}`
  const stdio = options.stdioCommand === undefined ? `${packageExec} mext dev --stdio` : options.stdioCommand
  const n = shellQuote(name)
  if (url === false) {
    if (stdio === false) throw new TypeError("mcpInstallText: url and stdioCommand cannot both be false")
    const [command, ...args] = stdio.split(" ")
    return [
      `Register the "${name}" MCP server with your MCP client.`,
      "",
      "Claude Code (stdio, runs commands locally):",
      `  claude mcp add ${n} -- ${stdio}`,
      "",
      "Other MCP clients (JSON config):",
      ...JSON.stringify({ mcpServers: { [name]: { command, args } } }, null, 2)
        .split("\n")
        .map((l) => `  ${l}`),
      "",
      "This command only prints instructions; it does not modify client configuration files.",
    ].join("\n")
  }
  const lines = [
    `Register the "${name}" MCP server with your MCP client.`,
    "",
    "Claude Code (Streamable HTTP):",
    `  claude mcp add --transport http ${n} ${shellQuote(url)}`,
  ]
  if (options.auth) {
    lines.push(
      "  # with an API token:",
      `  claude mcp add --transport http ${n} ${shellQuote(url)} --header "Authorization: Bearer <token>"`,
    )
  }
  if (stdio !== false) {
    lines.push("", "Claude Code (stdio, runs commands locally):", `  claude mcp add ${n} -- ${stdio}`)
    if (options.stdioCommand === undefined) lines.push("  # production (after mext build):", `  claude mcp add ${n} -- ${packageExec} mext start --stdio`)
  }
  const config: Record<string, unknown> = { type: "http", url }
  if (options.auth) config.headers = { Authorization: "Bearer <token>" }
  lines.push(
    "",
    "Other MCP clients (JSON config):",
    ...JSON.stringify({ mcpServers: { [name]: config } }, null, 2)
      .split("\n")
      .map((l) => `  ${l}`),
    "",
    "This command only prints instructions; it does not modify client configuration files.",
  )
  return lines.join("\n")
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`
}
