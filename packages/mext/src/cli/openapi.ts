import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { loadConfig, resolveCommandsDir, resolveRoutesDir } from "../config.ts"
import { resolveApi } from "../http/config.ts"
import { openApiContext, openApiDocuments } from "../http/openapi.ts"
import { assertHttpPaths } from "../http/paths.ts"
import { loadVersionFiles } from "../http/version.ts"
import { loadRoutes } from "../route.ts"
import { loadRegistry } from "../scan.ts"
import { table } from "./help.ts"
import type { CliIo } from "./io.ts"
import { EXIT, exitCodeOf, formatError } from "./output.ts"
import { devFeedback } from "../feedback.ts"

export const OPENAPI_PROG = "mext openapi"

/**
 * mext openapi [--version <ver>] [--out <dir>] [--check] (specs/http.md §5). 소스 (commands/ · routes/ · mext.config.ts) 로 문서 생성.
 * --out 없음 = stdout (current 또는 --version), --out = <dir>/<ver>.json (활성 버전 전부 또는 --version),
 * --check = 쓰지 않고 비교 (다르거나 없으면 exit 1, --out 필요). api 없음 = 오류
 */
export async function openApiCommand(argv: readonly string[], io: CliIo): Promise<number> {
  let version: string | undefined
  let out: string | undefined
  let check = false
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!
    if (tok === "--help" || tok === "-h") {
      io.stdout.write(openApiHelp())
      return EXIT.ok
    }
    if (tok === "--check") {
      check = true
      continue
    }
    const flag = (["--version", "--out"] as const).find((f) => tok === f || tok.startsWith(`${f}=`))
    if (flag) {
      const value = tok === flag ? argv[++i] : tok.slice(flag.length + 1)
      if (value === undefined || value === "") return usage(io, `${flag} requires a value`)
      if (flag === "--version") version = value
      else out = value
      continue
    }
    return usage(io, tok.startsWith("-") ? `unknown flag ${tok}` : `unexpected argument "${tok}"`)
  }
  if (check && out === undefined) return usage(io, "--check requires --out <dir>")
  try {
    const config = await loadConfig(io.cwd)
    if (config.api === undefined) {
      io.stderr.write(`error: mext.config.ts has no api, so there is no HTTP API to describe. Add api (specs/http.md §2).\n`)
      return EXIT.error
    }
    const registry = await loadRegistry(resolveCommandsDir(io.cwd, config), devFeedback(config, io.cwd))
    const routes = await loadRoutes(resolveRoutesDir(io.cwd, config))
    const api = resolveApi(config.api)!
    const versionFiles = await loadVersionFiles(resolve(io.cwd, api.versionsDir), registry, api)
    const { table: paths } = assertHttpPaths(registry, config.api, routes, versionFiles)
    const documents = openApiDocuments(registry, api, paths!, openApiContext(io.cwd, config, api))
    if (version !== undefined && !documents.has(version)) {
      const active = [...documents.keys()].join(", ")
      io.stderr.write(`error: ${version} is not an active API version (active: ${active})\n`)
      return EXIT.usage
    }
    if (out === undefined) {
      io.stdout.write(documents.get(version ?? api.current)!.json)
      return EXIT.ok
    }
    const dir = resolve(io.cwd, out)
    const selected = [...documents.values()].filter((d) => version === undefined || d.version === version)
    const stale: string[] = []
    for (const doc of selected) {
      const file = join(dir, `${doc.version}.json`)
      const shown = relative(io.cwd, file) || file
      const same = existsSync(file) && readFileSync(file, "utf8") === doc.json
      if (check) {
        if (!same) stale.push(shown)
        continue
      }
      if (!same) {
        mkdirSync(dir, { recursive: true })
        writeFileSync(file, doc.json)
      }
      io.stdout.write(`${same ? "Unchanged" : "Wrote"} ${shown}\n`)
    }
    if (check) {
      if (stale.length > 0) {
        io.stderr.write(`error: out of date: ${stale.join(", ")}. Run "${OPENAPI_PROG} --out ${out}" and commit the result.\n`)
        return EXIT.error
      }
      io.stdout.write(`${selected.map((d) => `${d.version}.json`).join(", ")} up to date\n`)
    }
    return EXIT.ok
  } catch (error) {
    io.stderr.write(formatError(error, OPENAPI_PROG))
    return exitCodeOf(error)
  }
}

function usage(io: CliIo, message: string): number {
  io.stderr.write(`error: ${message}\nRun "${OPENAPI_PROG} --help" for usage.\n`)
  return EXIT.usage
}

export function openApiHelp(): string {
  const lines = [
    "Generate the OpenAPI 3.1 documents of the HTTP API (mext.config.ts api) from the source.",
    "",
    "Usage:",
    `  ${OPENAPI_PROG} [--version <ver>] [--out <dir>] [--check]`,
    "",
    "Without --out the document of the current version (or --version) goes to stdout.",
    "The server serves the same documents at {basePath}/<ver>/openapi.json and {basePath}/openapi.json.",
    "",
    "Flags:",
    ...table([
      ["--version <ver>", "One active version (default: current; with --out: every active version)"],
      ["--out <dir>", "Write <dir>/<ver>.json"],
      ["--check", "Do not write; exit 1 when a file in --out is missing or out of date (CI)"],
      ["-h, --help", "Show help"],
    ]).map((l) => `  ${l}`),
  ]
  return `${lines.join("\n")}\n`
}
