import { ANONYMOUS, defineConfig, unauthenticated } from "@obov/mext"

/** 로컬 데모 토큰 (공개 값). 배포 = wrangler secret put DEMO_TOKEN 으로 바꾼다 */
const LOCAL_DEMO_TOKEN = "demo-workers-token"

// Workers: vars · secret (텍스트 바인딩) 이 process.env 로 들어온다 (nodejs_compat). Node (mext dev · start) = 실행 환경변수
const publicUrl = process.env.PUBLIC_URL

export default defineConfig({
  // 토큰 없음 = anonymous (readOnly · scopes 없는 명령어만). 데모 토큰 = messages:write. 그 외 = 401
  auth({ authorization }) {
    if (authorization === undefined) return ANONYMOUS
    const token = /^Bearer\s+(\S+)$/i.exec(authorization)?.[1]
    // 요청 안에서 읽는다 (secret 교체가 다음 요청부터 반영)
    if (token === undefined || token !== (process.env.DEMO_TOKEN ?? LOCAL_DEMO_TOKEN)) throw unauthenticated("invalid_token")
    return { id: "demo-user", kind: "token", scopes: ["messages:write"] }
  },

  // 보호 자원 메타데이터 (RFC 9728). 401 의 resource_metadata 와 resource = server.publicUrl, 없으면 요청 URL origin
  oauth: {
    authorizationServers: ["https://auth.example.com"],
    scopesSupported: ["messages:write"],
  },

  // 커스텀 도메인 · 프록시 뒤 = PUBLIC_URL (wrangler.jsonc vars). 없음 = 요청 URL origin (*.workers.dev). X-Forwarded-* 는 보지 않는다
  ...(publicUrl !== undefined && publicUrl !== "" ? { server: { publicUrl } } : {}),

  // secret 은 적지 않는다: MEXT_SECRET (wrangler secret put) 을 읽는다. isolate 가 달라도 MRTR 재시도가 검증되게 필수
})
