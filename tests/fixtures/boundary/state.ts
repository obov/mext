import type { AuditEvent, Principal } from "@obov/mext"

/** 테스트와 fixture (mext.config.ts · 명령어) 가 같은 객체를 쓰도록 globalThis 에 둔다 */
export interface BoundaryState {
  /** config.audit.sink 가 받은 이벤트 */
  events: AuditEvent[]
  /** 로컬 실행 주체 (테스트가 정한다). 없음 = 전체 권한 · actor 없음 */
  principal?: Principal
  /** posts.publish 실행 횟수 */
  published: number
  /** posts.approve 실행 횟수 */
  approved: number
}

export const state: BoundaryState = ((globalThis as Record<string, unknown>).__mextBoundary ??= {
  events: [],
  published: 0,
  approved: 0,
}) as BoundaryState
