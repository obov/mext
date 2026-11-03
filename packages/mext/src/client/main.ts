import { table } from "../cli/help.ts"
import { resolveIo, type CliIo } from "../cli/io.ts"
import { loginCommand } from "../cli/login.ts"
import { logoutCommand } from "../cli/logout.ts"
import { emitError, EXIT, formatJson, type CliErrorFormatter } from "../cli/output.ts"
import { mcpInstallText } from "../mcp/install.ts"
import { envPrefix } from "../remote/credentials.ts"
import type { ClientManifest } from "./manifest.ts"
import { runRemote } from "./runner.ts"

/**
 * 고객 CLI 런타임 (§5). mext build 가 이 모듈 + 설정 (CustomerCliConfig) 을 .mext/cli/bin.js 하나로 번들한다.
 * 번들 · 범용 형태가 같은 코드: manifest 가 있으면 help · 플래그 파싱을 내장 manifest 로, 없으면 서버 help 로.
 * 명령: <bin> help · <bin> <ns> <cmd> [flags] · login · logout · mcp install · --version. 원격 실행 = mext run --url 과 같은 runner
 */

/** bin.js 에 인라인되는 설정 (mext build 가 생성) */
export interface CustomerCliConfig {
  bin: string
  /** 빌드 설정의 서버 MCP 엔드포인트. 실행 시 <BIN>_URL 이 있으면 그 값 */
  url: string
  /** --version · clientInfo.version */
  version: string
  packageName: string
  /** 빌드한 @obov/mext 버전 */
  mextVersion: string
  /** 빌드 시 manifestHash. 번들 형태 = 내장 manifest 의 해시 (서버 _meta["dev.mext/manifestHash"] 와 비교) */
  manifestHash: string
  /** 번들 형태의 내장 manifest. 없음 = 범용 형태 */
  manifest?: ClientManifest
}

/** bin.js 에 번들되는 코드 (설정과 달리 JSON 이 아님) */
export interface CustomerCliHooks {
  /** cli.errors 모듈의 default export */
  formatError?: CliErrorFormatter
}

export async function runCustomerCli(
  config: CustomerCliConfig,
  argv: readonly string[],
  partialIo: Partial<CliIo> = {},
  hooks: CustomerCliHooks = {},
): Promise<number> {
  const io = resolveIo(partialIo)
  const { bin } = config
  const prefix = envPrefix(bin)
  const url = io.env[`${prefix}_URL`] || config.url
  const formatter = hooks.formatError
  if (!/^https?:\/\//i.test(url)) {
    const message = `${prefix}_URL must be an http(s) URL (got "${url}")`
    return emitError(io, { body: { code: "INVALID_ARGUMENT", message }, text: `error: ${message}\n`, exitCode: EXIT.usage, json: false }, formatter)
  }
  const [first, ...rest] = argv
  switch (first) {
    case "--version":
    case "-v":
      io.stdout.write(`${config.version}\n`)
      return EXIT.ok
    case "login":
      return loginCommand({ bin, url, ...(formatter ? { formatter } : {}) })(rest, io)
    case "logout":
      return logoutCommand({ bin, url, ...(formatter ? { formatter } : {}) })(rest, io)
    case "mcp":
      return mcp(config, url, rest, io, formatter)
    case "__mext_inspect":
      // 숨김: 지원 · 디버깅용 내장 설정 (토큰 없음)
      io.stdout.write(
        formatJson({
          bin,
          url,
          version: config.version,
          packageName: config.packageName,
          mextVersion: config.mextVersion,
          manifestHash: config.manifestHash,
          form: config.manifest ? "bundled" : "universal",
        }),
      )
      return EXIT.ok
  }
  return runRemote(
    {
      bin,
      url,
      prog: bin,
      login: `${bin} login`,
      version: config.version,
      ...(config.manifest ? { manifest: config.manifest, manifestHash: config.manifestHash } : {}),
      rootHelpFooter: builtinHelp(config, url),
      ...(formatter ? { formatError: formatter } : {}),
    },
    argv,
    io,
  )
}

/** 프로세스 진입점 (bin.js). 첫 SIGINT = 진행 중 요청 abort (exit 130), 두 번째 = 즉시 종료 */
export async function main(config: CustomerCliConfig, hooks: CustomerCliHooks = {}): Promise<void> {
  const controller = new AbortController()
  process.on("SIGINT", () => {
    if (controller.signal.aborted) process.exit(130)
    controller.abort()
  })
  const code = await runCustomerCli(config, process.argv.slice(2), { signal: controller.signal }, hooks)
  process.stdout.write("", () => process.stderr.write("", () => process.exit(code)))
}

function mcp(config: CustomerCliConfig, url: string, argv: readonly string[], io: CliIo, formatter: CliErrorFormatter | undefined): number {
  const [sub, ...rest] = argv
  const isHelp = (t: string) => t === "--help" || t === "-h"
  const usage = `Usage:\n  ${config.bin} mcp install    Print MCP client registration commands (does not modify client config files)\n`
  if (sub !== undefined && (isHelp(sub) || (sub === "install" && rest.some(isHelp)))) {
    io.stdout.write(usage)
    return EXIT.ok
  }
  if (sub === "install" && rest.length === 0) {
    io.stdout.write(`${mcpInstallText({ name: config.bin, url, stdioCommand: false, auth: true })}\n`)
    return EXIT.ok
  }
  const message = sub === undefined ? "missing subcommand" : `unknown argument "${argv.join(" ")}"`
  return emitError(io, { body: { code: "INVALID_ARGUMENT", message }, text: `error: ${message}\n\n${usage}`, exitCode: EXIT.usage, json: false }, formatter)
}

/** 사람용 루트 help 뒤의 내장 명령 · 환경변수 */
function builtinHelp(config: CustomerCliConfig, url: string): string {
  const { bin } = config
  const prefix = envPrefix(bin)
  return [
    "CLI commands:",
    ...table([
      ["login", `Log in to ${url} (${bin} login --help)`],
      ["logout", "Revoke and remove the stored token"],
      ["mcp install", "Print MCP client registration commands"],
      ["--version", "Print the version"],
    ]).map((l) => `  ${l}`),
    "",
    "Environment:",
    ...table([
      [`${prefix}_TOKEN`, `API token (instead of ${bin} login)`],
      [`${prefix}_URL`, `Server URL (default: ${config.url})`],
    ]).map((l) => `  ${l}`),
    "",
  ].join("\n")
}
