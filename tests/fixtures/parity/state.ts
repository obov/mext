import { memoryState, type AuditEvent, type MextState, type Principal } from "@obov/mext"

/** 테스트와 fixture (mext.config.ts) 가 같은 객체를 쓰도록 globalThis 에 둔다 */
export interface ParityState {
  /** config.audit.sink 가 받은 이벤트 */
  events: AuditEvent[]
  /** 로컬 실행 주체 (mext run). 테스트가 칸마다 정한다 */
  principal?: Principal
  /** URL 승인 (mext.md §4): config.state 가 위임하는 memoryState. 테스트가 칸마다 새로 만든다 */
  store: MextState
  /** approval.url.page 가 받은 승인 요청 id */
  pages: string[]
}

export const state: ParityState = ((globalThis as Record<string, unknown>).__mextParity ??= { events: [], store: memoryState(), pages: [] }) as ParityState

/** config.state: 칸마다 바뀌는 state.store 에 위임 (설정 객체는 그대로) */
export const mextState: MextState = {
  store: {
    get: (key) => state.store.store.get(key),
    set: (key, value, options) => state.store.store.set(key, value, options),
    delete: (key) => state.store.store.delete(key),
    take: (key) => state.store.store.take!(key),
  },
}
