import type { EventStore } from "./store.ts"

/** 같은 프로세스의 append → worker 를 바로 깨운다 (지연 단축일 뿐, 놓쳐도 worker 주기가 처리한다) */
const listeners = new WeakMap<EventStore, Set<() => void>>()

export function watchAppends(store: EventStore, listener: () => void): () => void {
  let set = listeners.get(store)
  if (set === undefined) listeners.set(store, (set = new Set()))
  set.add(listener)
  return () => void set.delete(listener)
}

export function notifyAppend(store: EventStore): void {
  for (const listener of listeners.get(store) ?? []) {
    try {
      listener()
    } catch {
      // 깨우기 실패 = 주기 처리로 넘긴다
    }
  }
}
