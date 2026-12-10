import { Console } from "node:console"
import type { Readable } from "node:stream"
import { PassThrough, Writable } from "node:stream"
import type { McpServer, McpServerFactory } from "@modelcontextprotocol/server"
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import type { MextApp } from "../command.ts"
import { isBun } from "../runtime.ts"
import type { McpCapabilities, McpConnectHandler, McpConnection } from "../config.ts"
import { localPrincipal, type Principal } from "../principal.ts"
import type { Registry } from "../registry.ts"
import type { Instrumentation } from "../instrumentation.ts"
import type { ToolExposure } from "./dispatch.ts"
import { createMcpServerFactory, type McpCoreOptions } from "./server.ts"
import type { MextState } from "../state.ts"
import { narrowListenRequest } from "./subscriptions.ts"

export interface McpStdioOptions {
  registry: Registry
  app?: () => MextApp | Promise<MextApp>
  tools?: ToolExposure
  /** serverInfo.name. 기본 "mext" */
  name?: string
  /** serverInfo.version (specs/mext.md §10 버전). 기본 mext 버전 */
  version?: string
  /** initialize · server/discover 결과 instructions */
  instructions?: string
  /** 서버 capabilities 에 병합 (experimental) */
  capabilities?: McpCapabilities
  /** mcp.extensions 의 서버 출력 (specs/extensions.md §2.4). McpCoreOptions.extensions */
  extensions?: McpCoreOptions["extensions"]
  /** serverInfo.icons (인라인 값) */
  icons?: McpCoreOptions["icons"]
  /** ctx.publicUrl (정규화된 server.publicUrl origin). 없음 = undefined (요청이 없어 실효 값을 정할 수 없다) */
  publicUrl?: string
  /**
   * 연결 하나에 1회 (2025 = notifications/initialized 후, 2026-07-28 = 연결 직후).
   * conn.notify = 요청과 무관한 서버 발신 알림. 반환 함수 = 연결 종료 시 cleanup. 예외 = onerror
   */
  onConnect?: McpConnectHandler
  /**
   * auto = 2026-07-28 · 2025 모두 (SDK serveStdio 가 판별). legacy = 2025 만:
   * server/discover = -32601 → 클라이언트가 initialize 로 재시도 (Claude Code channel 은 2025 연결에서만 전달).
   * 기본 = capabilities.experimental["claude/channel"] 선언 시 legacy, 그 외 auto
   */
  era?: "auto" | "legacy"
  /** 연결 주체 (로컬 모드). 기본 localPrincipal() */
  principal?: Principal
  /** 기본 process.stdin */
  stdin?: Readable
  /**
   * MCP 메시지 출력. 기본 process.stdout.
   * D4: process.stdout 을 쓰는 경우 redirectStdout() 의 wire 를 넘겨 핸들러 출력이 메시지와 섞이지 않게 한다
   */
  stdout?: Writable
  /** 응답에 영향 없는 오류 보고 (SDK 내부 오류 · 깨진 메시지) */
  onerror?: (error: Error) => void
  /** MRTR requestState 서명 키 (createMcpServerFactory 와 같음) */
  requestStateKey?: McpCoreOptions["requestStateKey"]
  /** 주기 progress 간격 (ms). 0 = 끔 */
  progressInterval?: number
  /** loadInstrumentation 결과 (onCommandError · span, transport = "stdio") */
  instrumentation?: Instrumentation
  /** _meta["dev.mext/manifestHash"]. McpCoreOptions.manifestHash (기본 = registry 로 계산) */
  manifestHash?: string
  /** 주입 state (§12.1). 자원 구독 · ctx.resourceUpdated (§12.5) */
  state?: MextState
  /** McpCoreOptions.taskTiming (테스트) */
  taskTiming?: McpCoreOptions["taskTiming"]
  /** 감사 (config.audit, §11.1) */
  audit?: McpCoreOptions["audit"]
  /** 이벤트 (config.events, §11.2) */
  events?: McpCoreOptions["events"]
  /** MCP Events 시험 주입 (공개 아님, §11.3) */
  eventsRuntime?: McpCoreOptions["eventsRuntime"]
  /** 승인의 표면별 확인 방식 (config.approval, §4 승인) */
  approval?: McpCoreOptions["approval"]
  /** stdin EOF 뒤 진행 중 요청 대기 상한 (ms, 테스트). 기본 EOF_DRAIN_TIMEOUT_MS */
  eofDrainMs?: number
}

export interface McpStdioServer {
  /** stdin EOF · stdout 오류 · close() 로 연결이 끝나면 resolve */
  closed: Promise<void>
  close(): Promise<void>
  /** stdin EOF 뒤 상한 안에 끝나지 않아 abort 한 요청 수. 0 이 아니면 호출자가 exit 1 (specs/mext.md §6 종료) */
  readonly abortedOnEof: number
}

/** stdin EOF 뒤 진행 중 요청을 기다리는 상한 (ms). 넘으면 abort · stderr · exit 1 */
export const EOF_DRAIN_TIMEOUT_MS = 5_000

/**
 * MCP stdio (2026-07-28 · 2025 레거시 모두 SDK serveStdio). 줄 단위 JSON-RPC, 연결 하나 = McpServer 하나.
 * notifications/cancelled → ctx.signal abort (SDK). stdin EOF = 새 요청 없음, 진행 중 요청이 응답을 쓴 뒤 연결 종료
 * (상한 eofDrainMs, 넘으면 abort · abortedOnEof). close() = 즉시 연결 종료 (진행 중 요청 abort).
 * 헤더 검증 · Origin · 바인딩 · Authorization 은 해당 없음. 주체 = 로컬 (kind local).
 */
export function serveMcpStdio(options: McpStdioOptions): McpStdioServer {
  const principal = options.principal ?? localPrincipal()
  const core = createMcpServerFactory({
    registry: options.registry,
    principal,
    ...(options.app ? { app: options.app } : {}),
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.name ? { name: options.name } : {}),
    ...(options.version ? { version: options.version } : {}),
    ...(options.instructions !== undefined ? { instructions: options.instructions } : {}),
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),
    ...(options.extensions ? { extensions: options.extensions } : {}),
    ...(options.icons ? { icons: options.icons } : {}),
    ...(options.requestStateKey !== undefined ? { requestStateKey: options.requestStateKey } : {}),
    ...(options.progressInterval !== undefined ? { progressInterval: options.progressInterval } : {}),
    ...(options.instrumentation ? { instrumentation: options.instrumentation } : {}),
    ...(options.manifestHash !== undefined ? { manifestHash: options.manifestHash } : {}),
    ...(options.state ? { state: options.state } : {}),
    ...(options.onerror ? { onerror: options.onerror } : {}),
    ...(options.taskTiming ? { taskTiming: options.taskTiming } : {}),
    ...(options.audit ? { audit: options.audit } : {}),
    ...(options.events ? { events: options.events } : {}),
    ...(options.eventsRuntime ? { eventsRuntime: options.eventsRuntime } : {}),
    ...(options.approval ? { approval: options.approval } : {}),
    ...(options.publicUrl !== undefined ? { publicUrl: options.publicUrl } : {}),
    transport: "stdio",
  })
  const onConnect = options.onConnect
  const report = (error: unknown): void => options.onerror?.(error instanceof Error ? error : new Error(String(error)))
  /** 인스턴스별 정리 완료 (onConnect settle + cleanup). closed 는 이것들을 기다린다 */
  const settled = new Set<Promise<void>>()
  const factory: McpServerFactory = onConnect
    ? async (ctx) => {
        const server = (await core(ctx)) as McpServer
        settled.add(attachConnection(server, ctx.era, onConnect, report))
        return server
      }
    : core
  // stdin EOF drain (specs/mext.md §6 종료): SDK transport 는 stdin end 에서 바로 닫는다 (진행 중 요청 abort).
  // transport 에는 PassThrough 를 주고, 원래 stdin 이 끝나면 진행 중 요청이 응답할 때까지 PassThrough 를 끝내지 않는다
  const source = options.stdin ?? process.stdin
  const input = new PassThrough()
  const drain = eofDrain(input, options.eofDrainMs ?? EOF_DRAIN_TIMEOUT_MS, report)
  const onData = (chunk: Buffer | string): void => void input.write(chunk)
  const onEnd = (): void => drain.eof()
  const onSourceError = (error: Error): void => void input.destroy(error)
  source.on("data", onData)
  source.on("end", onEnd)
  source.on("close", onEnd)
  source.on("error", onSourceError)
  if (source.readableEnded || source.destroyed) setImmediate(onEnd)
  const detachSource = (): void => {
    source.off("data", onData)
    source.off("end", onEnd)
    source.off("close", onEnd)
    source.off("error", onSourceError)
    if (source.listenerCount("data") === 0) source.pause()
  }
  const transport = new StdioServerTransport(input, options.stdout)
  // 응답 (id + result | error) = 진행 중에서 뺀다. 쓰기가 끝난 뒤 EOF 대기 중이면 종료
  const sdkSend = transport.send.bind(transport)
  transport.send = (message) => {
    const id = responseId(message)
    const sent = sdkSend(message)
    if (id !== undefined) void sent.then(() => drain.settle(id), () => drain.settle(id))
    return sent
  }
  let resolveClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })
  let finishing = false
  const finish = (): void => {
    if (finishing) return
    finishing = true
    drain.stop()
    detachSource()
    // 실행 중 task = 취소 · cancelled 기록 (상한 5초, §12.6)
    void Promise.all([waitCleanups(settled, report), core.close().catch(report)]).then(() => resolveClosed())
  }
  const wrapClose = (): void => {
    const sdkOnClose = transport.onclose
    transport.onclose = () => {
      try {
        sdkOnClose?.()
      } finally {
        finish()
      }
    }
  }
  let handle: { close(): Promise<void> }
  const era = options.era ?? (options.capabilities?.experimental?.[CLAUDE_CHANNEL] !== undefined ? "legacy" : "auto")
  if (era === "legacy") {
    // serveStdio 는 server/discover 를 받으면 2026-07-28 로 고정한다 → 우회.
    // SDK 기본 supportedProtocolVersions = 2025 버전만 → McpServer 생성자가 server/discover 를 등록하지 않는다
    const ready = Promise.resolve(factory({ era: "legacy" } as Parameters<McpServerFactory>[0])).then(async (product) => {
      const server = product as McpServer
      server.server.onerror = report
      await server.connect(transport)
      wrapClose()
      const sdkOnMessage = transport.onmessage
      transport.onmessage = (message) => {
        drain.track(message)
        sdkOnMessage?.(message)
      }
      return server
    })
    ready.catch((error: unknown) => {
      report(error)
      finish()
    })
    handle = {
      async close() {
        const server = await ready.catch(() => undefined)
        await server?.close()
      },
    }
  } else {
    handle = serveStdio(factory, options.onerror ? { transport, onerror: options.onerror } : { transport })
    // serveStdio 가 onclose · onmessage 를 동기적으로 설정한 뒤 감싼다 (stdin 이벤트는 비동기)
    wrapClose()
    // subscriptions/listen (§12.5): SDK StdioListenRouter 가 ack 하기 전에 notifications 를 허용 부분으로
    const subscriptions = { state: options.state, resources: options.registry.resources }
    const sdkOnMessage = transport.onmessage
    transport.onmessage = (message) => {
      drain.track(message)
      const listen = narrowListenRequest(message, subscriptions, principal)
      sdkOnMessage?.((listen ?? message) as typeof message)
    }
  }
  return {
    closed,
    async close() {
      drain.stop()
      await handle.close()
      finish()
      await closed
    },
    get abortedOnEof() {
      return drain.aborted
    },
  }
}

/** JSON-RPC 응답의 id (요청 · 알림 = undefined) */
function responseId(message: unknown): string | number | undefined {
  if (typeof message !== "object" || message === null || "method" in message || !("id" in message)) return undefined
  if (!("result" in message) && !("error" in message)) return undefined
  const id = (message as { id: unknown }).id
  return typeof id === "string" || typeof id === "number" ? id : undefined
}

/**
 * 진행 중 요청 (id 있는 요청 중 응답 · notifications/cancelled 가 아직 없는 것) 과 stdin EOF.
 * eof() 뒤 진행 중이 비면 input 을 끝낸다 (→ transport close). 상한을 넘으면 남은 수를 aborted 에 두고 끝낸다 (→ SDK 가 abort)
 */
function eofDrain(input: PassThrough, limitMs: number, report: (error: unknown) => void) {
  const pending = new Set<string | number>()
  let ended = false
  let waiting = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const state = {
    aborted: 0,
    end(): void {
      if (ended) return
      ended = true
      clearTimeout(timer)
      input.end()
    },
    track(message: unknown): void {
      for (const m of Array.isArray(message) ? message : [message]) {
        if (typeof m !== "object" || m === null) continue
        const { id, method, params } = m as { id?: unknown; method?: unknown; params?: { requestId?: unknown } }
        if (typeof method !== "string") continue
        if (method === "notifications/cancelled") {
          const target = params?.requestId
          if (typeof target === "string" || typeof target === "number") state.settle(target)
        } else if (typeof id === "string" || typeof id === "number") pending.add(id)
      }
    },
    settle(id: string | number): void {
      pending.delete(id)
      if (waiting && pending.size === 0) state.end()
    },
    eof(): void {
      if (waiting || ended) return
      waiting = true
      if (pending.size === 0) return state.end()
      timer = setTimeout(() => {
        state.aborted = pending.size
        report(new Error(`stdin closed with ${pending.size} request${pending.size === 1 ? "" : "s"} still running; aborted after ${limitMs}ms`))
        state.end()
      }, limitMs)
    },
    /** close() · 연결 종료: 기다리지 않는다 */
    stop(): void {
      clearTimeout(timer)
      waiting = false
    },
  }
  return state
}

/** Claude Code channel capability. 선언하면 stdio 기본 era = legacy */
const CLAUDE_CHANNEL = "claude/channel"

/** 연결 종료 후 onConnect cleanup 대기 상한 (ms). 넘으면 오류 보고 후 종료 진행 */
export const CLEANUP_TIMEOUT_MS = 5_000

async function waitCleanups(settled: ReadonlySet<Promise<void>>, report: (error: unknown) => void): Promise<void> {
  if (settled.size === 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), CLEANUP_TIMEOUT_MS)
    timer.unref?.()
  })
  const result = await Promise.race([Promise.all(settled), timeout])
  clearTimeout(timer)
  if (result === "timeout") report(new Error(`mcp.onConnect cleanup did not finish within ${CLEANUP_TIMEOUT_MS}ms`))
}

/**
 * McpServer 인스턴스 하나 = stdio 연결 하나. onConnect 시점: 2025 = notifications/initialized
 * (initialize 응답 전 알림은 클라이언트가 버릴 수 있음), 2026-07-28 = connect 직후 (handshake 없음).
 * SDK 가 era 판별용 probe 인스턴스를 버리면 그 인스턴스의 onclose 로 cleanup 된다.
 * 반환 = 인스턴스 종료 후 (onConnect settle · cleanup 완료) resolve. 시작 전 종료 = 바로 resolve
 */
function attachConnection(
  server: McpServer,
  era: McpConnection["era"],
  onConnect: McpConnectHandler,
  report: (error: unknown) => void,
): Promise<void> {
  const inner = server.server
  let connected: Promise<unknown> | undefined
  let resolveDone!: () => void
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  let closed = false
  const handlers = new Map<string, (params: Record<string, unknown>) => void | Promise<void>>()
  // SDK 가 등록하지 않은 method 만 fallback 으로 온다 (사양 알림은 SDK handler · era 필터가 먼저)
  inner.fallbackNotificationHandler = async (notification) => {
    const handler = handlers.get(notification.method)
    if (!handler) return
    const params = (notification.params ?? {}) as Record<string, unknown>
    try {
      await handler(params)
    } catch (error) {
      report(error)
    }
  }
  const conn: McpConnection = {
    era,
    notify: (method, params) => inner.notification({ method, ...(params !== undefined ? { params } : {}) } as never),
    onNotification(method, handler) {
      handlers.set(method, handler)
      return () => {
        if (handlers.get(method) === handler) handlers.delete(method)
      }
    },
  }
  const start = (): void => {
    if (connected || closed) return
    connected = Promise.resolve().then(() => onConnect(conn))
    connected.catch(report)
  }
  const previousClose = inner.onclose
  inner.onclose = () => {
    previousClose?.()
    if (closed) return
    closed = true
    if (!connected) return resolveDone()
    connected
      .then(async (cleanup) => {
        if (typeof cleanup === "function") await cleanup()
      }, () => {})
      .catch(report)
      .finally(resolveDone)
  }
  if (era === "legacy") {
    const previousInit = inner.oninitialized
    inner.oninitialized = () => {
      previousInit?.()
      start()
    }
  } else {
    const connect = server.connect.bind(server)
    server.connect = async (transport) => {
      await connect(transport)
      start()
    }
  }
  return done
}

export interface StdoutRedirect {
  /** 원래 process.stdout 으로 쓰는 스트림. MCP transport 전용 */
  wire: Writable
  /** process.stdout.write 원복 */
  restore(): void
}

/**
 * D4: stdio 모드에서 transport 외의 stdout 쓰기 (console.log · process.stdout.write) 를 stderr 로 돌린다.
 * 반환된 wire 만 실제 stdout 에 쓴다. 명령어 모듈 import 전에 호출해야 top-level 출력도 막는다.
 * 자식 프로세스 · fd 1 직접 쓰기 (fs.writeSync(1)) 는 막지 못한다.
 */
export function redirectStdout(): StdoutRedirect {
  const stdout = process.stdout
  // oxlint-disable-next-line typescript/unbound-method -- 원본 참조 보관 · 복원 (호출은 call(stdout))
  const original = stdout.write
  const toStderr = (...args: unknown[]): boolean =>
    (process.stderr.write as (...a: unknown[]) => boolean).apply(process.stderr, args)
  stdout.write = toStderr as typeof stdout.write
  const restoreConsole = !isBun ? () => {} : redirectBunConsole(toStderr)
  // EPIPE 등은 wire 의 write 콜백으로 transport 에 전달된다. process.stdout 의 미처리 error 로 죽지 않게
  const ignore = (): void => {}
  stdout.on("error", ignore)
  const wire = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      const write = original as (chunk: Buffer | string, done: (error?: Error | null) => void) => boolean
      write.call(stdout, chunk, (error) => callback(error ?? null))
    },
  })
  let restored = false
  return {
    wire,
    restore() {
      if (restored) return
      restored = true
      if (stdout.write === (toStderr as typeof stdout.write)) stdout.write = original
      restoreConsole()
      stdout.off("error", ignore)
    },
  }
}

/**
 * Bun 의 console 은 process.stdout.write 를 거치지 않고 fd 1 에 직접 쓴다.
 * console 메서드를 stderr 로 쓰는 Console 의 메서드로 바꾸고 (Bun 전용 console.write 포함), 원복 함수를 반환한다.
 * Node 의 console 은 process.stdout.write 를 거치므로 바꾸지 않는다 (group 들여쓰기 등 기존 출력 유지)
 */
function redirectBunConsole(toStderr: (...args: unknown[]) => boolean): () => void {
  const target = console as unknown as Record<string, unknown>
  const stderrConsole = new Console({ stdout: process.stderr, stderr: process.stderr }) as unknown as Record<string, unknown>
  const saved = new Map<string, unknown>()
  for (const key of Object.keys(target)) {
    const replacement =
      key === "write" ? toStderr : typeof stderrConsole[key] === "function" ? (stderrConsole[key] as Function).bind(stderrConsole) : undefined
    if (typeof target[key] !== "function" || key === "Console" || replacement === undefined) continue
    saved.set(key, target[key])
    target[key] = replacement
  }
  return () => {
    for (const [key, value] of saved) target[key] = value
  }
}
