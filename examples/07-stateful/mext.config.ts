import { ANONYMOUS, defineConfig, memoryState, unauthenticated } from "@obov/mext"
import { createDeploys, createGitHubConnections } from "./app.ts"

export default defineConfig({
  // 단일 프로세스용 store · bus. tasks 확장 · resourceSubscriptions 가 켜진다.
  // 다중 인스턴스 = 도입 프로젝트가 구현한 { store, bus } (Redis 등)
  state: memoryState(),

  // MRTR requestState 서명 키 (32바이트 이상). 인스턴스 · 재시작을 넘는 ctx.ask 재시도에 필요. 없으면 MEXT_SECRET → 프로세스별 임의 키
  secret: process.env.APP_SECRET,

  app: () => ({
    deploys: createDeploys(),
    // URL 모드 ask 가 안내할 이 서버의 외부 주소 (routes/ 가 같은 서버에서 응답)
    github: createGitHubConnections(process.env.PUBLIC_URL ?? "http://127.0.0.1:3100"),
  }),

  // 데모 토큰: "Bearer demo-<name>" = 사용자 <name>. task 는 이 주체에 묶인다. 실제 토큰 검증은 03-auth-confirm
  auth({ authorization }) {
    if (authorization === undefined) return ANONYMOUS
    const user = /^Bearer\s+demo-([a-z0-9-]+)$/i.exec(authorization)?.[1]
    if (user === undefined) throw unauthenticated("invalid_token")
    return { id: user, kind: "token", scopes: [] }
  },
})
