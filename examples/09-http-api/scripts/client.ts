// 타입 client HTTP 모드로 두 버전을 호출한다 (브라우저 밖이라 쿠키를 직접 싣는다).
//   npm run dev        (터미널 1)
//   npm run client     (터미널 2)
// Commands<"v1"> · Commands<"v2"> = mext.gen.ts. 버전마다 입력 · 출력 타입이 다르다 (v1 = body, v2 = content · tags)
import { createClient, isCallError } from "@obov/mext/client"
import type { Commands } from "../mext.gen.ts"
import { schemas } from "../mext.schemas.gen.ts"

const base = process.env.NOTES_URL ?? "http://127.0.0.1:3290"

// 데모 로그인 → Set-Cookie 의 세션을 요청마다 싣는다 (브라우저 = 자동)
const login = await fetch(`${base}/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ user: "ada" }) })
const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!
const headers = { Cookie: cookie }

const v2 = createClient<Commands<"v2">>({ url: `${base}/api`, version: "v2", schemas, headers })
const v1 = createClient<Commands<"v1">>({ url: `${base}/api`, version: "v1", schemas, headers })

const me = await v2.call("whoami", {})
console.log(`whoami   ${me.id} (${me.role}, surface ${me.surface})`)

const created = await v2.call("notes.create", { title: "From v2", content: "content + tags", tags: ["demo"] })
console.log(`v2       notes.create → ${created.id} ${JSON.stringify(created)}`)

// v1 = 이전 계약 그대로 (body). 서버는 versions/v1/notes/create.ts 로 v2 를 거쳐 실행하고 v1 모양으로 돌려준다
const old = await v1.call("notes.create", { title: "From v1", body: "old field name" })
console.log(`v1       notes.create → ${old.id} ${JSON.stringify(old)}`)
console.log(`v1       notes.get    → ${JSON.stringify(await v1.call("notes.get", { id: created.id }))}`)

// 입력 검사 = 보내기 전 (schemas). 서버 왕복 없음
const invalid = await v2.safeCall("notes.create", { title: "", content: "x" })
if (!invalid.ok) console.log(`v2       notes.create (title "") → ${invalid.error.code} (source ${String(invalid.error.details.source)})`)

// 승인: 웹 표면 = client 방식. 확인 표시 없음 = APPROVAL_REQUIRED (unconfirmed) → 사람 확인 뒤 confirmed: true
try {
  await v2.call("notes.publish", { id: created.id })
} catch (error) {
  if (!isCallError(error)) throw error
  console.log(`v2       notes.publish → ${error.code} (${String(error.details.reason)})`)
}
const published = await v2.call("notes.publish", { id: created.id }, { confirmed: true })
console.log(`v2       notes.publish (confirmed) → ${published.status}`)
