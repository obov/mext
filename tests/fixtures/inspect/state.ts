/** 테스트와 명령어가 같은 객체를 쓰도록 globalThis 에 둔다 */
export interface InspectState {
  posts: Map<string, { id: string; title: string; status: string }>
  ran: string[]
}

export const state: InspectState = ((globalThis as Record<string, unknown>).__mextInspect ??= { posts: new Map(), ran: [] }) as InspectState
