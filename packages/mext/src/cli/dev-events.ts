import type { EventObservation } from "../events/observe.ts"
import { createDevTapHub, type DevTapHub } from "./dev-audit.ts"

/**
 * mext dev 의 이벤트 tap, 감독 프로세스 쪽 (spec §10 이벤트 tap). 감사 tap (dev-audit.ts) 과 같은 방식: 같은 토큰 · 보호 · 형식.
 * 자식이 넘긴 구독 · 전달 관측 레코드를 메모리에 보관하고 dev 전용 endpoint 로 내보낸다
 */

export const DEV_EVENTS_PATH = "/__mext/dev/events"
/** 보관하는 레코드 수 */
export const DEV_EVENTS_LIMIT = 200

/** endpoint 한 줄 */
export interface DevEventsLine {
  /** 1부터 증가 (dev 실행 동안, 감사 endpoint 와 따로) */
  seq: number
  record: EventObservation
}

export type DevEventsHub = DevTapHub<EventObservation>

export function createDevEventsHub(token: string): DevEventsHub {
  return createDevTapHub(token, { path: DEV_EVENTS_PATH, field: "record", limit: DEV_EVENTS_LIMIT })
}
