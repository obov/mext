import type { AuditEvent, Principal } from "@obov/mext"

/** 테스트와 fixture (mext.config.ts) 가 같은 객체를 쓰도록 globalThis 에 둔다 */
export interface ParityState {
  /** config.audit.sink 가 받은 이벤트 */
  events: AuditEvent[]
  /** 로컬 실행 주체 (mext run). 테스트가 칸마다 정한다 */
  principal?: Principal
}

export const state: ParityState = ((globalThis as Record<string, unknown>).__mextParity ??= { events: [] }) as ParityState
