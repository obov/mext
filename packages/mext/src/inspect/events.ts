import { DEV_EVENTS_PATH } from "../cli/dev-events.ts"
import { readDevLock } from "../cli/dev-lock.ts"
import type { EventObservation } from "../events/observe.ts"
import { devTapSource, sameEndpoint, type DevAuditSourceOptions } from "./audit.ts"

/**
 * 이벤트 전달 관측 출처 (specs/inspector.md §6.1): MCP Events 의 구독 · 전달 관측 레코드 (mext.md §11.3 '관측 (dev tap)') 를 Inspector 로 잇는다.
 * mext dev = 이벤트 tap 의 endpoint (mext.md §10). 감사 출처와 같은 방식 (같은 토큰 · 끊기면 ?after 로 이어 받기)
 */

export interface EventsSource {
  /** 레코드마다 listener 호출. 반환 = 구독 해제 */
  subscribe(listener: (record: EventObservation) => void): () => void
}

/** 같은 프로세스의 서버와 잇는 출처: McpEventsRuntime.observe 에 push 를 넘긴다 */
export interface EventsChannel extends EventsSource {
  push(record: EventObservation): void
}

export function eventsChannel(): EventsChannel {
  const listeners = new Set<(record: EventObservation) => void>()
  return {
    push(record) {
      for (const listener of listeners) listener(record)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }
}

/** mext dev 의 이벤트 tap endpoint 를 읽는 출처 (옵션 = devAuditSource 와 같다) */
export function devEventsSource(options: DevAuditSourceOptions): EventsSource {
  return devTapSource<EventObservation>(options, DEV_EVENTS_PATH, "record")
}

export type EventsAvailability = { available: true; source: EventsSource } | { available: false; reason: string }

/** 대상이 이 프로젝트의 mext dev (대상 URL = .mext/dev/lock 의 url) 일 때만 자동 연결. 그 외 = 사용 불가 + 이유 */
export function resolveEvents(target: { url: string }, cwd: string): EventsAvailability {
  const lock = readDevLock(cwd)
  if (!lock?.url || !sameEndpoint(lock.url, target.url)) {
    return {
      available: false,
      reason:
        "Event delivery records are only streamed from the mext dev server of this project. For other servers (remote, mext start), " +
        'connect an events source in code: createInspector({ events }) from "@obov/mext/inspect".',
    }
  }
  if (lock.auditToken === undefined) {
    return { available: false, reason: "The running mext dev does not expose event delivery records (started by an older mext). Restart mext dev." }
  }
  const url = lock.url
  return {
    available: true,
    source: devEventsSource({
      credentials: () => {
        const now = readDevLock(cwd)
        return now?.url && now.auditToken !== undefined && sameEndpoint(now.url, url) ? { url: now.url, token: now.auditToken } : undefined
      },
    }),
  }
}
