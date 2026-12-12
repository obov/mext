import { defineConfig, unauthenticated, type FeedbackReport } from "@obov/mext"

// workerd 시험 (tests/workerd.test.ts) 의 고정 예제. 데모 토큰 = 공개 값
export const TOKEN = "demo-workerd-token"

const publicUrl = process.env.PUBLIC_URL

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
