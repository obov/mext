import { canonicalServerUrl, credentialStore, envPrefix, type StoredCredentials } from "../remote/credentials.ts"
import { revokeCredentials, type RevokeResult } from "../remote/oauth.ts"
import { table } from "./help.ts"
import type { CliIo } from "./io.ts"
import { resolveServerUrl, usageError, type AuthCommandOptions } from "./login.ts"
import { emitError, EXIT, formatJson } from "./output.ts"

/**
 * <bin> logout — 저장된 토큰 폐기 · 삭제. 인가 서버 메타데이터에 revocation_endpoint (RFC 7009) 가 있으면
 * refresh token → access token 순서로 폐기 요청 (best effort: 실패는 경고, 삭제는 계속), 그다음 키체인 · 파일에서 삭제.
 */
export function logoutCommand(options: AuthCommandOptions): (argv: readonly string[], io: CliIo) => Promise<number> {
  return (argv, io) => runLogoutWith(options, argv, io)
}

/** mext logout */
export const runLogout = logoutCommand({ bin: "mext" })

async function runLogoutWith(options: AuthCommandOptions, argv: readonly string[], io: CliIo): Promise<number> {
  let flag: string | undefined
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!
    const eq = tok.indexOf("=")
    const name = tok.startsWith("--") && eq > 0 ? tok.slice(0, eq) : tok
    if (name === "-h" || name === "--help") {
      io.stdout.write(logoutHelp(options))
      return EXIT.ok
    } else if (name === "--json") json = true
    else if (name === "--url") flag = eq > 0 ? tok.slice(eq + 1) : argv[++i]
    else return usage(io, options, `unknown argument ${tok}`)
  }
  const url = resolveServerUrl(options, flag, io)
  if (typeof url !== "string") return usage(io, options, url.error)
  const server = canonicalServerUrl(url)
  const store = credentialStore({ env: io.env, bin: options.bin })

  let stored: StoredCredentials | undefined
  let readError: string | undefined
  try {
    stored = await store.get(url)
  } catch (error) {
    readError = error instanceof Error ? error.message : String(error)
  }
  const revocation: RevokeResult = stored
    ? await revokeCredentials(stored, options.fetch ? { fetch: options.fetch } : {})
    : { supported: false, revoked: [], errors: [] }
  if (readError !== undefined) revocation.errors.push(`Cannot read stored credentials: ${readError}`)
  try {
    await store.delete(url)
  } catch (error) {
    const message = `Cannot remove stored credentials from ${store.location}: ${error instanceof Error ? error.message : String(error)}`
    return emitError(io, { body: { code: "LOGOUT_FAILED", message }, text: `error: ${message}\n`, exitCode: EXIT.error, json }, options.formatter)
  }

  if (json) {
    const out: Record<string, unknown> = {
      url: server,
      loggedIn: stored !== undefined,
      storage: store.location,
      revoked: revocation.revoked,
    }
    if (revocation.errors.length > 0) out.errors = revocation.errors
    io.stdout.write(formatJson(out))
    return EXIT.ok
  }
  for (const e of revocation.errors) io.stderr.write(`warning: ${e}\n`)
  if (stored === undefined) {
    io.stderr.write(`Not logged in to ${server}.\n`)
    return EXIT.ok
  }
  if (revocation.revoked.length > 0) io.stderr.write(`Revoked ${revocation.revoked.join(" and ").replace(/_/g, " ")} at ${stored.issuer}.\n`)
  io.stderr.write(`Logged out of ${server}. Removed credentials from ${store.location}.\n`)
  return EXIT.ok
}

function usage(io: CliIo, options: AuthCommandOptions, message: string): number {
  return usageError(io, options.formatter, message, logoutHelp(options))
}

function logoutHelp(options: AuthCommandOptions): string {
  const { bin } = options
  const rows = [
    ["--url <url>", options.url ? `MCP endpoint (default: ${options.url})` : `MCP endpoint (default: ${envPrefix(bin)}_URL)`],
    ["--json", "Print the result as JSON"],
    ["-h, --help", "Show help"],
  ]
  return [
    "Log out of a remote server: revoke the stored tokens (if the authorization server supports RFC 7009)",
    "and remove them from the OS keychain and credentials file.",
    "",
    "Usage:",
    `  ${bin} logout${options.url ? "" : " --url <url>"} [flags]`,
    "",
    "Flags:",
    ...table(rows).map((l) => `  ${l}`),
    "",
  ].join("\n")
}
