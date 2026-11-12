// 웹 앱 한 장: 타입 client (HTTP 모드, v2 고정) + UI 코어 (@obov/mext/action). 프레임워크 없음 (React = @obov/mext/react 의 useAction)
// 쿠키 세션 = 브라우저가 같은 출처 요청에 싣는다 (fetch 기본 credentials "same-origin"). client 에 토큰을 주지 않는다
import { createAction } from "@obov/mext/action"
import { createClient } from "@obov/mext/client"
import type { Commands } from "../mext.gen.ts"
import { schemas } from "../mext.schemas.gen.ts"

const client = createClient<Commands<"v2">>({ url: "/api", version: "v2", schemas, clientInfo: { name: "notes-web", version: "1.0.0" } })

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

async function refresh(): Promise<void> {
  const me = await client.call("whoami", {})
  $("me").textContent = me.role === null ? "not signed in (read only)" : `signed in as ${me.id} (${me.role})`
  const { notes } = await client.call("notes.list", {})
  const list = $("notes")
  list.replaceChildren(
    ...notes.map((note) => {
      const item = document.createElement("li")
      item.textContent = `${note.title} · ${note.status} · ${note.author} `
      if (note.status === "draft") item.append(publishButton(note.id))
      return item
    }),
  )
}

/** 게시 버튼 = notes.publish 의 action 하나. needsApproval = 확인 창 (web 표면 = client 방식 승인) */
function publishButton(id: string): HTMLButtonElement {
  const button = document.createElement("button")
  button.textContent = "Publish"
  const publish = createAction(client, "notes.publish")
  publish.subscribe(() => {
    const state = publish.getSnapshot()
    button.disabled = state.status === "running"
    if (state.status === "needsApproval") {
      if (window.confirm(`Publish note ${id}?`)) publish.confirm()
      else publish.cancel()
    }
    if (state.status === "error") button.textContent = `Publish (${state.error?.code})`
    if (state.status === "done") void refresh()
  })
  button.onclick = () => void publish.run({ id })
  return button
}

const create = createAction(client, "notes.create")
create.subscribe(() => {
  const state = create.getSnapshot()
  const status = $("create-status")
  status.className = state.status === "error" ? "error" : "muted"
  // 입력 검사 실패 = 요청 전 (details.source "client"), 권한 부족 등 = 서버 응답
  status.textContent =
    state.status === "error" ? `${state.error?.code}: ${state.error?.message}` : state.status === "done" ? "created" : state.status === "running" ? "saving…" : ""
  if (state.status === "done") void refresh()
})

$<HTMLFormElement>("create").onsubmit = (event) => {
  event.preventDefault()
  const form = new FormData(event.target as HTMLFormElement)
  const text = (name: string): string => {
    const value = form.get(name)
    return typeof value === "string" ? value : ""
  }
  void create.run({ title: text("title"), content: text("content") })
}

$<HTMLFormElement>("login").onsubmit = async (event) => {
  event.preventDefault()
  const user = new FormData(event.target as HTMLFormElement).get("user")
  await fetch("/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ user }) })
  await refresh()
}

$("logout").onclick = async () => {
  await fetch("/logout", { method: "POST" })
  await refresh()
}

void refresh()
