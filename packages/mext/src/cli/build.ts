import { relative, sep } from "node:path"
import { buildPlugin, buildProject, type BuildOptions, type BuildResult, type PluginBuildResult } from "../build.ts"
import { isPluginOnlyProject, loadConfig } from "../config.ts"
import type { BuildManifestCommand } from "../manifest.ts"
import { runtimeExec } from "../runtime.ts"
import { BUNDLES, TARGET_ALL, TargetUsageError, TARGETS } from "../targets/common.ts"
import { targetSummary } from "../targets/index.ts"
import { table } from "./help.ts"
import type { CliIo } from "./io.ts"
import { EXIT, exitCodeOf, formatError } from "./output.ts"

export const BUILD_PROG = "mext build"

/**
 * mext build: commands/ → .mext/. 경고 · 오류 = stderr, 성공 요약 · 명령어 표 = stdout.
 * 검증 오류는 MextBuildError 하나에 모아 한 번에 출력, exit 1
 */
export async function runBuild(argv: readonly string[], io: CliIo, options: Omit<BuildOptions, "cwd"> = {}): Promise<number> {
  const usage = (message: string): number => {
    io.stderr.write(`error: ${message}\nRun "${BUILD_PROG} --help" for usage.\n`)
    return EXIT.usage
  }
  let target: string | undefined
  let bundle: string | undefined
  let archive = false
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!
    if (tok === "--help" || tok === "-h") {
      io.stdout.write(buildHelp())
      return EXIT.ok
    }
    if (tok === "--target" || tok.startsWith("--target=")) {
      const value = tok === "--target" ? argv[++i] : tok.slice("--target=".length)
      if (value === undefined || value === "" || value.startsWith("-")) return usage(`--target needs a value (${[...TARGETS, TARGET_ALL].join(", ")})`)
      if (target !== undefined) return usage("--target given twice")
      target = value
      continue
    }
    if (tok === "--bundle" || tok.startsWith("--bundle=")) {
      const value = tok === "--bundle" ? argv[++i] : tok.slice("--bundle=".length)
      if (value === undefined || value === "" || value.startsWith("-")) return usage(`--bundle needs a value (${BUNDLES.join(", ")})`)
      if (bundle !== undefined) return usage("--bundle given twice")
      bundle = value
      continue
    }
    if (tok === "--archive") {
      archive = true
      continue
    }
    return usage(`unexpected argument "${tok}"`)
  }
  let result: BuildResult | PluginBuildResult
  try {
    // plugin 전용 프로젝트 (commands/ 없음, specs/extensions.md §5.3) = 묶음만
    const build = isPluginOnlyProject(io.cwd, await loadConfig(io.cwd)) ? buildPlugin : buildProject
    result = await build({
      ...options,
      cwd: io.cwd,
      ...(target !== undefined ? { target } : {}),
      ...(bundle !== undefined ? { bundle } : {}),
      ...(archive ? { archive } : {}),
    })
  } catch (error) {
    if (error instanceof TargetUsageError) return usage(error.message)
    io.stderr.write(formatError(error, BUILD_PROG))
    return exitCodeOf(error)
  }
  for (const w of result.warnings) io.stderr.write(`warning: ${w.message}\n`)
  io.stdout.write("manifest" in result ? formatBuildSummary(result, io.cwd) : formatPluginSummary(result, io.cwd))
  return EXIT.ok
}

/** plugin 전용 빌드 출력: 묶음 줄 + 다음 단계 안내만 (specs/extensions.md §5.3) */
export function formatPluginSummary(result: PluginBuildResult, cwd: string): string {
  return `${result.targets.map((target) => targetSummary(target, relative(cwd, target.dir).split(sep).join("/"))).join("\n")}\n`
}

/** 성공 요약 + 명령어 표 (ID · 안전성 · scopes), next build 의 route 표와 같은 역할 */
export function formatBuildSummary(result: BuildResult, cwd: string): string {
  const { manifest } = result
  const dir = relative(cwd, result.outDir) || "."
  const n = manifest.commands.length
  // UI 열 = ui 명령어가 있을 때만 (specs/apps.md §9). 없으면 지금 표 그대로
  const hasUi = manifest.commands.some((c) => c.ui !== undefined)
  // Policy 열 = 폴더 정책 (spec §4) 이 하나라도 적용됐을 때만. 값 = 정책 파일 (commands/ 기준, 루트부터)
  const hasPolicy = manifest.commands.some((c) => c.policies !== undefined)
  const lines = [
    `Built ${dir}/ (${n} command${n === 1 ? "" : "s"}, buildId ${manifest.buildId})`,
    "",
    // 명령어 0개 = 표 없음 (머리줄만 남는 표)
    ...(n > 0
      ? [
          ...table([
            ["Command", "Safety", "Scopes", ...(hasPolicy ? ["Policy"] : []), ...(hasUi ? ["UI"] : [])],
            ...manifest.commands.map((c) => [
              c.id,
              safetyOf(c),
              c.scopes.join(", ") || "-",
              ...(hasPolicy ? [policyOf(c.policies)] : []),
              ...(hasUi ? [uiOf(c)] : []),
            ]),
          ]).map((l) => `  ${l}`),
          "",
        ]
      : []),
    ...(manifest.routes?.length
      ? [
          ...table([
            ["Route", "Methods", "Auth", "Origin", "Body"],
            ...manifest.routes.map((r) => [
              r.path,
              r.methods.join(" · "),
              r.auth === "optional" ? "optional" : r.auth === true ? "yes" : "-",
              r.origin === true ? "yes" : "-",
              typeof r.maxBodyBytes === "number" ? formatBytes(r.maxBodyBytes) : "-",
            ]),
          ]).map((l) => `  ${l}`),
          "",
        ]
      : []),
    `Start: ${runtimeExec} ${dir}/server.js [--stdio]`,
    `MCP server: ${result.server.name}@${result.server.version}`,
  ]
  const cli = result.cli
  if (cli) {
    const kb = (cli.size / 1024).toFixed(1)
    lines.push(
      `Customer CLI: ${dir}/cli/ (${cli.packageName}@${cli.version}, bin ${cli.bin}, ${cli.form}, ${kb} KB). Publish: npm publish ${dir}/cli`,
    )
  }
  const local = result.localBin
  if (local) lines.push(`Local bin: ${dir}/bin.js (bin ${local.bin}@${local.version}). Run: ${local.bin} help (after npm link · npm install -g)`)
  if (result.types !== undefined) lines.push(`Types: ${relative(cwd, result.types) || result.types} (createClient<Commands>() from "@obov/mext/client")`)
  for (const target of result.targets ?? []) lines.push(targetSummary(target, relative(cwd, target.dir).split(sep).join("/")))
  return `${lines.join("\n")}\n`
}

/** 정책 모듈 (commands/admin/_policy.js) → 정책 파일 (admin/_policy.ts). 없음 = "-" */
function policyOf(policies: readonly string[] | undefined): string {
  if (policies === undefined || policies.length === 0) return "-"
  return policies.map((m) => m.replace(/^commands\//, "").replace(/\.js$/, ".ts")).join(", ")
}

/** readOnly · destructive · confirm (조건식 = confirm?). 아무것도 없으면 write */
function safetyOf(c: BuildManifestCommand): string {
  const flags = [
    ...(c.readOnly ? ["readOnly"] : []),
    ...(c.destructive ? ["destructive"] : []),
    ...(c.requiresConfirmation ? ["confirm"] : c.needsApproval !== undefined ? ["confirm?"] : []),
  ]
  return flags.length === 0 ? "write" : flags.join(" · ")
}

/** 화면 (view) · visibility (model · app). ui 없음 = "-" */
function uiOf(c: BuildManifestCommand): string {
  if (c.ui === undefined) return "-"
  const visibility = c.ui.visibility ?? ["model", "app"]
  return [...(c.ui.uri !== undefined ? ["view"] : []), ...visibility].join(" · ")
}

export function buildHelp(): string {
  const lines = [
    "Build commands/ into .mext/ for production (mext start · node .mext/server.js).",
    "",
    "Usage:",
    `  ${BUILD_PROG} [--target openai [--bundle upload [--archive] | --bundle portal [--archive] | --bundle local] | --target claude | --target registry | --target all]`,
    "",
    "Options:",
    ...table([
      ["--target openai", "also write a client plugin bundle to .mext/targets/openai/ (needs plugin in mext.config.ts)"],
      ["--bundle upload", "bundle for ChatGPT > Plugins > Upload plugin: .app.json, no mcp.json (.mext/targets/openai-upload/)"],
      ["--bundle portal", "bundle for the ChatGPT public directory (https://platform.openai.com/plugins, Skills only): no .app.json, no mcp.json, submission limits checked (.mext/targets/openai-portal/)"],
      ["--archive", "with --bundle upload or portal: also write .mext/targets/openai-<bundle>.zip"],
      ["--bundle local", "bundle for a personal marketplace (ChatGPT Desktop): mcp.json, no .app.json, name <name>-local (.mext/targets/openai-local/)"],
      ["--target claude", "write a Claude plugin (Chat · Cowork · Code) to .mext/targets/claude/ (needs plugin in mext.config.ts)"],
      ["--target registry", "write server.json for the official MCP Registry to .mext/targets/registry/ (plugin metadata only; you publish it with mcp-publisher)"],
      ["--target all", "write both openai and claude bundles (not registry)"],
    ]).map((l) => `  ${l}`),
    "",
    "Output (.mext/):",
    ...table([
      ["manifest.json", "schemaVersion · mextVersion · buildId · manifestHash · namespaces · commands · resources · prompts · routes (+ module · auth · origin · maxBodyBytes)"],
      ["server.js", "node .mext/server.js [--stdio]. PORT · HOST environment variables"],
      ["handler.js", "export default { fetch(request) } (Web Request → Response)"],
      ["config.js", "mext.config.ts bundle (when present)"],
      ["instrumentation.js", "instrumentation.ts bundle (when present)"],
      ["commands/**/*.js", "one module per command"],
      ["resources/**/*.js", "one module per MCP resource (resources/, when present)"],
      ["prompts/**/*.js", "one module per MCP prompt (prompts/, when present)"],
      ["routes/**/*.js", "one module per HTTP route (routes/, when present)"],
      ["chunks/", "shared code"],
      ["cli/", "customer CLI npm package (when mext.config.ts has cli): package.json · bin.js · README.md"],
      ["bin.js", "local bin (cli.local: true, instead of cli/). package.json bin points here"],
      ["cli-errors.js", "cli.errors bundle for the local bin"],
      ["targets/openai/", "Agent Plugins bundle (--target openai): plugin.json · mcp.json · skills/ · .app.json · assets"],
      ["targets/openai-upload/", "--bundle upload (+ openai-upload.zip with --archive)"],
      ["targets/openai-portal/", "--bundle portal (+ openai-portal.zip with --archive)"],
      ["targets/openai-local/", "--bundle local (+ openai-local.marketplace.json for ~/.agents/plugins/marketplace.json)"],
      ["targets/claude/", "Claude plugin (--target claude): .claude-plugin/plugin.json · .mcp.json · skills/ · .claude-plugin/marketplace.json · assets"],
      ["targets/registry/", "MCP Registry entry (--target registry): server.json"],
    ]).map((l) => `  ${l}`),
    "",
    "Requires rolldown (npm install --save-dev rolldown). Package imports stay external.",
    "Without commands/ (skills/ and plugin only): --target writes the plugin bundles only (no server files, no rolldown).",
    "All validation errors are reported at once (exit 1).",
  ]
  return `${lines.join("\n")}\n`
}

/** 본문 상한 표시: 1 KiB · 1 MiB 단위로 나누어 떨어지면 그 단위, 아니면 바이트 */
function formatBytes(bytes: number): string {
  if (bytes % (1024 * 1024) === 0) return `${bytes / 1024 / 1024} MiB`
  if (bytes % 1024 === 0) return `${bytes / 1024} KiB`
  return `${bytes} B`
}
