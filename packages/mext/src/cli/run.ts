import { auditHidden, startAudit } from "../audit.ts"
import { createApp, loadCliErrorFormatter, loadConfig, localPublicUrl, mcpServerExtensions, resolveCommandsDir, resolveLocalPrincipal, startApp, type MextConfig } from "../config.ts"
import { surfaceOf } from "../caller.ts"
import { AbortReason, isAbortReason, MextError } from "../errors.ts"
import { exposedRegistry, hasExposure } from "../expose.ts"
import { deprecationWarning } from "../http/definition.ts"
import { isSegment } from "../ids.ts"
import { loadProjectInstrumentation, type Instrumentation } from "../instrumentation.ts"
import { authorize, findCommand, invoke, type AskHandler } from "../invoke.ts"
import type { ToolExposure } from "../mcp/dispatch.ts"
import { help } from "../mcp/help.ts"
import { loadCommand, resolveCommand, type RegisteredCommand, type Registry } from "../registry.ts"
import { loadRegistry } from "../scan.ts"
import { createSettingsRuntime, type SettingsValues } from "../settings.ts"
import type { Principal } from "../principal.ts"
import { analyzeInput, assertCliConvertible, coerceValue, defineCliSpec, parseArgs } from "./args.ts"
import { askUrl } from "./ask-url.ts"
import { cliPath, renderHelp } from "./help.ts"
import { createLineReader, readAll, resolveIo, type CliIo, type LineReader } from "./io.ts"
import {
  CliInterrupted,
  emitError,
  EXIT,
  errorJson,
  exitCodeOf,
  formatError,
  formatJson,
  formatProgress,
  formatResult,
  type CliErrorFormatter,
} from "./output.ts"
import { remoteTarget, runRemoteCommand } from "./remote.ts"
import { saveContent } from "./media.ts"

export const RUN_PROG = "mext run"

/** 로컬 실행에 필요한 것: 계측 · 설정 · Registry (+ cli.errors formatter) */
export interface LocalRunLoaded {
  /** 없음 = 계측 없음 */
  instrumentation?: Instrumentation
  /** 없음 = {} (localPrincipal · app · audit · approval 기본) */
  config?: MextConfig
  registry: Registry
}

/**
 * 로컬 실행 코어의 입력. mext run = 소스 (commands/ · mext.config.ts), 로컬 bin = .mext/ 빌드 (start.ts runLocalBin),
 * 코드로 조립한 CLI = 도입 프로젝트 (spec §5 코드로 CLI 조립)
 */
export interface LocalRunSource {
  /** help · 오류 안내의 명령 이름 ("mext run" · "<bin>") */
  prog: string
  /** 루트 help 뒤에 붙일 텍스트 (로컬 bin 내장 명령) */
  footer?: string
  /** instrumentation register → 설정 → formatter (setFormatter 로 즉시 전달, 이후 오류에 적용) → Registry */
  load(setFormatter: (formatter: CliErrorFormatter | undefined) => void): Promise<LocalRunLoaded>
}

/** mext run 의 소스: 도입 프로젝트 (cwd) 의 instrumentation.ts · mext.config.ts · cli.errors · commands/ */
export function projectSource(cwd: string): LocalRunSource {
  return {
    prog: RUN_PROG,
    async load(setFormatter) {
      // instrumentation.ts register() = 설정 · 명령어 모듈 import 전 (프로세스당 1회)
      const instrumentation = await loadProjectInstrumentation(cwd)
      const config = await loadConfig(cwd)
      setFormatter(await loadCliErrorFormatter(cwd, config))
      const registry = await loadRegistry(resolveCommandsDir(cwd, config), config)
      assertCliConvertible(registry)
      return { instrumentation, config, registry }
    },
  }
}

/**
 * mext run <ns> <cmd> [flags] — 로컬 실행 (ctx.principal.kind = local, mext.config.ts 의 localPrincipal 로 변경 가능).
 * mext run help [target] · mext run [<ns> [<cmd>]] --help · --json · --yes.
 * --url <url> (또는 MEXT_URL) = 원격 실행 (cli/remote.ts)
 */
export async function runCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const remote = remoteTarget(argv, io.env)
  if (remote) return runRemoteCommand(remote, io)
  return runLocalCommand(argv, io, projectSource(io.cwd))
}

/**
 * 로컬 실행 코어 (mext run · 로컬 bin · 코드로 조립한 CLI 공통). argv = 명령 경로 · 플래그 (help [target] 포함).
 * io 의 없는 항목 = process. 반환 = exit code (프로세스 종료 · SIGINT 연결은 호출자)
 */
export async function runLocalCommand(argv: readonly string[], partialIo: Partial<CliIo>, source: LocalRunSource): Promise<number> {
  const io = resolveIo(partialIo)
  const prog = source.prog
  const lead = { json: false, yes: false, help: false }
  let i = 0
  for (; i < argv.length; i++) {
    const tok = argv[i]!
    if (!tok.startsWith("-") || tok === "-") break
    if (tok === "--json") lead.json = true
    else if (tok === "--yes") lead.yes = true
    else if (tok === "--help" || tok === "-h") lead.help = true
    else {
      return report(usageError(`unknown flag ${tok} before the command`), io, prog, argv.includes("--json"))
    }
  }
  const rest = argv.slice(i)
  const beforeDashDash = rest.indexOf("--") < 0 ? rest : rest.slice(0, rest.indexOf("--"))
  const json = lead.json || beforeDashDash.includes("--json")

  const lines = createLineReader(io)
  let formatter: CliErrorFormatter | undefined
  try {
    const loaded = await source.load((f) => (formatter = f))
    const { instrumentation, config = {} } = loaded
    // expose (§4): 로컬 주체의 표면 (기본 cli) 에서 숨긴 명령어 = 없는 명령어 (help · 경로 해석 · suggested).
    // expose 가 없으면 주체를 미리 만들지 않는다 (help 경로가 localPrincipal 을 부르지 않던 동작 유지)
    let principal = hasExposure(loaded.registry) ? await resolveLocalPrincipal(config, "cli") : undefined
    const registry = principal ? exposedRegistry(loaded.registry, surfaceOf(principal, "local")) : loaded.registry

    // mext run help [target...]
    if (rest[0] === "help") {
      const targetTokens = rest.slice(1).filter((t) => !t.startsWith("-"))
      const { id, consumed } = resolvePath(registry, targetTokens)
      if (consumed < targetTokens.length) throw unknownAt(registry, id, targetTokens.slice(consumed))
      await prepareCliSpec(resolveCommand(registry, id))
      return printHelp(registry, id, io, prog, json, config.tools, source.footer)
    }

    const help = lead.help || beforeDashDash.includes("--help") || beforeDashDash.includes("-h")
    // 숨긴 명령어의 호출 시도 기록 (audit.includeHidden, §11.1): 전체 Registry 에서는 명령어인 경로. help 는 호출이 아니다.
    // 응답 = 아래의 UNKNOWN_COMMAND 그대로. 프로세스가 곧 끝나므로 전달을 기다린다
    if (principal && registry !== loaded.registry && config.audit?.includeHidden === true && !help) {
      const target = resolveCommand(loaded.registry, resolvePath(loaded.registry, rest).id)
      if (target && !registry.commands.has(target.id)) await auditHidden(target, { audit: config.audit, principal, transport: "local" })
    }

    const { id, consumed } = resolvePath(registry, rest)
    const entry = id === "" ? undefined : resolveCommand(registry, id)
    const next = rest[consumed]
    const acceptsPositional = entry !== undefined && entry.command.positional.length > 0
    if (registry.namespaces.has(id) && next !== undefined && !next.startsWith("-") && !acceptsPositional) {
      throw unknownAt(registry, id, rest.slice(consumed))
    }
    if (entry === undefined && next !== undefined && !next.startsWith("-")) {
      throw unknownAt(registry, id, rest.slice(consumed))
    }

    await prepareCliSpec(entry)
    if (help) return printHelp(registry, id, io, prog, json, config.tools, source.footer)

    if (!entry) {
      // 네임스페이스 (루트 포함) 만 지정 = 명령어 없음
      const error = new MextError(
        "UNKNOWN_COMMAND",
        id === "" ? "No command given." : `"${cliPath(id)}" is a namespace. Specify a command.`,
        { command: id, suggested: [], usage: id === "" ? "help" : `help ${id}` },
      )
      if (json) return report(error, io, prog, true, formatter)
      const text = `${formatError(error, prog)}\n${helpText(registry, id, prog, source.footer)}`
      return emitError(io, { body: errorJson(error), text, exitCode: EXIT.usage, json: false }, formatter)
    }

    principal ??= await resolveLocalPrincipal(config, "cli")
    try {
      authorize(entry, principal) // 권한 → 입력 검증 순서 (invoke 와 같음)
    } catch (error) {
      // invoke 전 거부도 감사 1건 (§11.1)
      await startAudit(entry, { principal, transport: "local", ...(config.audit ? { audit: config.audit } : {}) })?.finish({ error }, false)
      throw error
    }
    const parsed = await parseArgs(entry, rest.slice(consumed), { readStdin: () => readAll(io.stdin) })
    // deprecated (specs/http.md §6.2) = stderr 1줄. 출력 · exit code 불변
    if (entry.command.deprecated !== undefined) io.stderr.write(deprecationWarning(entry.id, entry.command.deprecated))
    const yes = lead.yes || parsed.yes
    // onStart (§10) = 핸들러 전 (실패 = 실행 오류). onClose = 핸들러 뒤 (성공 · 실패 · Ctrl-C), 반환 전
    const started = await startApp(config, "local", (error) => void io.stderr.write(`${prog}: ${error instanceof Error ? error.message : String(error)}\n`))
    const app = await createApp({ ...(started.app ? { app: started.app } : {}) })

    const controller = new AbortController()
    const onAbort = (): void => controller.abort(isAbortReason(io.signal?.reason) ? io.signal?.reason : new AbortReason("cancelled", "Interrupted."))
    if (io.signal?.aborted) onAbort()
    io.signal?.addEventListener("abort", onAbort, { once: true })
    try {
      const result = await invoke(registry, entry.id, parsed.input, {
        principal,
        signal: controller.signal,
        progress: (update) => io.stderr.write(formatProgress(update)),
        ask: askHandler(io, lines, yes, json, controller.signal),
        app,
        ...localSettings(config, principal),
        ...localPublicUrl(config),
        ...(instrumentation ? { instrumentation } : {}),
        transport: "local",
        ...(config.audit ? { audit: config.audit } : {}),
        ...(config.events ? { events: config.events } : {}),
        ...(config.approval ? { approval: config.approval } : {}),
        ...(config.state ? { state: config.state } : {}),
      })
      if (controller.signal.aborted) throw new CliInterrupted()
      io.stdout.write(json ? formatJson(result.value) : formatResult(result.value))
      // 결과 콘텐츠 (spec §4) = 파일 저장 + stderr 줄. 폴더 = <BIN>_MEDIA_DIR (mext run = MEXT_MEDIA_DIR)
      if (result.content) {
        saveContent(result.content, { command: entry.id, bin: source.prog.split(" ")[0]!, env: io.env, cwd: io.cwd, stderr: io.stderr })
      }
      return EXIT.ok
    } catch (error) {
      if (controller.signal.aborted) throw new CliInterrupted()
      throw error
    } finally {
      io.signal?.removeEventListener("abort", onAbort)
      await started.close()
    }
  } catch (error) {
    return report(error, io, prog, json, formatter)
  } finally {
    lines.close()
  }
}

/**
 * lazy Registry (로컬 bin 의 .mext/) 명령어 = 모듈 로드 후 Zod 입력 분석으로 CLI 필드 지정 (mext run 과 같은 파서).
 * 대상 명령어 하나만 로드. eager Registry (mext run) = 그대로
 */
/** ctx.settings (specs/extensions.md §3.3): config.state 의 그 주체 저장값. 선언 · state 없음 = 옵션 없음 ({}) */
function localSettings(config: MextConfig, principal: Principal): { settings?: () => Promise<SettingsValues> } {
  const declaration = mcpServerExtensions(config)?.settings
  if (declaration === undefined || config.state === undefined) return {}
  const runtime = createSettingsRuntime(declaration, config.state)
  return { settings: () => runtime.read(principal) }
}

async function prepareCliSpec(entry: RegisteredCommand | undefined): Promise<void> {
  if (!entry?.load) return
  const command = await loadCommand(entry)
  defineCliSpec(entry, analyzeInput(command.input, entry.inputSchema, entry.command.positional).spec)
}

/** 앞쪽 경로 토큰 → 가장 긴 네임스페이스 · 명령어 (별칭 포함) ID */
export function resolvePath(registry: Registry, tokens: readonly string[]): { id: string; consumed: number } {
  let id = ""
  let consumed = 0
  for (const tok of tokens) {
    if (!isSegment(tok)) break
    const candidate = id === "" ? tok : `${id}.${tok}`
    if (!registry.namespaces.has(candidate) && !resolveCommand(registry, candidate)) break
    id = candidate
    consumed++
  }
  return { id, consumed }
}

/** 해석되지 않은 경로 토큰 → UNKNOWN_COMMAND (suggested · usage) */
function unknownAt(registry: Registry, id: string, tail: readonly string[]): MextError {
  const segs: string[] = []
  for (const t of tail) {
    if (t.startsWith("-") || (segs.length > 0 && !isSegment(t))) break
    segs.push(t)
    if (!isSegment(t)) break
  }
  const unknown = [id, ...segs].filter((s) => s !== "").join(".")
  try {
    findCommand(registry, unknown)
  } catch (error) {
    if (error instanceof MextError) return error
    throw error
  }
  return new MextError("UNKNOWN_COMMAND", `Unknown command "${unknown}".`, { command: unknown, suggested: [], usage: "help" })
}

/** --help --json = MCP help 의 structuredContent 와 같은 데이터 (mext mcp 의 tools 노출 기준) */
function printHelp(
  registry: Registry,
  id: string,
  io: CliIo,
  prog: string,
  json: boolean,
  tools: ToolExposure | undefined,
  footer: string | undefined,
): number {
  const toolFor = tools === "split" ? (e: RegisteredCommand) => (e.command.readOnly ? "query" : "mutate") : undefined
  io.stdout.write(json ? formatJson(help(registry, id, toolFor ? { toolFor } : {})) : helpText(registry, id, prog, footer))
  return EXIT.ok
}

/** 사람용 help. 루트면 footer 를 붙인다 */
function helpText(registry: Registry, id: string, prog: string, footer: string | undefined): string {
  const text = renderHelp(registry, id, { prog })
  return id === "" && footer ? `${text}\n${footer}` : text
}

function report(error: unknown, io: CliIo, prog: string, json: boolean, formatter?: CliErrorFormatter): number {
  return emitError(io, { body: errorJson(error), text: formatError(error, prog), exitCode: exitCodeOf(error), json }, formatter)
}

function usageError(message: string): MextError<"INVALID_ARGUMENT"> {
  return new MextError("INVALID_ARGUMENT", message, {
    command: "",
    missing_fields: [],
    issues: [{ path: "", code: "unknown_flag", message }],
    expected_schema: {},
    examples: [],
  })
}


/**
 * ctx.ask. --yes = confirm 승인. TTY 없음 = 즉시 INPUT_UNAVAILABLE.
 * TTY = stderr 프롬프트 + stdin 한 줄 (confirm = y/yes, input = 필드별 입력을 스키마 모양으로 변환).
 * url = askUrl (--yes 미적용, --json = INPUT_UNAVAILABLE)
 */
function askHandler(io: CliIo, lines: LineReader, yes: boolean, json: boolean, signal: AbortSignal): AskHandler {
  return async (request) => {
    if (request.kind === "url") return askUrl(io, lines, request, { json, signal })
    if (request.kind === "confirm" && yes) return true
    if (!io.isTTY) {
      const hint = request.kind === "confirm" ? " Pass --yes to approve." : " Run it in an interactive terminal."
      throw new MextError(
        "INPUT_UNAVAILABLE",
        `${request.command} asked "${request.message}", but stdin is not a terminal.${hint}`,
        { command: request.command },
      )
    }
    if (request.kind === "confirm") {
      const answer = await lines.question(`${request.message} [y/N] `, signal)
      if (signal.aborted) throw new CliInterrupted()
      return /^y(es)?$/i.test((answer ?? "").trim())
    }
    io.stderr.write(`${request.message}\n`)
    const { spec } = analyzeInput(request.schema, request.requestedSchema)
    const out: Record<string, unknown> = {}
    for (const f of spec.fields) {
      const answer = await lines.question(`  ${f.key}${f.required ? "" : " (optional)"}: `, signal)
      if (signal.aborted) throw new CliInterrupted()
      if (answer === undefined || answer === "") continue
      if (f.kind.type === "array") {
        const kind = f.kind
        out[f.key] = answer.split(",").map((s) => {
          const r = coerceValue(kind, s.trim())
          return r.ok ? r.value : s
        })
        continue
      }
      const r = coerceValue(f.kind, answer)
      out[f.key] = r.ok ? r.value : answer
    }
    return out
  }
}
