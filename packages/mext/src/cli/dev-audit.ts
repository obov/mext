import { randomBytes, timingSafeEqual } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AuditEvent } from "../audit.ts"

/**
 * mext dev 의 감사 tap, 감독 프로세스 쪽 (spec §10 감사 tap): 자식이 넘긴 이벤트를 메모리에 보관하고
 * dev 전용 endpoint 로 내보낸다. 디스크에 쓰지 않는다. mext dev (HTTP) 만 만든다
 */

/** 감독 프로세스의 endpoint 경로. routes/ 는 `_` 접두 폴더를 건너뛰므로 이 경로를 만들 수 없다 */
export const DEV_AUDIT_PATH = "/__mext/dev/audit"
/** 보관하는 이벤트 수 */
export const DEV_AUDIT_LIMIT = 200
const KEEPALIVE_MS = 15_000
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])

/** endpoint 한 줄 */
export interface DevAuditLine {
  /** 1부터 증가 (dev 실행 동안) */
  seq: number
  event: AuditEvent
}

export interface DevTapHub<T> {
  push(value: T): void
  /** 이 hub 의 경로 요청이면 처리하고 true */
  handle(req: IncomingMessage, res: ServerResponse): boolean
  close(): void
}

export type DevAuditHub = DevTapHub<AuditEvent>

/** 실행마다 새 토큰 (lock 파일의 auditToken) */
export function newAuditToken(): string {
  return randomBytes(24).toString("base64url")
}

export function createDevAuditHub(token: string): DevAuditHub {
  return createDevTapHub(token, { path: DEV_AUDIT_PATH, field: "event", limit: DEV_AUDIT_LIMIT })
}

/**
 * dev 전용 NDJSON tap hub (감사 tap · 이벤트 tap 공용): 한 줄 = { seq, [field]: 값 }. 보호 = Bearer 토큰 · loopback Origin · GET 만.
 * 디스크에 쓰지 않는다
 */
export function createDevTapHub<T>(token: string, options: { path: string; field: string; limit: number }): DevTapHub<T> {
  const lines: { seq: number; [field: string]: unknown }[] = []
  const streams = new Set<ServerResponse>()
  let seq = 0
  const expected = Buffer.from(`Bearer ${token}`)
  const authorized = (header: string | undefined): boolean => {
    const given = Buffer.from(header ?? "")
    return given.length === expected.length && timingSafeEqual(given, expected)
  }
  const keepalive = setInterval(() => {
    for (const res of streams) res.write("\n")
  }, KEEPALIVE_MS)
  keepalive.unref()

  return {
    push(value) {
      const line = { seq: ++seq, [options.field]: value }
      lines.push(line)
      if (lines.length > options.limit) lines.splice(0, lines.length - options.limit)
      const text = `${JSON.stringify(line)}\n`
      for (const res of streams) res.write(text)
    },
    handle(req, res) {
      const url = new URL(req.url ?? "/", "http://localhost")
      if (url.pathname !== options.path) return false
      req.resume()
      const deny = (status: number, message: string, headers: Record<string, string> = {}): true => {
        res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers })
        res.end(`${JSON.stringify({ error: message })}\n`)
        return true
      }
      if (req.method !== "GET") return deny(405, "Method not allowed.", { allow: "GET" })
      const origin = req.headers.origin
      if (origin !== undefined && origin !== "" && !loopbackOrigin(origin)) return deny(403, "Forbidden.")
      if (!authorized(req.headers.authorization)) return deny(403, "Forbidden.")
      const after = Number(url.searchParams.get("after") ?? 0)
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" })
      res.flushHeaders()
      for (const line of lines) if (!(line.seq <= after)) res.write(`${JSON.stringify(line)}\n`)
      streams.add(res)
      res.on("close", () => streams.delete(res))
      return true
    },
    close() {
      clearInterval(keepalive)
      for (const res of streams) res.end()
      streams.clear()
    },
  }
}

function loopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin)
    return (url.protocol === "http:" || url.protocol === "https:") && LOOPBACK.has(url.hostname)
  } catch {
    return false
  }
}
