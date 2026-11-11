import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { RolldownModule, RolldownOutputItem } from "./build.ts"
import { clientManifest } from "./client/manifest.ts"
import type { CustomerCliConfig } from "./client/main.ts"
import { CLI_BUILTIN_COMMANDS, LOCAL_BIN_BUILTIN_COMMANDS, type CliConfig } from "./config.ts"
import { MextBuildError, type BuildIssue } from "./errors.ts"
import type { BuildManifest } from "./manifest.ts"
import type { Registry } from "./registry.ts"
import { BUN_ENGINE } from "./runtime.ts"
import { envPrefix } from "./remote/credentials.ts"

/**
 * 고객 CLI 패키지 (.mext/cli/, §5). mext build 가 config.cli 가 있을 때 호출.
 * bin.js = client/main.ts (고객 CLI 런타임) + 인라인 설정 (CustomerCliConfig) 의 rolldown 단일 번들. 외부 = Node 내장만
 * (의존성 전부 번들 → package.json dependencies 없음). 런타임은 Zod · MCP 서버 SDK · 핸들러 · 스캔 · 빌드 코드를 import 하지 않는다
 */

/** .mext/ 아래 고객 CLI 폴더 */
export const CLI_DIR = "cli"
export const CLI_BIN_FILE = "bin.js"
/** 고객 CLI package.json engines.node (번들 target node22, 타입 제거 불필요) */
export const CLI_NODE_ENGINE = ">=22"

/** 고객 CLI 런타임 엔트리 (src = .ts, dist = .js: 이 파일과 같은 확장자) */
const RUNTIME_ENTRY = fileURLToPath(new URL(`./client/main${import.meta.url.slice(import.meta.url.lastIndexOf("."))}`, import.meta.url))
const ENTRY_ID = "\0mext-customer-cli"

export interface CustomerCliBuild {
  /** 절대 경로 (.mext/cli) */
  dir: string
  bin: string
  packageName: string
  version: string
  form: "bundled" | "universal"
  /** .mext/cli 기준 생성 파일 (정렬) */
  files: string[]
  /** bin.js 바이트 */
  size: number
}

/** cli 설정이 있을 때 루트 세그먼트가 고객 CLI 내장 명령 (login · logout · mcp, 로컬 bin = help · mcp) 과 겹치면 RESERVED_ID */
export function customerCliIssues(cli: CliConfig | undefined, registry: Registry): BuildIssue[] {
  if (!cli) return []
  const builtins = cli.local === true ? LOCAL_BIN_BUILTIN_COMMANDS : CLI_BUILTIN_COMMANDS
  // 루트 별칭은 Registry 가 금지하므로 루트 명령어 · 네임스페이스만 본다
  const root = registry.namespaces.get("")
  const ids = new Set([...(root?.commands ?? []), ...(root?.namespaces ?? [])])
  return [...ids]
    .filter((id) => builtins.includes(id))
    .sort()
    .map((id) => {
      const file = registry.commands.get(id)?.file
      return {
        code: "RESERVED_ID",
        message: `"${id}" is a built-in command of the customer CLI (${cli.bin} ${id}). Rename it or remove cli from mext.config.ts`,
        id,
        ...(file !== undefined ? { file } : {}),
      }
    })
}

export interface BuildCustomerCliOptions {
  rolldown: RolldownModule
  /** 도입 프로젝트 루트 (package.json version) */
  cwd: string
  /** .mext/ 절대 경로 */
  outDir: string
  cli: CliConfig
  /** 고객 CLI 에 내장할 manifest · manifestHash. expose 사용 시 = mcp 표면에서 보이는 명령어 기준 (§4) */
  manifest: BuildManifest
}

export async function buildCustomerCli(options: BuildCustomerCliOptions): Promise<CustomerCliBuild> {
  const { cli, manifest } = options
  if (cli.url === undefined) throw new Error("mext build: customer CLI requires cli.url")
  const url = cli.url
  const dir = join(options.outDir, CLI_DIR)
  mkdirSync(dir, { recursive: true })
  const version = cli.version ?? projectVersion(options.cwd) ?? "0.0.0"
  const packageName = cli.packageName ?? cli.bin
  const bundled = cli.manifest !== false
  const config: CustomerCliConfig = {
    bin: cli.bin,
    url,
    version,
    packageName,
    mextVersion: manifest.mextVersion,
    manifestHash: manifest.manifestHash,
    ...(bundled ? { manifest: clientManifest(manifest) } : {}),
  }
  const errorsFile = cli.errors === undefined ? undefined : resolve(options.cwd, cli.errors)
  if (errorsFile !== undefined && !existsSync(errorsFile)) {
    throw new MextBuildError([{ code: "INVALID_CONFIG", message: `cli.errors file not found: ${cli.errors}` }])
  }
  const entry = [
    `import { main } from ${JSON.stringify(RUNTIME_ENTRY)}`,
    ...(errorsFile !== undefined ? [`import formatError from ${JSON.stringify(errorsFile)}`] : []),
    "",
    errorsFile !== undefined
      ? `await main(${JSON.stringify(config)}, { formatError })`
      : `await main(${JSON.stringify(config)})`,
    "",
  ].join("\n")

  let output: readonly RolldownOutputItem[]
  try {
    ;({ output } = await options.rolldown.build({
      cwd: options.cwd,
      input: { bin: ENTRY_ID },
      platform: "node",
      external: (id: string): boolean => id.startsWith("node:") || isBuiltin(id),
      plugins: [
        {
          name: "mext-customer-cli",
          resolveId: (id: string) => (id === ENTRY_ID ? ENTRY_ID : null),
          load: (id: string) => (id === ENTRY_ID ? entry : null),
        },
      ],
      transform: { target: "node22" },
      logLevel: "warn",
      output: {
        dir,
        format: "esm",
        entryFileNames: CLI_BIN_FILE,
        banner: "#!/usr/bin/env node",
        codeSplitting: false,
        sourcemap: false,
      },
    }))
  } catch (error) {
    throw new MextBuildError([
      { code: "BUNDLE_FAILED", message: `customer CLI: ${error instanceof Error ? error.message : String(error)}` },
    ])
  }
  const emitted = output.map((o) => o.fileName)
  if (emitted.length !== 1 || emitted[0] !== CLI_BIN_FILE) {
    throw new Error(`mext build: customer CLI bundle must be a single ${CLI_BIN_FILE} (got ${emitted.join(", ")})`)
  }
  const binPath = join(dir, CLI_BIN_FILE)
  chmodSync(binPath, 0o755)

  const pkg = {
    name: packageName,
    version,
    description: `Command-line client for ${url}`,
    type: "module",
    bin: { [cli.bin]: `./${CLI_BIN_FILE}` },
    files: [CLI_BIN_FILE],
    engines: { node: CLI_NODE_ENGINE, bun: BUN_ENGINE },
  }
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`)
  writeFileSync(join(dir, "README.md"), readme(cli.bin, url, packageName))

  return {
    dir,
    bin: cli.bin,
    packageName,
    version,
    form: bundled ? "bundled" : "universal",
    files: [CLI_BIN_FILE, "README.md", "package.json"],
    size: statSync(binPath).size,
  }
}

export function projectVersion(cwd: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { version?: unknown }
    return typeof pkg.version === "string" && pkg.version !== "" ? pkg.version : undefined
  } catch {
    return undefined
  }
}

function readme(bin: string, url: string, packageName: string): string {
  const prefix = envPrefix(bin)
  return [
    `# ${packageName}`,
    "",
    `Command-line client for ${url}. Generated by mext build.`,
    "",
    "```sh",
    `npm install -g ${packageName}`,
    `${bin} login                 # log in (browser, device code, or --with-token)`,
    `${bin} help                  # commands`,
    `${bin} <namespace> <command> --help`,
    `${bin} mcp install           # MCP client registration commands`,
    `${bin} logout`,
    "```",
    "",
    "Environment:",
    "",
    `- \`${prefix}_TOKEN\`: API token (used instead of the stored login)`,
    `- \`${prefix}_URL\`: server URL (default: ${url})`,
    `- \`${prefix}_NO_KEYRING=1\`: store the token in \`~/.config/${bin}/credentials.json\` instead of the OS keychain`,
    `- \`${prefix}_CACHE_DIR\`: server schema cache folder (default: \`\${XDG_CACHE_HOME:-~/.cache}/${bin}\`)`,
    "",
    "Exit codes: 0 success · 1 error · 2 invalid arguments or unknown command · 77 authentication or permission · 130 interrupted.",
    "",
  ].join("\n")
}
