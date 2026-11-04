import { randomUUID } from "node:crypto"

/** ctx.app: 프로세스당 1회 생성. 이 예제는 메모리 (실제 = DB). mext 의 state (task · 구독) 와는 별개 */
export interface DeployStatus {
  env: string
  state: "idle" | "running" | "deployed" | "cancelled"
  step: number
  steps: number
}

export interface Deploys {
  get(env: string): DeployStatus
  set(status: DeployStatus): void
}

/** GitHub 연결 (URL 모드 ctx.ask 데모). 실제 = OAuth 토큰 저장소 */
export interface GitHubConnections {
  connected(user: string): boolean
  /** 연결 페이지 URL. state = 이 사용자에 묶인 1회용 값 (route 가 사용자 일치를 확인하는 근거) */
  connectUrl(user: string): string
  /** route 가 호출. 맞는 state = 연결 완료 → 사용자, 없으면 undefined */
  complete(state: string): string | undefined
}

export function createDeploys(): Deploys {
  const statuses = new Map<string, DeployStatus>()
  return {
    get: (env) => statuses.get(env) ?? { env, state: "idle", step: 0, steps: 0 },
    set: (status) => void statuses.set(status.env, status),
  }
}

export function createGitHubConnections(baseUrl: string): GitHubConnections {
  const users = new Set<string>()
  const pending = new Map<string, string>()
  return {
    connected: (user) => users.has(user),
    connectUrl(user) {
      const state = randomUUID()
      pending.set(state, user)
      return `${baseUrl}/connect/github?state=${state}`
    },
    complete(state) {
      const user = pending.get(state)
      if (user === undefined) return undefined
      pending.delete(state)
      users.add(user)
      return user
    },
  }
}

declare module "@obov/mext" {
  interface MextApp {
    deploys: Deploys
    github: GitHubConnections
  }
}
