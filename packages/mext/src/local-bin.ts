import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { table } from "./cli/help.ts"
import { AbortReason } from "./errors.ts"
import { resolveIo, type CliIo } from "./cli/io.ts"
import { emitError, EXIT, type CliErrorFormatter } from "./cli/output.ts"
import { runLocalCommand, type LocalRunSource } from "./cli/run.ts"
import { mcpInstallText } from "./mcp/install.ts"
import { loadBuild, startFromBuild } from "./start.ts"

/**
 * 로컬 bin (cli.local, §5). .mext/bin.js 가 호출하는 런타임 (@obov/mext/start).
 * 생성 파일 계약 (mext build 가 쓰는 bin.js, 바꾸면 기존 빌드가 깨진다):
 *   await mainLocalBin(new URL(".", import.meta.url), { bin, version, errors? })
 * 명령: <bin> help · <bin> <ns> <cmd> [flags] · <bin> mcp serve · <bin> mcp install · <bin> --version.
 * 명령어 실행 = mext run (로컬) 과 같은 코어 (cli/run.ts runLocalCommand), Registry = .mext/manifest.json (소스 · TypeScript 없음)
 */

export interface LocalBinOptions {
  /** 실행 파일 이름 (cli.bin) */
  bin: string
  /** --version (cli.version > 도입 프로젝트 package.json version) */
  version: string
  /** .mext/ 기준 cli.errors 번들 모듈 (예: "cli-errors.js") */
  errors?: string
}

/** 로컬 bin 실행. argv = 실행 파일 뒤 인자. 반환 = exit code */
export async function runLocalBin(
  dir: string | URL,
  options: LocalBinOptions,
  argv: readonly string[],
  partialIo: Partial<CliIo> = {},
): Promise<number> {
  const io = resolveIo(partialIo)
  const [first, ...rest] = argv
  if (first === "--version" || first === "-v") {
    io.stdout.write(`${options.version}\n`)
    return EXIT.ok
  }
  if (first === "mcp") return mcp(dir, options, rest, io)
  return runLocalCommand(argv, io, buildSource(dir, options))
}

/** 프로세스 진입점 (bin.js). 첫 SIGINT = ctx.signal abort (exit 130), 두 번째 = 즉시 종료 */
export async function mainLocalBin(dir: string | URL, options: LocalBinOptions): Promise<void> {
  const controller = new AbortController()
  process.on("SIGINT", () => {
    if (controller.signal.aborted) process.exit(130)
    controller.abort(new AbortReason("cancelled", "Interrupted."))
  })
  const code = await runLocalBin(dir, options, process.argv.slice(2), { signal: controller.signal })
  process.stdout.write("", () => process.stderr.write("", () => process.exit(code)))
}

/** .mext/ → 로컬 실행 코어 입력. CLI 필드 = 번들된 명령어의 Zod 입력 분석 (mext run 과 같음) */
function buildSource(dir: string | URL, options: LocalBinOptions): LocalRunSource {
  return {
    prog: options.bin,
    footer: builtinHelp(options.bin),
    async load(setFormatter) {
      const build = await loadBuild(dir)
      if (options.errors !== undefined) setFormatter(await loadFormatter(dir, options.errors))
      return { instrumentation: build.instrumentation, config: build.config, registry: build.registry }
    },
  }
}

async function loadFormatter(dir: string | URL, file: string): Promise<CliErrorFormatter> {
  const href = typeof dir === "string" ? pathToFileURL(resolve(dir, file)).href : new URL(file, dir.href.endsWith("/") ? dir : `${dir.href}/`).href
  const mod = (await import(href)) as { default?: unknown }
  if (typeof mod.default !== "function") throw new TypeError(`${file}: default export must be a function (CliErrorFormatter)`)
  return mod.default as CliErrorFormatter
}

async function mcp(dir: string | URL, options: LocalBinOptions, argv: readonly string[], io: CliIo): Promise<number> {
  const { bin } = options
  const [sub, ...rest] = argv
  const isHelp = (t: string): boolean => t === "--help" || t === "-h"
  const usage = [
    "Usage:",
    ...table([
      [`${bin} mcp serve`, "Run the MCP server over stdio (handlers run on this machine)"],
      [`${bin} mcp install`, "Print MCP client registration commands (does not modify client config files)"],
    ]).map((l) => `  ${l}`),
    "",
  ].join("\n")
  if (sub !== undefined && (isHelp(sub) || rest.some(isHelp))) {
    io.stdout.write(usage)
    return EXIT.ok
  }
  if (sub === "serve" && rest.length === 0) {
    // 종료 = SIGINT (io.signal) · SIGTERM → close → cleanup 후 exit 0 (mext start --stdio 와 같음)
    const term = new AbortController()
    const onTerm = (): void => term.abort(new AbortReason("shutdown"))
    process.once("SIGTERM", onTerm)
    try {
      const signal = io.signal ? AbortSignal.any([io.signal, term.signal]) : term.signal
      return await startFromBuild(dir, { argv: ["--stdio"], stderr: io.stderr, signal })
    } finally {
      process.off("SIGTERM", onTerm)
    }
  }
  if (sub === "install" && rest.length === 0) {
    io.stdout.write(`${mcpInstallText({ name: bin, url: false, stdioCommand: `${bin} mcp serve` })}\n`)
    return EXIT.ok
  }
  // 사용법 오류 = INVALID_ARGUMENT. cli.errors 적용 (명령어 실행과 같은 formatter)
  const message = sub === undefined ? "missing subcommand" : `unknown argument "${argv.join(" ")}"`
  const formatter = options.errors === undefined ? undefined : await loadFormatter(dir, options.errors)
  return emitError(io, { body: { code: "INVALID_ARGUMENT", message }, text: `error: ${message}\n\n${usage}`, exitCode: EXIT.usage, json: false }, formatter)
}

/** 사람용 루트 help 뒤의 내장 명령 */
function builtinHelp(bin: string): string {
  return [
    "CLI commands:",
    ...table([
      ["mcp serve", `MCP server over stdio (${bin} mcp install for registration)`],
      ["mcp install", "Print MCP client registration commands"],
      ["--version", "Print the version"],
    ]).map((l) => `  ${l}`),
    "",
  ].join("\n")
}
