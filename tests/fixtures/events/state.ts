import type { MextEvent } from "@obov/mext"

/** 테스트와 fixture (mext.config.ts) 가 같은 배열을 쓰도록 globalThis 에 둔다 (빌드 산출물 포함) */
export const state: { events: MextEvent[] } = ((globalThis as Record<string, unknown>).__mextEvents ??= { events: [] }) as {
  events: MextEvent[]
}
