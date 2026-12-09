import type { AuditEvent } from "../audit.ts"
import { DEV_AUDIT_PATH } from "../cli/dev-audit.ts"
import { readDevLock } from "../cli/dev-lock.ts"

/**
 * 감사 출처 (specs/inspector.md §6): 서버의 감사 이벤트 (mext.md §11.1) 를 Inspector 로 잇는다.
 * mext dev = 감사 tap 의 endpoint (mext.md §10). 그 외 = 호출 코드가 출처를 만들어 연결한다
 */

export interface AuditSource {
  /** 이벤트마다 listener 호출. 반환 = 구독 해제 */
  subscribe(listener: (event: AuditEvent) => void): () => void
}

/** 같은 프로세스의 서버와 잇는 출처: mext.config.ts · startMcpHttpServer 의 audit.sink 에 push 를 넘긴다 */
export interface AuditChannel extends AuditSource {
  push(event: AuditEvent): void
}

export function auditChannel(): AuditChannel {
  const listeners = new Set<(event: AuditEvent) => void>()
  return {
    push(event) {
      for (const listener of listeners) listener(event)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }
}

export interface DevAuditCredentials {
  /** mext dev 의 MCP 엔드포인트 (lock 의 url) */
  url: string
  /** lock 의 auditToken */
  token: string
}

export interface DevAuditSourceOptions {
  /** 연결할 때마다 읽는다 (mext dev 를 다시 시작하면 토큰이 바뀐다). undefined = 실행 중인 dev 없음 → 잠시 뒤 다시 */
  credentials: DevAuditCredentials | (() => DevAuditCredentials | undefined)
  fetch?: typeof fetch
  /** 다시 연결하기 전 대기 (기본 500ms, 실패가 이어지면 5초까지 늘어난다) */
  retryMs?: number
}

/**
 * mext dev 의 감사 tap endpoint 를 읽는 출처. 구독자가 있는 동안 연결 하나를 유지하고, 끊기면 ?after 로 이어 받는다.
 * 토큰은 Authorization 헤더로만 보낸다 (출력하지 않는다)
 */
export function devAuditSource(options: DevAuditSourceOptions): AuditSource {
  return devTapSource<AuditEvent>(options, DEV_AUDIT_PATH, "event")
}

/** mext dev 의 NDJSON tap (감사 · 이벤트) 을 읽는 출처. 줄 = { seq, [field]: 값 } */
export function devTapSource<T>(options: DevAuditSourceOptions, path: string, field: string): { subscribe(listener: (value: T) => void): () => void } {
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init))
  const credentials = (): DevAuditCredentials | undefined => (typeof options.credentials === "function" ? options.credentials() : options.credentials)
  const listeners = new Set<(value: T) => void>()
  let controller: AbortController | undefined
  let last = 0
  let lastToken: string | undefined

  const pump = async (signal: AbortSignal): Promise<void> => {
    let wait = options.retryMs ?? 500
    while (!signal.aborted) {
      try {
        const current = credentials()
        if (!current) throw new Error("mext dev is not running")
        // 새 mext dev 실행 (토큰이 바뀜) = seq 가 1부터 다시
        if (current.token !== lastToken) last = 0
        lastToken = current.token
        const url = new URL(path, current.url)
        if (last > 0) url.searchParams.set("after", String(last))
        const response = await doFetch(url, { headers: { Authorization: `Bearer ${current.token}` }, signal })
        if (!response.ok || !response.body) {
          await response.body?.cancel()
          throw new Error(`HTTP ${response.status}`)
        }
        wait = options.retryMs ?? 500
        const decoder = new TextDecoder()
        let buffer = ""
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          buffer += decoder.decode(chunk, { stream: true })
          let i: number
          while ((i = buffer.indexOf("\n")) >= 0) {
            const text = buffer.slice(0, i)
            buffer = buffer.slice(i + 1)
            if (text === "") continue
            const line = JSON.parse(text) as { seq?: unknown } & Record<string, unknown>
            if (typeof line.seq === "number") last = line.seq
            for (const listener of listeners) listener(line[field] as T)
          }
        }
      } catch {
        // 연결 실패 · 끊김 = 잠시 뒤 다시
      }
      if (signal.aborted) return
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait)
        signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true })
      })
      wait = Math.min(wait * 2, 5_000)
    }
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      if (!controller) {
        controller = new AbortController()
        void pump(controller.signal)
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
          controller?.abort()
          controller = undefined
        }
      }
    },
  }
}

export type AuditAvailability = { available: true; source: AuditSource } | { available: false; reason: string }

/**
 * 대상 서버의 감사 출처. 대상이 이 프로젝트의 mext dev (대상 URL = .mext/dev/lock 의 url) 일 때만 자동 연결.
 * 그 외 = 사용 불가 + 이유 (프로그램 API 로 출처를 직접 연결할 수 있다)
 */
export function resolveAudit(target: { url: string }, cwd: string): AuditAvailability {
  const lock = readDevLock(cwd)
  if (!lock?.url || !sameEndpoint(lock.url, target.url)) {
    return {
      available: false,
      reason:
        "Audit events are only streamed from the mext dev server of this project. For other servers (remote, mext start), " +
        'connect an audit source in code: createInspector({ audit }) from "@obov/mext/inspect".',
    }
  }
  if (lock.auditToken === undefined) {
    return { available: false, reason: "The running mext dev does not expose audit events (started by an older mext). Restart mext dev." }
  }
  const url = lock.url
  return {
    available: true,
    source: devAuditSource({
      credentials: () => {
        const now = readDevLock(cwd)
        return now?.url && now.auditToken !== undefined && sameEndpoint(now.url, url) ? { url: now.url, token: now.auditToken } : undefined
      },
    }),
  }
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])

export function sameEndpoint(a: string, b: string): boolean {
  try {
    const x = new URL(a)
    const y = new URL(b)
    const host = (u: URL): string => (LOOPBACK.has(u.hostname) ? "loopback" : u.hostname)
    return x.protocol === y.protocol && host(x) === host(y) && x.port === y.port && x.pathname === y.pathname
  } catch {
    return false
  }
}
