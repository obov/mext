import { fork, type ChildProcess } from "node:child_process"
import { existsSync, realpathSync, watch, type FSWatcher } from "node:fs"
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path"
import { Writable } from "node:stream"
import { fileURLToPath } from "node:url"
import {
  APP_CLOSE_TIMEOUT_MS,
  CONFIG_FILE,
  isPluginOnlyProject,
  loadConfig,
  PLUGIN_ONLY_MESSAGE,
  mcpStdioDeclarations,
  projectVersion,
  resolveCommandsDir,
  resolveLocalPrincipal,
  resolvePromptsDir,
  resolveResourcesDir,
  startApp,
} from "../config.ts"
import { DEFAULT_HOST, DEFAULT_PORT, MCP_PATH } from "../mcp/constants.ts"
import { loadProjectInstrumentation } from "../instrumentation.ts"
import { redirectStdout, serveMcpStdio } from "../mcp/stdio.ts"
import { loadPromptSet, withPrompts } from "../prompt.ts"
import { loadResourceSet, withResources } from "../resource.ts"
import { loadRegistry } from "../scan.ts"
import { requireRolldown } from "../build.ts"
import { assertFeatureProject } from "../features.ts"
import { assertUiProject, uiProjectOptions, withViews } from "../ui.ts"
import { sourceUiViews } from "../ui-bundle.ts"
import { createDevAuditHub, newAuditToken, type DevAuditHub } from "./dev-audit.ts"
import { createDevEventsHub, type DevEventsHub } from "./dev-events.ts"
import { acquireDevLock, releaseDevLock, updateDevLock, type DevLock } from "./dev-lock.ts"
import type { DevChildMessage, DevParentMessage } from "./dev-server.ts"
import { table } from "./help.ts"
import type { CliIo, CliWriter } from "./io.ts"
import { EXIT, exitCodeOf, formatError } from "./output.ts"
import { devFeedback, feedbackViewCapture } from "../feedback.ts"

export const DEV_PROG = "mext dev"

/** 감시 대상 프로젝트 루트 파일 (commandsDir/** 와 함께) */
export const DEV_WATCHED_ROOT_FILES: readonly string[] = [CONFIG_FILE, "instrumentation.ts"]

/** 파일 변경 → 재시작 debounce (ms) */
export const DEV_DEBOUNCE_MS = 100

/**
 * mext dev [--port <n>] [--host <h>]  개발 HTTP 서버. 감독 프로세스 + 서버 자식 (파일 변경 시 교체)
 * mext dev --stdio                     stdio 서버 (감시 없음, 같은 프로세스)
 */
export async function devCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseDevArgs(argv)
  if (typeof parsed === "string") {
    io.stderr.write(`error: ${parsed}\nRun "${DEV_PROG} --help" for usage.\n`)
    return EXIT.usage
  }
  if (parsed.help) {
    io.stdout.write(devHelp())
    return EXIT.ok
  }
  if (parsed.stdio) return sourceStdio(io)
  return supervise(parsed, io)
}

interface DevArgs {
  help: boolean
  stdio: boolean
  port?: number
  host?: string
}

/** 반환 문자열 = 사용법 오류 메시지 */
export function parseDevArgs(argv: readonly string[]): DevArgs | string {
  const args: DevArgs = { help: false, stdio: false }
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!
    if (tok === "--help" || tok === "-h") {
      args.help = true
      continue
    }
    if (tok === "--stdio") {
      args.stdio = true
      continue
    }
    if (!tok.startsWith("--")) return `unexpected argument "${tok}"`
    const eq = tok.indexOf("=")
    const name = eq < 0 ? tok.slice(2) : tok.slice(2, eq)
    if (name !== "port" && name !== "host") return `unknown flag --${name}`
    const value = eq < 0 ? argv[++i] : tok.slice(eq + 1)
    if (value === undefined || value === "") return `--${name} requires a value`
    if (name === "port") {
      const port = Number(value)
      if (!Number.isInteger(port) || port < 0 || port > 65_535) return `--port must be an integer between 0 and 65535`
      args.port = port
    } else args.host = value
  }
  if (args.stdio && (args.port !== undefined || args.host !== undefined)) return "--port and --host do not apply to --stdio"
  return args
}

/* ---------------------------------------------------------------- stdio */

/**
 * stdio (mext dev --stdio · mext serve --stdio): stdout = MCP 메시지만. D4: 이 프로세스의 그 외 stdout 쓰기 (console.log · process.stdout.write) 는
 * 명령어 import 전부터 종료까지 stderr 로 돌린다. stdin EOF = 연결 종료 → 바로 반환 (bin 이 exit).
 * 감시 · 잠금 없음: MCP 클라이언트가 프로세스를 소유 · 재실행한다
 */
export async function sourceStdio(io: CliIo, prog: string = DEV_PROG): Promise<number> {
  const redirect = io.stdout === process.stdout ? redirectStdout() : undefined
  const wire = redirect?.wire ?? writerStream(io.stdout)
  try {
    const instrumentation = await loadProjectInstrumentation(io.cwd)
    const config = await loadConfig(io.cwd)
    if (isPluginOnlyProject(io.cwd, config)) throw new Error(PLUGIN_ONLY_MESSAGE)
    const registry = withPrompts(
      withResources(await loadRegistry(resolveCommandsDir(io.cwd, config), devFeedback(config, io.cwd)), await loadResourceSet(resolveResourcesDir(io.cwd, config))),
      await loadPromptSet(resolvePromptsDir(io.cwd, config)),
    )
    // MCP Apps 화면 검사 (specs/apps.md §3 ~ §5). 빌드 오류와 같은 issue = 로드 오류
    const uiOptions = uiProjectOptions(io.cwd, resolveCommandsDir(io.cwd, config), config, registry)
    assertUiProject(registry, uiOptions)
    assertFeatureProject(registry, config, (line) => void io.stderr.write(`warning: ${line}\n`))
    // 화면 번들 (§9): mext serve = 시작 시 1회 (실패 = 시작 실패), mext dev = 첫 요청에서 (감시 없음)
    const views = await sourceUiViews(registry, {
      ...uiOptions,
      mode: prog === DEV_PROG ? "lazy" : "eager",
      capture: feedbackViewCapture(config.feedback),
      importRolldown: () => requireRolldown(io.cwd, prog),
      warn: (line) => void io.stderr.write(`${prog}: ${line}\n`),
    })
    const principal = await resolveLocalPrincipal(config, "stdio")
    // onStart (§10) = stdin 읽기 전. onClose = 연결 cleanup 후
    const started = await startApp(config, "stdio", (error) => void io.stderr.write(`${prog}: ${error instanceof Error ? error.message : String(error)}\n`))
    const server = serveMcpStdio({
      registry: withViews(registry, views),
      instrumentation,
      principal,
      ...(started.app ? { app: started.app } : {}),
      ...(config.tools ? { tools: config.tools } : {}),
      ...mcpStdioDeclarations(config, process.env, projectVersion(io.cwd)),
      stdin: io.stdin,
      stdout: wire,
      onerror: (error) => io.stderr.write(`mcp: ${error.message}\n`),
    })
    const onAbort = (): void => void server.close()
    if (io.signal?.aborted) onAbort()
    io.signal?.addEventListener("abort", onAbort, { once: true })
    // SIGTERM (MCP 클라이언트 종료) = close → cleanup 후 exit 0. 실제 프로세스 stdio 일 때만
    if (redirect) process.once("SIGTERM", onAbort)
    await server.closed
    await started.close()
    io.signal?.removeEventListener("abort", onAbort)
    if (redirect) process.off("SIGTERM", onAbort)
    // stdin EOF 뒤 상한 안에 끝나지 않은 요청 = exit 1 (spec §6 종료)
    return io.signal?.aborted ? EXIT.interrupted : server.abortedOnEof > 0 ? EXIT.error : EXIT.ok
  } catch (error) {
    io.stderr.write(formatError(error, prog))
    return exitCodeOf(error)
  }
  // redirect 는 원복하지 않는다: 종료 중 남은 핸들러 출력도 stdout 에 섞이지 않게 (프로세스는 곧 exit)
}

/** 주입된 CliWriter (테스트) → transport 용 Writable */
function writerStream(writer: CliWriter): Writable {
  return new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      writer.write(typeof chunk === "string" ? chunk : chunk.toString("utf8"))
      callback()
    },
  })
}

/* ---------------------------------------------------------------- HTTP 감독 프로세스 */

/**
 * 감독 프로세스 (이 프로세스) 는 사용자 코드를 import 하지 않는다. listen 소켓 · HTTP 연결을 쥐고
 * 요청마다 현재 서버 자식 (dev-server.ts, 127.0.0.1 임의 포트) 으로 중계한다.
 * 파일 변경 → 새 자식 fork → ready 후 전환, 이전 자식은 진행 중 요청이 끝나면 종료.
 * D2: 재시작 중 (새 자식 준비 전) 들어온 요청은 대기 후 새 자식이 처리. 새 자식 로드 실패 = 이전 자식이 처리
 */
async function supervise(args: DevArgs, io: CliIo): Promise<number> {
  const cwd = resolve(io.cwd)
  const log = (line: string): void => void io.stderr.write(`${DEV_PROG}: ${line}\n`)

  // 감사 tap (spec §10): 실행마다 새 토큰. 잠금 파일에만 적는다 (출력하지 않는다)
  const auditToken = newAuditToken()
  let lock: DevLock
  try {
    const got = acquireDevLock(cwd, null, auditToken)
    if ("running" in got) {
      const where = got.running.url ? `at ${got.running.url}` : "(starting)"
      io.stderr.write(
        `error: ${DEV_PROG} is already running ${where} (PID ${got.running.pid}).\n` +
          "Stop it first, or connect to that server.\n",
      )
      return EXIT.error
    }
    lock = got.acquired
  } catch (error) {
    io.stderr.write(formatError(error, DEV_PROG))
    return EXIT.error
  }
  const onExit = (): void => releaseDevLock(cwd)
  process.on("exit", onExit)

  const supervisor = new DevSupervisor(cwd, log, createDevAuditHub(auditToken), createDevEventsHub(auditToken))
  try {
    const first = await supervisor.start()
    if (supervisor.pluginOnly) {
      io.stderr.write(formatError(new Error(PLUGIN_ONLY_MESSAGE), DEV_PROG))
      return EXIT.error
    }
    const host = args.host ?? first?.host ?? DEFAULT_HOST
    const port = args.port ?? first?.port ?? DEFAULT_PORT
    const url = await supervisor.listen(host, port)
    lock = { ...lock, url }
    updateDevLock(cwd, lock)
    io.stderr.write(`MCP dev server (Streamable HTTP) listening on ${url}\n`)
    supervisor.watchFiles()
    // SIGINT (io.signal) 까지 실행
    await new Promise<void>((done) => {
      if (io.signal?.aborted) return done()
      io.signal?.addEventListener("abort", () => done(), { once: true })
    })
    return EXIT.ok
  } catch (error) {
    io.stderr.write(formatError(error, DEV_PROG))
    return exitCodeOf(error)
  } finally {
    await supervisor.close()
    releaseDevLock(cwd)
    process.off("exit", onExit)
  }
}

interface ServerChild {
  seq: number
  proc: ChildProcess
  /** ready 후 자식의 127.0.0.1 포트 */
  port?: number
  inflight: number
  retiring: boolean
  startedAt: number
}

/** 자식 엔트리. tsc 빌드 (.js) · 원본 (.ts) 모두 이 모듈과 같은 확장자 */
const CHILD_ENTRY = (): string => fileURLToPath(new URL(`./dev-server${extname(fileURLToPath(import.meta.url))}`, import.meta.url))

/** 요청 · 응답에서 중계하지 않는 hop-by-hop 헤더 */
const HOP_HEADERS = new Set(["connection", "keep-alive", "proxy-connection", "upgrade", "te", "trailer"])

class DevSupervisor {
  private readonly cwd: string
  private readonly log: (line: string) => void
  private server: Server | undefined
  private current: ServerChild | undefined
  private pending: ServerChild | undefined
  private readonly retired = new Set<ServerChild>()
  /** 새 자식 준비 전까지 대기 중인 요청 (D2) */
  private queue: (() => void)[] = []
  /** 자식이 하나도 없을 때의 로드 오류 (요청에 구조화 오류로 응답) */
  private loadError: string | undefined
  private commandsDir: string
  /** routes/ · resources/ · prompts/ · versions/ (선택, §10 · §12.3 · §12.4 · specs/http.md §7). 없으면 생성 감지만 */
  private optionalDirs: readonly string[]
  private bound: { host: string; port: number } | undefined
  private warnedServerChange = false
  private seq = 0
  private closing = false
  private watchers = new Map<string, FSWatcher>()
  /** 화면 번들 입력 중 감시 폴더 밖 파일 (절대 경로, specs/apps.md §9). 자식이 번들 후 보고. 누적 */
  private readonly viewFiles = new Set<string>()
  private debounce: NodeJS.Timeout | undefined
  private changed = new Set<string>()
  private firstConfig: ((server: { host?: string; port?: number } | undefined) => void) | undefined
  /** 감사 tap: 자식이 넘긴 이벤트 보관 · endpoint */
  private readonly audit: DevAuditHub
  /** 이벤트 tap: 자식이 넘긴 구독 · 전달 관측 레코드 보관 · endpoint (같은 토큰) */
  private readonly events: DevEventsHub
  /** 첫 자식이 plugin 전용 프로젝트를 보고함 (specs/extensions.md §5.3) */
  pluginOnly = false

  constructor(cwd: string, log: (line: string) => void, audit: DevAuditHub, events: DevEventsHub) {
    this.cwd = cwd
    this.log = log
    this.audit = audit
    this.events = events
    this.commandsDir = resolve(cwd, "commands")
    this.optionalDirs = ["routes", "resources", "prompts", "versions"].map((name) => resolve(cwd, name))
  }

  /** 첫 자식 fork. 자식이 보고한 config.server (host · port) 반환. config 로드 실패 = undefined */
  start(): Promise<{ host?: string; port?: number } | undefined> {
    return new Promise((done) => {
      this.firstConfig = done
      this.spawn()
    })
  }

  async listen(host: string, port: number): Promise<string> {
    const server = createServer((req, res) => this.dispatch(req, res))
    this.server = server
    await new Promise<void>((done, reject) => {
      server.once("error", reject)
      server.listen(port, host, () => {
        server.off("error", reject)
        done()
      })
    })
    const address = server.address() as AddressInfo
    this.bound = { host, port }
    const shown = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
    return `http://${shown}:${address.port}${MCP_PATH}`
  }

  /* -------------------------------------------------------------- 자식 수명 */

  private spawn(): void {
    if (this.closing) return
    if (this.pending) this.stop(this.pending)
    const child: ServerChild = {
      seq: ++this.seq,
      proc: fork(CHILD_ENTRY(), [], {
        cwd: this.cwd,
        // node --test 의 실행 옵션은 자식에 넘기지 않는다 (--conditions 등은 유지)
        execArgv: process.execArgv.filter((a) => !a.startsWith("--test")),
        stdio: ["ignore", "inherit", "inherit", "ipc"],
      }),
      inflight: 0,
      retiring: false,
      startedAt: Date.now(),
    }
    this.pending = child
    let failed = false
    child.proc.on("message", (message: DevChildMessage) => {
      if (message.type === "config") this.onConfig(child, message)
      else if (message.type === "ready") this.onReady(child, message.port, message.commands)
      else if (message.type === "audit") this.audit.push(message.event)
      else if (message.type === "events") this.events.push(message.record)
      else if (message.type === "watch") this.onWatch(message.files)
      else if (message.type === "error") {
        failed = true
        if (message.pluginOnly === true && this.firstConfig) this.pluginOnly = true
        this.onLoadFailed(child, message.message)
      }
    })
    child.proc.on("error", (error) => {
      if (!failed) this.onLoadFailed(child, error.message)
      failed = true
    })
    child.proc.on("exit", (code, signal) => {
      this.retired.delete(child)
      if (this.pending === child && !failed) {
        failed = true
        this.onLoadFailed(child, `server process exited (${signal ?? `code ${code}`}) before it was ready`)
      } else if (this.current === child) {
        this.current = undefined
        if (this.closing) return
        this.log(`server process exited unexpectedly (${signal ?? `code ${code}`}); restarting`)
        this.spawn()
      }
    })
  }

  private onConfig(child: ServerChild, message: Extract<DevChildMessage, { type: "config" }>): void {
    if (child !== this.pending) return
    if (this.firstConfig) {
      this.firstConfig(message.server)
      this.firstConfig = undefined
    } else if (
      this.bound &&
      !this.warnedServerChange &&
      ((message.server.host !== undefined && message.server.host !== this.bound.host) ||
        (message.server.port !== undefined && message.server.port !== this.bound.port))
    ) {
      this.warnedServerChange = true
      this.log("server.host / server.port changes in mext.config.ts apply after restarting mext dev")
    }
    const optionalDirs = [message.routesDir, message.resourcesDir, message.promptsDir, message.versionsDir]
    if (message.commandsDir !== this.commandsDir || optionalDirs.some((dir, i) => dir !== this.optionalDirs[i])) {
      this.commandsDir = message.commandsDir
      this.optionalDirs = optionalDirs
      if (this.watchers.size > 0) this.watchFiles()
    }
  }

  private onReady(child: ServerChild, port: number, commands: number): void {
    if (child !== this.pending) return
    const previous = this.current
    child.port = port
    this.pending = undefined
    this.current = child
    this.loadError = undefined
    const ms = Date.now() - child.startedAt
    this.log(`${previous ? "reloaded" : "ready"} (${commands} command${commands === 1 ? "" : "s"}, ${ms}ms)`)
    if (previous) this.retire(previous)
    this.flush()
    // commands/ 가 없던 상태에서 생겼으면 감시 시작
    if (this.watchers.size > 0 && !this.watchers.has(this.commandsDir)) this.watchFiles()
    else if (this.watchers.size > 0 && this.optionalDirs.some((dir) => !this.watchers.has(dir) && existsSync(dir))) this.watchFiles()
  }

  private onLoadFailed(child: ServerChild, message: string): void {
    if (child !== this.pending) return
    this.pending = undefined
    if (this.firstConfig) {
      this.firstConfig(undefined)
      this.firstConfig = undefined
    }
    // plugin 전용 프로젝트 = 서버 없음. supervise 가 listen 전에 끝낸다
    if (this.pluginOnly) return
    if (this.current) {
      this.log(`reload failed; still serving the previous version. Fix the error and save to retry.\n${indent(message)}`)
    } else {
      this.loadError = message
      this.log(`load failed; requests return an error until the next change.\n${indent(message)}`)
    }
    this.flush()
  }

  /** 진행 중 요청이 끝나면 종료. subscriptions/listen 스트림은 끝나지 않으므로 자식이 완료 result 후 닫는다 (§12.5) */
  private retire(child: ServerChild): void {
    child.retiring = true
    this.retired.add(child)
    if (child.inflight === 0) this.stop(child)
    else if (child.proc.connected) child.proc.send({ type: "retire" } satisfies DevParentMessage, () => {})
  }

  private stop(child: ServerChild): void {
    if (child.proc.exitCode !== null || child.proc.signalCode !== null) return
    // 준비 전 (로드 중) 자식은 shutdown 메시지를 처리하지 않는다
    if (child.port !== undefined && child.proc.connected) {
      child.proc.send({ type: "shutdown" } satisfies DevParentMessage, () => {})
    } else child.proc.kill("SIGTERM")
    // 대기 = 정리 3초 + onClose 상한 (§10)
    setTimeout(() => {
      if (child.proc.exitCode === null && child.proc.signalCode === null) child.proc.kill("SIGKILL")
    }, 3_000 + APP_CLOSE_TIMEOUT_MS).unref()
  }

  /* -------------------------------------------------------------- 요청 중계 */

  private dispatch(req: IncomingMessage, res: ServerResponse): void {
    // 감사 tap endpoint = 감독 프로세스가 직접 응답 (자식으로 중계하지 않는다. 재시작 중에도 응답)
    if (this.audit.handle(req, res) || this.events.handle(req, res)) return
    if (this.pending) {
      this.queue.push(() => this.dispatch(req, res))
      return
    }
    const child = this.current
    if (child?.port !== undefined) return this.proxy(child, req, res)
    this.sendUnavailable(req, res, this.loadError ?? "the server process is not running")
  }

  private flush(): void {
    const queued = this.queue
    this.queue = []
    for (const run of queued) run()
  }

  private proxy(child: ServerChild, req: IncomingMessage, res: ServerResponse): void {
    // 대기 중 클라이언트가 끊은 요청
    if (res.destroyed || req.destroyed) return
    child.inflight++
    let finished = false
    const done = (): void => {
      if (finished) return
      finished = true
      child.inflight--
      if (child.retiring && child.inflight === 0) this.stop(child)
    }
    const headers: Record<string, string | string[]> = {}
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined && !HOP_HEADERS.has(name)) headers[name] = value
    }
    const upstream = httpRequest({
      host: "127.0.0.1",
      port: child.port,
      method: req.method,
      path: req.url,
      headers,
      agent: false,
    })
    upstream.on("response", (up) => {
      const out: Record<string, string | string[]> = {}
      for (const [name, value] of Object.entries(up.headers)) {
        if (value !== undefined && !HOP_HEADERS.has(name)) out[name] = value
      }
      res.writeHead(up.statusCode ?? 502, out)
      res.flushHeaders()
      up.pipe(res)
      up.on("error", () => res.destroy())
      up.on("aborted", () => res.destroy())
    })
    upstream.on("error", (error) => {
      if (res.headersSent) res.destroy()
      else if (!res.destroyed) {
        sendJson(res, 502, rpcError(-32_603, `mext dev: server process did not respond (${error.message}).`))
      }
      done()
    })
    // 클라이언트 연결 종료 (SSE 취소 포함) = 자식으로의 요청도 닫아 ctx.signal abort
    res.on("close", () => {
      if (!res.writableFinished) upstream.destroy()
      done()
    })
    req.pipe(upstream)
  }

  /** 자식 없음 (로드 실패) = 503 + JSON-RPC 오류. MCP 엔드포인트 외 경로도 같은 응답 */
  private sendUnavailable(req: IncomingMessage, res: ServerResponse, message: string): void {
    const chunks: Buffer[] = []
    let size = 0
    req.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size <= 1024 * 1024) chunks.push(chunk)
    })
    req.on("end", () => {
      const text =
        "mext dev: the project failed to load. Fix the error and save; the server reloads automatically.\n" + message
      sendJson(res, 503, rpcError(-32_603, text, { loadError: message }, requestId(Buffer.concat(chunks))))
    })
  }

  /* -------------------------------------------------------------- 파일 감시 */

  /** commandsDir · routes · resources · prompts (recursive) + 프로젝트 루트 (mext.config.ts · instrumentation.ts · 폴더 생성 · 삭제) */
  watchFiles(): void {
    if (this.closing) return
    for (const w of this.watchers.values()) w.close()
    this.watchers.clear()
    const rootNames = new Set(DEV_WATCHED_ROOT_FILES)
    if (dirname(this.commandsDir) === this.cwd) rootNames.add(basename(this.commandsDir))
    for (const dir of this.optionalDirs) if (dirname(dir) === this.cwd) rootNames.add(basename(dir))
    const realCwd = realPath(this.cwd)
    this.addWatcher(this.cwd, false, (name) => (rootNames.has(name) || this.viewFiles.has(resolve(realCwd, name)) ? name : undefined))
    for (const dir of new Set([this.commandsDir, ...this.optionalDirs])) {
      if (existsSync(dir)) this.addWatcher(dir, true, (name) => relative(this.cwd, resolve(dir, name)))
    }
    this.watchViewFiles()
  }

  /** 화면 번들 입력 보고 (실제 경로): node_modules · 이미 감시하는 폴더 밖 파일만 추가 */
  private onWatch(files: readonly string[]): void {
    const trees = [this.commandsDir, ...this.optionalDirs].map(realPath)
    const inTree = (file: string): boolean =>
      trees.some((dir) => {
        const up = relative(dir, file)
        return up !== "" && !up.startsWith("..") && !isAbsolute(up)
      })
    const added = files.filter((f) => !this.viewFiles.has(f) && !f.split(sep).includes("node_modules") && !inTree(f))
    if (added.length === 0) return
    for (const f of added) this.viewFiles.add(f)
    if (this.watchers.size > 0) this.watchViewFiles()
  }

  /** 화면 입력 파일의 폴더 (비재귀, 그 파일 이름만). 프로젝트 루트 = 루트 감시가 처리 */
  private watchViewFiles(): void {
    const realCwd = realPath(this.cwd)
    for (const dir of new Set([...this.viewFiles].map((f) => dirname(f)))) {
      if (dir === realCwd || this.watchers.has(dir)) continue
      this.addWatcher(dir, false, (name) => {
        const file = resolve(dir, name)
        return this.viewFiles.has(file) ? relative(realCwd, file) : undefined
      })
    }
  }

  private addWatcher(dir: string, recursive: boolean, accept: (name: string) => string | undefined): void {
    try {
      const watcher = watch(dir, { recursive, persistent: false }, (_event, filename) => {
        const name = filename === null ? undefined : accept(filename.toString())
        if (name !== undefined) this.schedule(name)
      })
      watcher.on("error", (error) => {
        this.log(`file watching stopped for ${relative(this.cwd, dir) || "."} (${error.message})`)
        watcher.close()
        this.watchers.delete(dir)
      })
      this.watchers.set(dir, watcher)
    } catch (error) {
      // R3: Linux inotify 한도 (ENOSPC) 등. 서버는 계속, 재시작은 수동
      this.log(`cannot watch ${relative(this.cwd, dir) || "."} (${(error as Error).message}); restart mext dev after changes`)
    }
  }

  private schedule(name: string): void {
    if (this.closing) return
    this.changed.add(name)
    clearTimeout(this.debounce)
    this.debounce = setTimeout(() => {
      const names = [...this.changed]
      this.changed.clear()
      const shown = names.slice(0, 3).join(", ") + (names.length > 3 ? `, +${names.length - 3} more` : "")
      this.log(`change detected (${shown}); reloading`)
      this.spawn()
    }, DEV_DEBOUNCE_MS)
  }

  /* -------------------------------------------------------------- 종료 */

  async close(): Promise<void> {
    this.closing = true
    clearTimeout(this.debounce)
    for (const w of this.watchers.values()) w.close()
    this.audit.close()
    this.events.close()
    this.watchers.clear()
    const children = [this.current, this.pending, ...this.retired].filter((c): c is ServerChild => c !== undefined)
    const exited = children.map(
      (c) =>
        new Promise<void>((done) => {
          if (c.proc.exitCode !== null || c.proc.signalCode !== null) return done()
          c.proc.once("exit", () => done())
          this.stop(c)
        }),
    )
    if (this.server) {
      const server = this.server
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
    }
    this.flush()
    await Promise.all(exited)
  }
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => `  ${l}`)
    .join("\n")
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.destroyed) return
  const text = JSON.stringify(body)
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) })
  res.end(text)
}

function rpcError(code: number, message: string, data?: unknown, id: string | number | null = null) {
  return { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } }
}

function requestId(body: Buffer): string | number | null {
  try {
    const { id } = JSON.parse(body.toString("utf8")) as { id?: unknown }
    return typeof id === "string" || typeof id === "number" ? id : null
  } catch {
    return null
  }
}

export function devHelp(): string {
  const lines = [
    "Run the development MCP server (MCP 2026-07-28). Reloads on file changes.",
    "",
    "Usage:",
    `  ${DEV_PROG} [--port <n>] [--host <host>]`,
    `  ${DEV_PROG} --stdio`,
    "",
    "Modes:",
    ...table([
      [
        DEV_PROG,
        `Streamable HTTP at POST http://${DEFAULT_HOST}:${DEFAULT_PORT}${MCP_PATH} (mext.config.ts: app · auth · tools · server · oauth)`,
      ],
      ["", `Watches commands/, ${DEV_WATCHED_ROOT_FILES.join(", ")} and restarts the server process; the port stays open`],
      [`${DEV_PROG} --stdio`, "stdio (line-delimited JSON-RPC). Local principal; other stdout output goes to stderr. No watching"],
    ]).map((l) => `  ${l}`),
    "",
    "Flags:",
    ...table([
      ["--port <n>", `HTTP port (default server.port or ${DEFAULT_PORT}; 0 = any free port)`],
      ["--host <host>", `HTTP bind address (default server.host or ${DEFAULT_HOST})`],
      ["--stdio", "Serve over stdin/stdout instead of HTTP"],
      ["-h, --help", "Show help"],
    ]).map((l) => `  ${l}`),
    "",
    "One HTTP dev server per project: .mext/dev/lock records { pid, url, startedAt } (add .mext/ to .gitignore).",
    'Register with an MCP client: "mext mcp install".',
  ]
  return `${lines.join("\n")}\n`
}

/** symlink 해석 경로 (화면 번들 입력 = rolldown 모듈 ID 와 같은 기준). 없는 경로 = 그대로 */
function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}
