import type { Readable } from "node:stream"
import { Writable } from "node:stream"
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import type { MextApp } from "../command.ts"
import { localPrincipal, type Principal } from "../principal.ts"
import type { Registry } from "../registry.ts"
import type { Instrumentation } from "../instrumentation.ts"
import type { ToolExposure } from "./dispatch.ts"
import { createMcpServerFactory, type McpCoreOptions } from "./server.ts"

export interface McpStdioOptions {
  registry: Registry
  app?: () => MextApp | Promise<MextApp>
  tools?: ToolExposure
  /** serverInfo.name. 기본 "mext" */
  name?: string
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
}

export interface McpStdioServer {
  /** stdin EOF · stdout 오류 · close() 로 연결이 끝나면 resolve */
  closed: Promise<void>
  close(): Promise<void>
}

/**
 * MCP stdio (2026-07-28 · 2025 레거시 모두 SDK serveStdio). 줄 단위 JSON-RPC, 연결 하나 = McpServer 하나.
 * notifications/cancelled → ctx.signal abort (SDK). stdin EOF = 연결 종료, 진행 중 요청은 abort 되고 응답하지 않는다.
 * 헤더 검증 · Origin · 바인딩 · Authorization 은 해당 없음. 주체 = 로컬 (kind local).
 */
export function serveMcpStdio(options: McpStdioOptions): McpStdioServer {
  const factory = createMcpServerFactory({
    registry: options.registry,
    principal: options.principal ?? localPrincipal(),
    ...(options.app ? { app: options.app } : {}),
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.name ? { name: options.name } : {}),
    ...(options.requestStateKey !== undefined ? { requestStateKey: options.requestStateKey } : {}),
    ...(options.progressInterval !== undefined ? { progressInterval: options.progressInterval } : {}),
    ...(options.instrumentation ? { instrumentation: options.instrumentation } : {}),
    ...(options.manifestHash !== undefined ? { manifestHash: options.manifestHash } : {}),
    transport: "stdio",
  })
  const transport = new StdioServerTransport(options.stdin, options.stdout)
  let resolveClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })
  const handle = serveStdio(factory, options.onerror ? { transport, onerror: options.onerror } : { transport })
  // serveStdio 가 onclose 를 동기적으로 설정한 뒤 감싼다 (stdin 이벤트는 비동기)
  const sdkOnClose = transport.onclose
  transport.onclose = () => {
    try {
      sdkOnClose?.()
    } finally {
      resolveClosed()
    }
  }
  return {
    closed,
    async close() {
      await handle.close()
      resolveClosed()
    },
  }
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
  const original = stdout.write
  const toStderr = (...args: unknown[]): boolean =>
    (process.stderr.write as (...a: unknown[]) => boolean).apply(process.stderr, args)
  stdout.write = toStderr as typeof stdout.write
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
      stdout.off("error", ignore)
    },
  }
}
