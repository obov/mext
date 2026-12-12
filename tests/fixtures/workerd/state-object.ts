// 시험용 Durable Object: MextStore 저장소 (specs/mext.md §10.1 · §12.1). tests/fixtures/workerd/do-store.ts 가 RPC 로 부른다.
// 도입 프로젝트가 직접 만드는 어댑터의 예 (mext 는 DO 어댑터를 export 하지 않는다). MYA-353 (구독 · Events) 시험도 재사용.
// 원자성: DO 는 단일 스레드 + 저장소 연산 중 다른 이벤트를 받지 않는다 (input gate) → take 의 get + delete 사이에 끼어들 수 없다
import { DurableObject } from "cloudflare:workers"

interface Entry {
  value: string
  /** epoch ms. 지난 값 = 없음 (읽을 때 지운다) */
  expiresAt: number
}

export class MextStateObject extends DurableObject {
  async get(key: string): Promise<string | undefined> {
    return (await this.live(key))?.value
  }

  /** ttlMs 검사 = memoryState 와 같다 (양수만) */
  async set(key: string, value: string, ttlMs: number): Promise<void> {
    if (!(ttlMs > 0)) throw new RangeError("ttlMs must be a positive number")
    await this.ctx.storage.put<Entry>(key, { value, expiresAt: Date.now() + ttlMs })
  }

  async delete(key: string): Promise<void> {
    await this.ctx.storage.delete(key)
  }

  /** 원자적 get + delete */
  async take(key: string): Promise<string | undefined> {
    const entry = await this.live(key)
    if (entry !== undefined) await this.ctx.storage.delete(key)
    return entry?.value
  }

  /** 만료 값은 읽을 때만 지운다 (alarm · 주기 정리 없음 = 시험용. 실제 어댑터는 alarm 등으로 정리) */
  private async live(key: string): Promise<Entry | undefined> {
    const entry = await this.ctx.storage.get<Entry>(key)
    if (entry === undefined) return undefined
    if (entry.expiresAt <= Date.now()) {
      await this.ctx.storage.delete(key)
      return undefined
    }
    return entry
  }
}

// DO 만 담는 서비스 (handler.js 서비스가 cross-script 바인딩으로 쓴다). 직접 요청 = 404
export default {
  fetch: (): Response => new Response("mext state object", { status: 404 }),
}
