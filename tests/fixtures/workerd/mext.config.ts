import { defineConfig, unauthenticated, type FeedbackReport } from "@obov/mext"
import { durableObjectStore, type StateNamespace } from "./do-store.ts"

// workerd 시험 (tests/workerd.test.ts) 의 고정 예제. 데모 토큰 = 공개 값
export const TOKEN = "demo-workerd-token"

const publicUrl = process.env.PUBLIC_URL

// Durable Objects 바인딩 MEXT_STATE (specs/mext.md §10.1) = cloudflare:workers 의 env. mext 코드 분기 없이 도입 프로젝트 설정에서 읽는다.
// 다른 런타임 (Node · Bun) = import 실패 → 없음. 바인딩이 있는 서비스만 외부 store (isolate 간 URL 승인 · Tasks)
const workers = await import("cloudflare:workers").catch(() => undefined)
const stateNamespace = workers?.env.MEXT_STATE as StateNamespace | undefined

export default defineConfig({
  // /mcp · HTTP API: Bearer 필수 (없음 = 401 missing_token, 다른 값 = 401 invalid_token)
  auth({ authorization }) {
    if (authorization === undefined) throw unauthenticated("missing_token")
    if (authorization !== `Bearer ${TOKEN}`) throw unauthenticated("invalid_token")
    return { id: "workerd-bot", kind: "token", scopes: ["notes:write"] }
  },
  oauth: { authorizationServers: ["https://auth.example.com"] },
  // PUBLIC_URL = Worker 바인딩 (nodejs_compat 의 process.env). 없음 = 요청 URL origin
  ...(publicUrl !== undefined ? { server: { publicUrl } } : {}),
  api: { versions: { v1: { status: "current" } }, basePath: "/api" },
  // 외부 store 가 있을 때만: state + URL 승인 (approval url 은 store.take 필수). 없음 = 지금 동작 (state 없음 · 승인 = ask)
  ...(stateNamespace !== undefined
    ? {
        state: { store: durableObjectStore(stateNamespace) },
        approval: {
          surfaces: { mcp: "url" },
          url: { page: (id: string, { publicUrl: origin }: { publicUrl: URL | undefined }) => new URL(`approve/${id}`, origin ?? "http://localhost/").href },
        },
      }
    : {}),
  // sink 결과 id = 실패 영수증 (ref) 이 검증되어 연결됐는지 (specs/feedback.md §4).
  // 화면 오류 (feedback.view, §9.2) = 소스맵으로 해석한 frames · stale 여부
  feedback: {
    sink: (report: FeedbackReport) => ({
      status: "recorded",
      id:
        report.source === "view"
          ? `view:${JSON.stringify({ frames: report.report.frames ?? null, stale: report.context.view?.stale === true })}`
          : report.context.failure === undefined
            ? "unlinked"
            : `linked:${report.context.failure.command}:${report.context.failure.code}`,
    }),
    view: {},
  },
})
