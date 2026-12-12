import type { MextStore } from "@obov/mext"

// Durable Objects 기반 MextStore (시험 fixture, specs/mext.md §10.1). DO 클래스 = state-object.ts 의 MextStateObject.
// 바인딩 (DurableObjectNamespace) 을 받아 이름 하나의 DO 인스턴스에 RPC. stub 은 호출마다 만든다 (요청을 넘어 I/O 객체를 들고 있지 않는다)

/** MextStateObject 의 RPC 메서드 */
export interface StateObjectStub {
  get(key: string): Promise<string | undefined>
  set(key: string, value: string, ttlMs: number): Promise<void>
  delete(key: string): Promise<void>
  take(key: string): Promise<string | undefined>
}

/** DurableObjectNamespace 중 쓰는 부분 */
export interface StateNamespace {
  idFromName(name: string): unknown
  get(id: unknown): StateObjectStub
}

/** name = DO 인스턴스 이름 (모든 키가 한 인스턴스. 키가 많으면 도입 프로젝트가 키로 나눈다) */
export function durableObjectStore(namespace: StateNamespace, name = "mext"): MextStore {
  const stub = (): StateObjectStub => namespace.get(namespace.idFromName(name))
  return {
    get: async (key) => await stub().get(key),
    set: async (key, value, { ttlMs }) => {
      await stub().set(key, value, ttlMs)
    },
    delete: async (key) => {
      await stub().delete(key)
    },
    take: async (key) => await stub().take(key),
  }
}
