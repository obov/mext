import { relative } from "node:path"
import { loadConfig, resolveCommandsDir } from "../config.ts"
import { resolveTypesPath, TYPES_FILE, writeTypes } from "../typegen.ts"
import { table } from "./help.ts"
import type { CliIo } from "./io.ts"
import { EXIT, exitCodeOf, formatError } from "./output.ts"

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
    const path = resolveTypesPath(io.cwd, config.types, out, TYPES_FILE)!
    const result = writeTypes(resolveCommandsDir(io.cwd, config), path, { check })
    const shown = relative(io.cwd, result.path) || result.path
    const n = `${result.commands} command${result.commands === 1 ? "" : "s"}`
    if (check && result.changed) {
      io.stderr.write(`error: ${shown} is out of date. Run "${TYPES_PROG}" and commit the result.\n`)
      return EXIT.error
    }
    io.stdout.write(check ? `${shown} is up to date (${n})\n` : `${result.changed ? "Wrote" : "Unchanged"} ${shown} (${n})\n`)
    return EXIT.ok
  } catch (error) {
    io.stderr.write(formatError(error, TYPES_PROG))
    return exitCodeOf(error)
  }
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
    'mext dev and mext build regenerate the file when mext.config.ts sets types (true or a path).',
  ]
  return `${lines.join("\n")}\n`
}
