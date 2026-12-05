/**
 * State (§12.1): 도입 프로젝트가 mext.config.ts 의 state 로 주입하는 저장소 · 메시지 버스.
 * 없으면 stateless. mext 는 인터페이스와 단일 프로세스용 memoryState() 만 제공한다 (Redis · DB 어댑터는 도입 프로젝트 몫).
 *
 * 값은 문자열 (mext 가 JSON 직렬화). mext 가 쓰는 키 · 채널은 "mext:" 접두.
 * 키마다 writer 가 하나라서 compare-and-set 이 필요 없다.
 */

export interface MextStore {
  get(key: string): Promise<string | undefined>
  /** ttlMs 후 만료 */
  set(key: string, value: string, options: { ttlMs: number }): Promise<void>
  delete(key: string): Promise<void>
  /**
   * 선택. 원자적 get + delete (Redis GETDEL). 만료 · 없음 = undefined.
   * URL 승인 (§4) 의 grant 소비에 필수: 같은 키를 여러 호출이 노린다
   */
  take?(key: string): Promise<string | undefined>
}

export interface MextBus {
  publish(channel: string, message: string): Promise<void>
  /** 반환 = 해제 */
  subscribe(channel: string, onMessage: (message: string) => void): Promise<() => Promise<void>>
}

export interface MextState {
  store: MextStore
  /** 선택. 없으면 인스턴스 간 전달 = store 폴링, 자원 구독 = 같은 프로세스만 */
  bus?: MextBus
}

/** mext 가 쓰는 store 키 · bus 채널 접두 */
export const STATE_KEY_PREFIX = "mext:"

export interface MemoryStateOptions {
  /** 시계 (테스트). 기본 Date.now */
  now?: () => number
}

/**
 * 단일 프로세스용 state (mext dev · stdio · 인스턴스 1개). 프로세스가 끝나면 사라진다.
 * 만료 = 읽을 때 판정 + set 때 주기적으로 정리
 */
export function memoryState(options: MemoryStateOptions = {}): Required<MextState> & { store: Required<MextStore> } {
  const now = options.now ?? Date.now
  const entries = new Map<string, { value: string; expiresAt: number }>()
  const channels = new Map<string, Set<(message: string) => void>>()
  let writes = 0

  const sweep = (): void => {
    const t = now()
    for (const [key, entry] of entries) if (entry.expiresAt <= t) entries.delete(key)
  }

  const store: Required<MextStore> = {
    async get(key) {
      const entry = entries.get(key)
      if (entry === undefined) return undefined
      if (entry.expiresAt <= now()) {
        entries.delete(key)
        return undefined
      }
      return entry.value
    },
    async set(key, value, { ttlMs }) {
      if (!(ttlMs > 0)) throw new RangeError("ttlMs must be a positive number")
      entries.set(key, { value, expiresAt: now() + ttlMs })
      if (++writes % 256 === 0) sweep()
    },
    async delete(key) {
      entries.delete(key)
    },
    async take(key) {
      const entry = entries.get(key)
      entries.delete(key)
      if (entry === undefined || entry.expiresAt <= now()) return undefined
      return entry.value
    },
  }

  const bus: MextBus = {
    async publish(channel, message) {
      for (const handler of [...(channels.get(channel) ?? [])]) {
        try {
          handler(message)
        } catch {
          // 구독자 예외는 발행자에게 전파하지 않는다 (다른 인스턴스의 구독자와 같은 의미)
        }
      }
    },
    async subscribe(channel, onMessage) {
      let set = channels.get(channel)
      if (set === undefined) channels.set(channel, (set = new Set()))
      const handler = (message: string): void => onMessage(message)
      set.add(handler)
      return async () => {
        set.delete(handler)
        if (set.size === 0) channels.delete(channel)
      }
    },
  }

  return { store, bus }
}

/** state 형식 검사. 틀리면 이유 문자열 */
export function stateProblem(value: unknown): string | undefined {
  if (!isObject(value)) return "state must be an object ({ store, bus? }), e.g. memoryState()"
  const { store, bus } = value as { store?: unknown; bus?: unknown }
  if (!isObject(store)) return "state.store must be an object with get · set · delete functions"
  const missing = ["get", "set", "delete"].filter((k) => typeof (store as Record<string, unknown>)[k] !== "function")
  if (missing.length > 0) return `state.store.${missing.join(" · ")} must be a function`
  const take = (store as Record<string, unknown>).take
  if (take !== undefined && typeof take !== "function") return "state.store.take must be a function"
  if (bus !== undefined) {
    if (!isObject(bus)) return "state.bus must be an object with publish · subscribe functions"
    const missingBus = ["publish", "subscribe"].filter((k) => typeof (bus as Record<string, unknown>)[k] !== "function")
    if (missingBus.length > 0) return `state.bus.${missingBus.join(" · ")} must be a function`
  }
  const extra = Object.keys(value).filter((k) => k !== "store" && k !== "bus")
  if (extra.length > 0) return `unknown state key${extra.length === 1 ? "" : "s"}: ${extra.join(", ")}`
  return undefined
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
