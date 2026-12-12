// 시험 fixture 용 최소 타입 (@cloudflare/workers-types 를 들이지 않는다). 실제 모듈 = workerd 내장 "cloudflare:workers"
declare module "cloudflare:workers" {
  /** Worker 바인딩 (전역 범위에서도 읽힌다) */
  export const env: Record<string, unknown>

  export interface DurableObjectStorage {
    get<T = unknown>(key: string): Promise<T | undefined>
    put<T>(key: string, value: T): Promise<void>
    delete(key: string): Promise<boolean>
  }

  export interface DurableObjectState {
    readonly storage: DurableObjectStorage
  }

  export abstract class DurableObject<Env = unknown> {
    protected ctx: DurableObjectState
    protected env: Env
    constructor(ctx: DurableObjectState, env: Env)
  }
}
