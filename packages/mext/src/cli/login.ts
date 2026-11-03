import { spawn } from "node:child_process"
import { createRemoteClient, RemoteUnauthorizedError, type BearerChallenge } from "../remote/client.ts"
import { canonicalServerUrl, credentialStore } from "../remote/credentials.ts"
import { login, OAuthFlowError } from "../remote/oauth.ts"
import { table } from "./help.ts"
import type { CliIo } from "./io.ts"
import { CliInterrupted, EXIT, formatJson } from "./output.ts"

/**
 * mext login --url <url> — MCP authorization (OAuth 2.1 · PKCE · loopback redirect 127.0.0.1) 로 토큰 발급 · 저장.
 * 토큰 저장 = 서버 URL 별 (키체인 · credentials.json). MEXT_URL 도 사용.
 */
export async function runLogin(argv: readonly string[], io: CliIo): Promise<number> {
  const opts: { url?: string; clientId?: string; scope?: string; port?: number; browser: boolean; json: boolean } = {
    browser: true,
    json: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!
    const eq = tok.indexOf("=")
    const name = tok.startsWith("--") && eq > 0 ? tok.slice(0, eq) : tok
    const value = (): string | undefined => (eq > 0 && tok.startsWith("--") ? tok.slice(eq + 1) : argv[++i])
    if (name === "-h" || name === "--help") {
      io.stdout.write(loginHelp())
      return EXIT.ok
    } else if (name === "--json") opts.json = true
    else if (name === "--no-browser") opts.browser = false
    else if (name === "--url") opts.url = value()
    else if (name === "--client-id") opts.clientId = value()
    else if (name === "--scope") opts.scope = value()
    else if (name === "--port") {
      const raw = value()
      const port = Number(raw)
      if (!Number.isInteger(port) || port < 0 || port > 65_535) return usage(io, `--port must be a port number (got "${raw}")`)
      opts.port = port
    } else return usage(io, `unknown argument ${tok}`)
  }
  const url = opts.url ?? (io.env.MEXT_URL || undefined)
  if (url === undefined || url === "") return usage(io, "--url <url> is required (or set MEXT_URL)")
  if (!/^https?:\/\//i.test(url)) return usage(io, `--url must be an http(s) URL (got "${url}")`)

  const controller = new AbortController()
  const onAbort = (): void => controller.abort(new CliInterrupted())
  if (io.signal?.aborted) onAbort()
  io.signal?.addEventListener("abort", onAbort, { once: true })
  try {
    // 토큰 없는 요청의 401 → WWW-Authenticate (resource_metadata · scope). 401 이 아니면 well-known 탐색
    let challenge: BearerChallenge | undefined
    try {
      await createRemoteClient({ url }).listTools({ signal: controller.signal })
    } catch (error) {
      if (error instanceof RemoteUnauthorizedError) challenge = error.challenge
      else if (controller.signal.aborted) throw new CliInterrupted()
      else throw error
    }
    const credentials = await login({
      serverUrl: url,
      ...(challenge ? { challenge } : {}),
      ...(opts.clientId !== undefined ? { clientId: opts.clientId } : {}),
      ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
      ...(opts.port !== undefined ? { port: opts.port } : {}),
      signal: controller.signal,
      onAuthorizationUrl(authorizeUrl, loopback) {
        io.stderr.write(
          [
            `Open this URL in a browser to log in to ${url}:`,
            "",
            `  ${authorizeUrl}`,
            "",
            `Waiting for the redirect to ${loopback.redirectUri}`,
            `(browser on another machine: ssh -L ${loopback.port}:127.0.0.1:${loopback.port} <this host>, or pass --port)`,
            "",
          ].join("\n"),
        )
        if (opts.browser) openBrowser(authorizeUrl)
      },
    })
    const store = credentialStore({ env: io.env })
    await store.set(url, credentials)
    // 발급 토큰으로 확인 요청
    await createRemoteClient({ url, token: () => credentials.access_token }).listTools({ signal: controller.signal })
    const server = canonicalServerUrl(url)
    if (opts.json) {
      const out: Record<string, unknown> = { url: server, storage: store.location, issuer: credentials.issuer }
      if (credentials.scope !== undefined) out.scope = credentials.scope
      if (credentials.expires_at !== undefined) out.expires_at = new Date(credentials.expires_at).toISOString()
      io.stdout.write(formatJson(out))
    } else {
      io.stderr.write(`Logged in to ${server}. Token saved to ${store.location}.\n`)
    }
    return EXIT.ok
  } catch (error) {
    if (controller.signal.aborted || error instanceof CliInterrupted) {
      io.stderr.write(opts.json ? formatJson({ code: "INTERRUPTED", message: "Interrupted." }) : "error: Interrupted.\n")
      return EXIT.interrupted
    }
    const message = error instanceof Error ? error.message : String(error)
    const unauthorized = error instanceof RemoteUnauthorizedError
    const code = error instanceof OAuthFlowError || unauthorized ? "LOGIN_FAILED" : "REMOTE_ERROR"
    io.stderr.write(opts.json ? formatJson({ code, message }) : `error: login failed: ${message}\n`)
    return unauthorized ? EXIT.auth : EXIT.error
  } finally {
    io.signal?.removeEventListener("abort", onAbort)
  }
}

function usage(io: CliIo, message: string): number {
  io.stderr.write(`error: ${message}\n\n${loginHelp()}`)
  return EXIT.usage
}

function loginHelp(): string {
  const rows = [
    ["--url <url>", "MCP endpoint (default: MEXT_URL)"],
    ["--client-id <id>", "Pre-registered OAuth client ID or Client ID Metadata Document URL (default: dynamic registration)"],
    ["--scope <scopes>", "Space-separated scopes (default: server challenge or scopes_supported)"],
    ["--port <port>", "Loopback redirect port on 127.0.0.1 (default: random)"],
    ["--no-browser", "Print the authorization URL without opening a browser"],
    ["--json", "Print the result as JSON"],
    ["-h, --help", "Show help"],
  ]
  return [
    "Log in to a remote mext server (OAuth 2.1 authorization code + PKCE, loopback redirect).",
    "The token is stored per server URL (OS keychain, or ~/.config/mext/credentials.json).",
    "",
    "Usage:",
    "  mext login --url <url> [flags]",
    "",
    "Flags:",
    ...table(rows).map((l) => `  ${l}`),
    "",
  ].join("\n")
}

/** 기본 브라우저로 URL 열기. 실패는 무시 (URL 은 이미 stderr 에 출력) */
function openBrowser(url: string): void {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", '""', url.replace(/&/g, "^&")]]
        : ["xdg-open", [url]]
  try {
    const child = spawn(command as string, args as string[], { detached: true, stdio: "ignore" })
    child.on("error", () => {})
    child.unref()
  } catch {
    // 브라우저 없음
  }
}
