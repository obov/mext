/**
 * 예제 저장소 (메모리, 프로세스 하나). 할 일 = 주체 (principal.id) 별 목록.
 * 화면 HTML 에는 데이터가 없다 (specs/apps.md §4 내용 규칙): 목록은 도구 결과 (structuredContent) 로만 화면에 간다
 */

export interface Todo {
  id: string
  text: string
  done: boolean
}

interface Entry extends Todo {
  owner: string
}

export interface TodoStore {
  items: Map<string, Entry>
  /** 목록을 처음 본 주체 (예시 항목을 한 번만 넣는다) */
  seeded: Set<string>
  next: number
}

/** 모든 명령어 결과의 모양. 화면은 어느 명령어의 결과든 같은 함수로 그린다 */
export interface TodoList {
  items: Todo[]
  total: number
  done: number
}

export const MAX_ITEMS = 50

const SEED = [
  { text: "Open the todo view", done: true },
  { text: "Check an item in the view", done: false },
]

export function createStore(): TodoStore {
  return { items: new Map(), seeded: new Set(), next: 1 }
}

function insert(store: TodoStore, owner: string, text: string, done: boolean): Todo {
  const todo = { id: `t-${store.next++}`, text, done }
  store.items.set(todo.id, { ...todo, owner })
  return todo
}

/** 주체의 목록. 처음 보는 주체 = 예시 항목 2개 */
export function listOf(store: TodoStore, owner: string): TodoList {
  if (!store.seeded.has(owner)) {
    store.seeded.add(owner)
    for (const seed of SEED) insert(store, owner, seed.text, seed.done)
  }
  const items = [...store.items.values()].filter((e) => e.owner === owner).map(({ id, text, done }) => ({ id, text, done }))
  return { items, total: items.length, done: items.filter((t) => t.done).length }
}

/** 명령어 결과의 목록 = 주체의 목록 + 그 주체의 설정 (ctx.settings()) */
export async function listFor(ctx: { app: { todos: TodoStore }; principal: { id: string }; settings(): Promise<Record<string, unknown>> }): Promise<TodoList> {
  return arrange(listOf(ctx.app.todos, ctx.principal.id), await ctx.settings())
}

/** 설정 (mext.config.ts settings → ctx.settings()) 을 반영한 목록. total · done = 숨긴 항목 포함 전체 */
export function arrange(list: TodoList, settings: Record<string, unknown>): TodoList {
  let items = settings.hideCompleted === true ? list.items.filter((t) => !t.done) : list.items
  if (settings.order === "open-first") items = [...items.filter((t) => !t.done), ...items.filter((t) => t.done)]
  return { ...list, items }
}

export function add(store: TodoStore, owner: string, text: string): Todo | undefined {
  if (listOf(store, owner).total >= MAX_ITEMS) return undefined
  return insert(store, owner, text, false)
}

/** 항목의 주인. 없는 항목 = undefined */
export function ownerOf(store: TodoStore, id: string): string | undefined {
  return store.items.get(id)?.owner
}

export function toggle(store: TodoStore, id: string, done?: boolean): Todo {
  const entry = store.items.get(id)!
  entry.done = done ?? !entry.done
  return { id: entry.id, text: entry.text, done: entry.done }
}

export function remove(store: TodoStore, id: string): void {
  store.items.delete(id)
}

/** 주체의 완료 항목 삭제. 반환 = 지운 수 */
export function clearDone(store: TodoStore, owner: string): number {
  listOf(store, owner)
  let cleared = 0
  for (const [id, entry] of store.items) {
    if (entry.owner === owner && entry.done) {
      store.items.delete(id)
      cleared++
    }
  }
  return cleared
}

declare module "@obov/mext" {
  interface MextApp {
    todos: TodoStore
  }
}
