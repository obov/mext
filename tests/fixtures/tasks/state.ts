/** 핸들러 실행 관찰용. 테스트와 fixture 가 같은 객체를 쓰도록 globalThis 에 둔다 */
export interface TasksState {
  /** jobs.wait 실행 횟수 (ask 이전 코드 = task 에서 1회) */
  waitStarted: number
  /** jobs.hang 이 signal abort 를 본 횟수 */
  aborted: number
  /** jobs.hang 이 본 abort reason (순서대로) */
  reasons: unknown[]
  /** 실행 중인 jobs.hang 을 값으로 끝낸다 (테스트가 호출) */
  release?: () => void
}

export const state: TasksState = ((globalThis as Record<string, unknown>).__mextTasks ??= {
  waitStarted: 0,
  aborted: 0,
  reasons: [],
}) as TasksState
