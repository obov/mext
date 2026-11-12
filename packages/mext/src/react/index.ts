import { useEffect, useMemo, useSyncExternalStore } from "react"
import { createAction, type Action, type ActionSnapshot } from "../action/index.ts"
import type { MextClient } from "../client/typed.ts"
import type { AnyCommands, CommandMap } from "../client/types.ts"

/**
 * React 어댑터 (specs/http.md §12): useSyncExternalStore 로 createAction 을 감싼다.
 * react = 선택 peerDependency (>= 18). @obov/mext 의 다른 entry 는 react 를 import 하지 않는다
 */

export type { Action, ActionRunOptions, ActionSnapshot, ActionStatus } from "../action/index.ts"

/** [스냅샷, action]. client · id 가 바뀌면 새 action. unmount = 진행 중 호출 취소 (task 는 서버에서 계속) */
export function useAction<C extends CommandMap<C> = AnyCommands, K extends keyof C & string = keyof C & string>(
  client: MextClient<C>,
  id: K,
): [ActionSnapshot<C[K]["input"], C[K]["output"]>, Action<C[K]["input"], C[K]["output"]>] {
  const action = useMemo(() => createAction(client, id), [client, id])
  const snapshot = useSyncExternalStore(action.subscribe, action.getSnapshot, action.getSnapshot)
  useEffect(() => () => action.cancel(), [action])
  return [snapshot, action]
}
