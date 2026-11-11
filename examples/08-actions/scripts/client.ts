// 타입 client (@obov/mext/client) 로 같은 서버를 호출한다. 웹 앱 · 스크립트가 쓰는 방식.
//   npm run dev        (터미널 1, 또는 npm run demo)
//   npm run client     (터미널 2)
// 명령어 ID · 입력 · 반환 타입 = mext.gen.ts (명령어 정의를 그대로 따른다. 없는 ID · 틀린 입력 = 컴파일 오류)
import { createClient, isCallError } from "@obov/mext/client"
import { DEMO_TOKENS } from "../demo-tokens.ts"
import type { Commands } from "../mext.gen.ts"

const url = process.env.MEXT_URL ?? "http://127.0.0.1:3210/mcp"

/** 웹 앱의 편집자 세션. token = 요청마다 불리는 함수도 된다 (세션에서 꺼낸 값) */
const editor = createClient<Commands>({ url, token: DEMO_TOKENS.editor, clientInfo: { name: "studio-web", version: "1.0.0" } })
const agent = createClient<Commands>({ url, token: DEMO_TOKENS.agent, clientInfo: { name: "studio-agent", version: "1.0.0" } })

const me = await editor.call("whoami", {})
console.log(`editor   surface ${me.surface}, actor ${me.actor?.kind} ${me.actor?.id}`)

const draft = await editor.call("posts.create", { title: "Typed client demo" })
console.log(`create   ${draft.id} (${draft.status}, author ${draft.author})`)
await editor.call("posts.review", { id: draft.id })

// 에이전트: 검토 명령어는 없는 명령어이고, 게시는 확인 표시를 실어도 승인할 수 없다
const hidden = await agent.safeCall("posts.review", { id: draft.id })
console.log(`agent    posts.review  → ${hidden.ok ? "ok" : hidden.error.code}`)
const denied = await agent.safeCall("posts.publish", { id: draft.id }, { confirmed: true })
console.log(`agent    posts.publish → ${denied.ok ? "ok" : `${denied.error.code} (${String(denied.error.details?.reason)})`}`)

// 편집자: 확인 표시 없이 = APPROVAL_REQUIRED (unconfirmed). 웹 앱은 여기서 확인 창을 띄우고 confirmed: true 로 다시 호출한다
try {
  await editor.call("posts.publish", { id: draft.id })
} catch (error) {
  if (!isCallError(error)) throw error
  console.log(`editor   posts.publish → ${error.code} (${String(error.details?.reason)})`)
}
const published = await editor.call("posts.publish", { id: draft.id }, { confirmed: true })
console.log(`editor   posts.publish (confirmed) → ${published.status} by ${published.publishedBy}`)

// task · 진행률 · 입력 요청: format 을 주지 않으면 서버가 묻는다 (onInput 이 답한다)
const report = await editor.call(
  "reports.build",
  { steps: 3, delayMs: 1000 },
  {
    onProgress: (update) => console.log(`report   ${update.message ?? ""}`),
    onInput: (request) => (request.kind === "form" ? { action: "accept", content: { format: "summary" } } : false),
  },
)
console.log(`report   ${"text" in report ? report.text : JSON.stringify(report.rows)}`)

await editor.call("posts.remove", { id: draft.id }, { confirmed: true })
const log = await editor.call("audit.recent", { limit: 4 })
for (const event of log.events.toReversed()) console.log(`audit    ${event.outcome} ${event.command} (${event.surface}, ${event.principal})`)
