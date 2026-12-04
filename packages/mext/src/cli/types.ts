import { relative, resolve } from "node:path"
import { loadConfig, resolveCommandsDir, resolvePromptsDir, resolveResourcesDir, resolveRoutesDir, type MextConfig } from "../config.ts"
import { resolveApi } from "../http/config.ts"
import { assertHttpPaths } from "../http/paths.ts"
import { loadVersionFiles } from "../http/version.ts"
import { loadPromptSet, withPrompts } from "../prompt.ts"
import { loadResourceSet, withResources } from "../resource.ts"
import { loadRoutes } from "../route.ts"
import { loadRegistry } from "../scan.ts"
import { generateTypeFiles, projectTypeSources, TYPES_FILE, typesNeedRegistry } from "../typegen.ts"
import { table } from "./help.ts"
import type { CliIo } from "./io.ts"
import { EXIT, exitCodeOf, formatError } from "./output.ts"
import { devFeedback } from "../feedback.ts"

export const TYPES_PROG = "mext types"

/**
 * mext types [--out <path>] [--check] — 명령어 타입 생성 (specs/client.md §4).
 * 위치 = --out > mext.config.ts types > ./mext.gen.ts. types 설정이 없어도 동작한다.
 * --check = 쓰지 않고 비교, 다르거나 없으면 exit 1
 */
export async function typesCommand(argv: readonly string[], io: CliIo): Promise<number> {
  let out: string | undefined
  let check = false
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!
    if (tok === "--help" || tok === "-h") {
      io.stdout.write(typesHelp())
      return EXIT.ok
    }
    if (tok === "--check") {
      check = true
      continue
    }
    if (tok === "--out" || tok.startsWith("--out=")) {
      const value = tok === "--out" ? argv[++i] : tok.slice("--out=".length)
      if (value === undefined || value === "") return usage(io, "--out requires a path")
      out = value
      continue
    }
    return usage(io, tok.startsWith("-") ? `unknown flag ${tok}` : `unexpected argument "${tok}"`)
  }
  try {
    const config = await loadConfig(io.cwd)
    const commandsDir = resolveCommandsDir(io.cwd, config)
    // api · schemas = 명령어 모듈 import (버전별 표 · 스키마), 그 외 = 파일 트리만
    const sources = typesNeedRegistry(config) ? await loadSources(io.cwd, config, commandsDir) : {}
    const results = generateTypeFiles(io.cwd, config.types, commandsDir, sources, { ...(out !== undefined ? { out } : {}), fallback: TYPES_FILE, check })
    const stale: string[] = []
    for (const result of results) {
      const shown = relative(io.cwd, result.path) || result.path
      const n = `${result.commands} command${result.commands === 1 ? "" : "s"}`
      if (check && result.changed) stale.push(shown)
      else io.stdout.write(check ? `${shown} is up to date (${n})
` : `${result.changed ? "Wrote" : "Unchanged"} ${shown} (${n})
`)
    }
    if (stale.length > 0) {
      io.stderr.write(`error: ${stale.join(", ")} ${stale.length === 1 ? "is" : "are"} out of date. Run "${TYPES_PROG}" and commit the result.
`)
      return EXIT.error
    }
    return EXIT.ok
  } catch (error) {
    io.stderr.write(formatError(error, TYPES_PROG))
    return exitCodeOf(error)
  }
}

/** 서버와 같은 Registry (자원 · 프롬프트 포함 = 같은 manifestHash) · 경로 표 */
async function loadSources(cwd: string, config: MextConfig, commandsDir: string): Promise<Parameters<typeof generateTypeFiles>[3]> {
  const registry = withPrompts(
    withResources(await loadRegistry(commandsDir, devFeedback(config, cwd)), await loadResourceSet(resolveResourcesDir(cwd, config))),
    await loadPromptSet(resolvePromptsDir(cwd, config)),
  )
  const routes = await loadRoutes(resolveRoutesDir(cwd, config))
  const api = resolveApi(config.api)
  const versionFiles = await loadVersionFiles(resolve(cwd, api?.versionsDir ?? "versions"), registry, api)
  assertHttpPaths(registry, config.api, routes, versionFiles)
  return projectTypeSources({ cwd, config, registry, routes, versionFiles })
}

function usage(io: CliIo, message: string): number {
  io.stderr.write(`error: ${message}\nRun "${TYPES_PROG} --help" for usage.\n`)
  return EXIT.usage
}

export function typesHelp(): string {
  const lines = [
    'Generate command types for the typed client (createClient<Commands>() from "@obov/mext/client").',
    "",
    "Usage:",
    `  ${TYPES_PROG} [--out <path>] [--check]`,
    "",
    "The generated file maps each command ID to the types of its command module. Input and output types follow",
    "the command definitions; regenerate only after adding, removing or renaming a command file.",
    "",
    "Flags:",
    ...table([
      ["--out <path>", `Output file (default: mext.config.ts types, or ./${TYPES_FILE})`],
      ["--check", "Do not write; exit 1 when the file is missing or out of date (CI)"],
      ["-h, --help", "Show help"],
    ]).map((l) => `  ${l}`),
    "",
    'mext dev and mext build regenerate the files when mext.config.ts sets types (true, a path or { file, schemas }).',
    "With api (HTTP API versions) the file maps each version to its commands; types.schemas adds JSON Schemas for client runtime checks.",
  ]
  return `${lines.join("\n")}\n`
}
