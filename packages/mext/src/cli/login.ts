import { browserDecision, systemBrowserOpener, type BrowserDecision, type BrowserOpener } from "../remote/browser.ts"
import { createRemoteClient, RemoteUnauthorizedError, type BearerChallenge } from "../remote/client.ts"
import { canonicalServerUrl, credentialStore, envPrefix, type StoredCredentials } from "../remote/credentials.ts"
import {
  authorizationCodeLogin,
  deviceLogin,
  discoverLoginTarget,
  OAuthFlowError,
  parseRedirectUrl,
  type DeviceAuthorization,
} from "../remote/oauth.ts"
import { table } from "./help.ts"
import { createLineReader, type CliIo } from "./io.ts"
import { CliInterrupted, emitError, EXIT, formatJson, type CliErrorFormatter } from "./output.ts"

/**
 * login · logout 명령 공통 설정. mext CLI = { bin: "mext" }, 고객 CLI = { bin, url } (설정의 cli.bin · cli.url).
 * bin = 안내 문구의 실행 파일 이름 · 환경변수 접두 (<BIN>_URL · <BIN>_CREDENTIALS_FILE · <BIN>_NO_KEYRING) ·
 * 자격 증명 위치 (~/.config/<bin> · 키체인 service "<bin> credentials") · 동적 등록 client_name.
 */
export interface AuthCommandOptions {
  bin: string
  /** 고정 서버 URL (고객 CLI). --url 로 덮어쓸 수 있다. 없으면 --url 또는 <BIN>_URL 필수 */
  url?: string
  /** 브라우저 열기 (테스트 주입). 기본 = BROWSER · open · xdg-open */
  openBrowser?: BrowserOpener
  /** 브라우저 판정용 (테스트 주입). 기본 process.platform */
  platform?: NodeJS.Platform
  /** 인가 서버 요청 (테스트 주입) */
  fetch?: typeof fetch
  /** device flow polling 대기 (테스트 주입) */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** cli.errors (고객 CLI). 오류 출력 · exit code 커스텀. 없음 = 기본 형식 */
  formatter?: CliErrorFormatter
}

interface LoginFlags {
  url?: string
  clientId?: string
  scope?: string
  port?: number
  browser: boolean
  /** true = 강제, false = 끔, undefined = 자동 */
  device?: boolean
  withToken: boolean
  json: boolean
}

/**
 * <bin> login — MCP authorization (OAuth 2.1 · PKCE) 로 토큰 발급 · 저장. 서버 URL 별 (키체인 · credentials.json).
 * redirect = loopback (127.0.0.1) 또는 붙여넣은 redirect URL (TTY). device flow = 인가 서버가 지원할 때 (--device,
 * 브라우저를 열지 않는 환경이면 자동). --with-token = stdin 한 줄을 API key 로 저장.
 */
export function loginCommand(options: AuthCommandOptions): (argv: readonly string[], io: CliIo) => Promise<number> {
  return (argv, io) => runLoginWith(options, argv, io)
}

/** mext login */
export const runLogin = loginCommand({ bin: "mext" })

async function runLoginWith(options: AuthCommandOptions, argv: readonly string[], io: CliIo): Promise<number> {
  const opts: LoginFlags = { browser: true, withToken: false, json: false }
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!
    const eq = tok.indexOf("=")
    const name = tok.startsWith("--") && eq > 0 ? tok.slice(0, eq) : tok
    const value = (): string | undefined => (eq > 0 && tok.startsWith("--") ? tok.slice(eq + 1) : argv[++i])
    if (name === "-h" || name === "--help") {
      io.stdout.write(loginHelp(options))
      return EXIT.ok
    } else if (name === "--json") opts.json = true
    else if (name === "--no-browser") opts.browser = false
    else if (name === "--device") opts.device = true
    else if (name === "--no-device") opts.device = false
    else if (name === "--with-token") opts.withToken = true
    else if (name === "--url") opts.url = value()
    else if (name === "--client-id") opts.clientId = value()
    else if (name === "--scope") opts.scope = value()
    else if (name === "--port") {
      const raw = value()
      const port = Number(raw)
      if (!Number.isInteger(port) || port < 0 || port > 65_535) {
        return usage(io, options, `--port must be a port number (got "${raw}")`)
      }
      opts.port = port
    } else return usage(io, options, `unknown argument ${tok}`)
  }
  const url = resolveServerUrl(options, opts.url, io)
  if (typeof url !== "string") return usage(io, options, url.error)

  const controller = new AbortController()
  const onAbort = (): void => controller.abort(new CliInterrupted())
  if (io.signal?.aborted) onAbort()
  io.signal?.addEventListener("abort", onAbort, { once: true })
  const reader = createLineReader(io)
  try {
    const store = credentialStore({ env: io.env, bin: options.bin })
    const server = canonicalServerUrl(url)
    if (opts.withToken) {
      const line = await reader.question(io.isTTY ? "Paste the token and press Enter: " : "", controller.signal)
      if (controller.signal.aborted) throw new CliInterrupted()
      const token = line?.trim() ?? ""
      if (token === "") return usage(io, options, "--with-token reads the token from stdin (got nothing)")
      // 저장 전에 확인 (거부된 토큰은 저장하지 않는다)
      await createRemoteClient({ url, token: () => token }).listTools({ signal: controller.signal })
      await store.set(url, { access_token: token, token_type: "Bearer" })
      if (opts.json) io.stdout.write(formatJson({ url: server, storage: store.location, flow: "token" }))
      else io.stderr.write(`Token saved for ${server} to ${store.location}.\n`)
      return EXIT.ok
    }

    // 토큰 없는 요청의 401 → WWW-Authenticate (resource_metadata · scope). 401 이 아니면 well-known 탐색
    let challenge: BearerChallenge | undefined
    try {
      await createRemoteClient({ url }).listTools({ signal: controller.signal })
    } catch (error) {
      if (error instanceof RemoteUnauthorizedError) challenge = error.challenge
      else if (controller.signal.aborted) throw new CliInterrupted()
      else throw error
    }
    const doFetch = options.fetch ?? fetch
    const target = await discoverLoginTarget({
      serverUrl: url,
      ...(challenge ? { challenge } : {}),
      ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
      fetch: doFetch,
    })
    const decision: BrowserDecision = opts.browser
      ? browserDecision(io.env, options.platform ?? process.platform)
      : { open: false }
    const open = options.openBrowser ?? systemBrowserOpener(io.env, options.platform ?? process.platform)
    const hasDevice = typeof target.as.device_authorization_endpoint === "string"
    if (opts.device === true && !hasDevice) {
      throw new OAuthFlowError(
        `${target.as.issuer} does not support the device authorization grant (no device_authorization_endpoint). ` +
          "Run login without --device.",
      )
    }
    // D5: 자동 device flow = 인가 서버 지원 + 환경 때문에 브라우저를 열지 않음 (SSH · display 없음) + --port · --no-device 없음.
    // --no-browser 는 사용자 선택이라 loopback · 붙여넣기 유지
    const useDevice =
      opts.device === true ||
      (opts.device === undefined && hasDevice && decision.reason !== undefined && opts.port === undefined)
    const common = {
      clientName: options.bin,
      signal: controller.signal,
      fetch: doFetch,
      ...(opts.clientId !== undefined ? { clientId: opts.clientId } : {}),
    }

    let credentials: StoredCredentials
    if (useDevice) {
      credentials = await deviceLogin(target, {
        ...common,
        ...(options.sleep ? { sleep: options.sleep } : {}),
        onDeviceCode(device) {
          printDeviceCode(io, opts.json, url, device, decision)
          if (decision.open) open(device.verification_uri_complete ?? device.verification_uri)
        },
      })
    } else {
      credentials = await authorizationCodeLogin(target, {
        ...common,
        ...(opts.port !== undefined ? { port: opts.port } : {}),
        onAuthorizationUrl(authorizeUrl, loopback) {
          io.stderr.write(
            [
              decision.open
                ? `Opening a browser to log in to ${url}. If it does not open, visit:`
                : `Open this URL in a browser to log in to ${url}:`,
              "",
              `  ${authorizeUrl}`,
              "",
              `Waiting for the redirect to ${loopback.redirectUri}`,
              `(browser on another machine: ${io.isTTY ? "paste the redirect URL from its address bar below, or " : ""}` +
                `ssh -L ${loopback.port}:127.0.0.1:${loopback.port} <this host> with --port)`,
              "",
            ].join("\n"),
          )
          if (decision.open) open(authorizeUrl)
        },
        // 붙여넣기는 TTY 에서만 (파이프 stdin 은 다른 용도일 수 있음)
        ...(io.isTTY
          ? {
              async readRedirect(signal: AbortSignal) {
                for (;;) {
                  const line = await reader.question("Redirect URL: ", signal)
                  if (line === undefined) {
                    if (signal.aborted) io.stderr.write("\n") // loopback 이 먼저: 프롬프트 줄 닫기
                    return undefined
                  }
                  const query = parseRedirectUrl(line)
                  if (query) return query
                  if (line.trim() !== "") io.stderr.write("Not a redirect URL. Paste the full URL from the browser address bar.\n")
                }
              },
            }
          : {}),
      })
    }
    await store.set(url, credentials)
    // 발급 토큰으로 확인 요청
    await createRemoteClient({ url, token: () => credentials.access_token }).listTools({ signal: controller.signal })
    if (opts.json) {
      const out: Record<string, unknown> = {
        url: server,
        storage: store.location,
        issuer: credentials.issuer,
        flow: useDevice ? "device" : "authorization_code",
      }
      if (credentials.scope !== undefined) out.scope = credentials.scope
      if (credentials.expires_at !== undefined) out.expires_at = new Date(credentials.expires_at).toISOString()
      io.stdout.write(formatJson(out))
    } else {
      io.stderr.write(`Logged in to ${server}. Token saved to ${store.location}.\n`)
    }
    return EXIT.ok
  } catch (error) {
    if (controller.signal.aborted || error instanceof CliInterrupted) {
      const body = { code: "INTERRUPTED", message: "Interrupted." }
      return emitError(io, { body, text: "error: Interrupted.\n", exitCode: EXIT.interrupted, json: opts.json }, options.formatter)
    }
    const message = error instanceof Error ? error.message : String(error)
    const unauthorized = error instanceof RemoteUnauthorizedError
    const code = error instanceof OAuthFlowError || unauthorized ? "LOGIN_FAILED" : "REMOTE_ERROR"
    const text = unauthorized && opts.withToken ? `The server rejected the token (${message})` : message
    const exitCode = unauthorized ? EXIT.auth : EXIT.error
    return emitError(io, { body: { code, message: text }, text: `error: login failed: ${text}\n`, exitCode, json: opts.json }, options.formatter)
  } finally {
    reader.close()
    io.signal?.removeEventListener("abort", onAbort)
  }
}

/**
 * device flow 안내 (D5). TTY 이고 --json 아님 = 사람용 텍스트, 그 외 = JSON 한 줄
 * { verification_uri, verification_uri_complete?, user_code, expires_in } (stderr, stdout 은 결과 전용). 이후 polling 계속
 */
function printDeviceCode(io: CliIo, json: boolean, url: string, device: DeviceAuthorization, decision: BrowserDecision): void {
  if (json || !io.isTTY) {
    const line: Record<string, unknown> = { verification_uri: device.verification_uri }
    if (device.verification_uri_complete !== undefined) line.verification_uri_complete = device.verification_uri_complete
    line.user_code = device.user_code
    line.expires_in = device.expires_in
    io.stderr.write(`${JSON.stringify(line)}\n`)
    return
  }
  const minutes = Math.max(1, Math.round(device.expires_in / 60))
  io.stderr.write(
    [
      `${decision.open ? "Opening a browser" : "Open this URL in a browser"} to log in to ${url}:`,
      "",
      `  ${device.verification_uri_complete ?? device.verification_uri}`,
      "",
      `and confirm the code: ${device.user_code}  (expires in ${minutes} min)`,
      "Waiting for authorization...",
      "",
    ].join("\n"),
  )
}

/** 서버 URL = --url → 고정 URL (고객 CLI) → <BIN>_URL */
export function resolveServerUrl(
  options: AuthCommandOptions,
  flag: string | undefined,
  io: CliIo,
): string | { error: string } {
  const envName = `${envPrefix(options.bin)}_URL`
  const url = flag ?? options.url ?? (io.env[envName] || undefined)
  if (url === undefined || url === "") return { error: `--url <url> is required (or set ${envName})` }
  if (!/^https?:\/\//i.test(url)) return { error: `--url must be an http(s) URL (got "${url}")` }
  return url
}

function usage(io: CliIo, options: AuthCommandOptions, message: string): number {
  return usageError(io, options.formatter, message, loginHelp(options))
}

/** login · logout 사용법 오류 = INVALID_ARGUMENT (exit 2). 기본 출력 = "error: …" + help (--json 이어도 텍스트) */
export function usageError(io: CliIo, formatter: CliErrorFormatter | undefined, message: string, help: string): number {
  const body = { code: "INVALID_ARGUMENT", message }
  return emitError(io, { body, text: `error: ${message}\n\n${help}`, exitCode: EXIT.usage, json: false }, formatter)
}

function loginHelp(options: AuthCommandOptions): string {
  const { bin } = options
  const prefix = envPrefix(bin)
  const rows = [
    ["--url <url>", options.url ? `MCP endpoint (default: ${options.url})` : `MCP endpoint (default: ${prefix}_URL)`],
    ["--client-id <id>", "Pre-registered OAuth client ID or Client ID Metadata Document URL (default: dynamic registration)"],
    ["--scope <scopes>", "Space-separated scopes (default: server challenge or scopes_supported)"],
    ["--port <port>", "Loopback redirect port on 127.0.0.1 (default: random)"],
    ["--no-browser", "Print the authorization URL without opening a browser"],
    ["--device", "Use the device authorization grant (if the authorization server supports it)"],
    ["--no-device", "Never switch to the device authorization grant automatically"],
    ["--with-token", "Read a token (API key) from stdin and store it"],
    ["--json", "Print the result as JSON"],
    ["-h, --help", "Show help"],
  ]
  return [
    "Log in to a remote server (OAuth 2.1 authorization code + PKCE, loopback redirect).",
    `The token is stored per server URL (OS keychain, or ~/.config/${bin}/credentials.json; ${prefix}_NO_KEYRING=1 = file only).`,
    "Over SSH or without a display the browser is not opened: paste the redirect URL, or the device flow is used",
    "when the authorization server supports it.",
    "",
    "Usage:",
    `  ${bin} login${options.url ? "" : " --url <url>"} [flags]`,
    `  echo "$TOKEN" | ${bin} login${options.url ? "" : " --url <url>"} --with-token`,
    "",
    "Flags:",
    ...table(rows).map((l) => `  ${l}`),
    "",
  ].join("\n")
}
