/** 핸들러 실행 관찰용. 테스트와 fixture 가 같은 객체를 쓰도록 globalThis 에 둔다 */
export interface MrtrState {
  deleted: string[]
  invited: string[]
  started: number
  aborted: number
}

export const state: MrtrState = ((globalThis as Record<string, unknown>).__mextMrtr ??= {
  deleted: [],
  invited: [],
  started: 0,
  aborted: 0,
}) as MrtrState
