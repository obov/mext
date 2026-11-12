// mext inspect Apps 패널 (specs/apps.md §10.1 · §10.2). 브라우저 원본: mext inspect ui 가 시작할 때 도입 프로젝트의
// @modelcontextprotocol/ext-apps/app-bridge 와 함께 묶어 /apps.js 로 준다 (대상에 화면 명령어가 있을 때만 페이지가 읽는다).
// ui.html 의 페이지 스크립트 위에 얹는다: 전역 S · h · getJson · callOnce · readForm · renderCenter · toast · ask · jsonBlock 을 쓴다.
// 화면 = 신뢰하지 않는 코드: sandbox 출처 (다른 포트) 의 proxy 문서 안 불투명 출처 iframe. 화면 ↔ 패널 = postMessage (AppBridge) 만.
// 서버가 준 값은 textContent 로만 넣는다 (innerHTML 없음)
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge"

const tag = document.querySelector("script[data-mext-apps]")
const SANDBOX = tag.dataset.sandbox
/** 화면 생명주기 (순서). tools/call = inspector 의 호출 (나란히 진행) */
const STEPS = [
  ["resources/read", "UI resource read"],
  ["sandbox-proxy-ready", "sandbox proxy ready"],
  ["ui/initialize", "ui/initialize (appInfo · appCapabilities)"],
  ["host-context", "hostContext response"],
  ["initialized", "ui/notifications/initialized"],
  ["tool-input", "ui/notifications/tool-input"],
  ["tool-result", "ui/notifications/tool-result"],
]
/** 다음 단계가 이 시간 안에 오지 않으면 멈춘 단계로 강조 */
const STUCK_MS = 5000
const MESSAGE_LIMIT = 500
const TEARDOWN_MS = 2000

const P = { views: new Map(), session: null, tab: "lifecycle" }

/* ---------------------------------------------------------------- 뼈대 */

const style = document.createElement("style")
style.nonce = tag.nonce
style.textContent = `
#apps { border-top: 1px solid var(--line); background: var(--panel); height: 46vh; min-height: 0; display: flex; flex-direction: column; }
#apps[hidden] { display: none; }
#apps .apps-head { display: flex; align-items: center; gap: 8px; padding: 6px 14px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
#apps .apps-body { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr) 440px; }
#apps .apps-frame { overflow: auto; padding: 10px; background: var(--bg); }
#apps .apps-frame iframe { display: block; width: 100%; height: 320px; border: 1px solid var(--line); border-radius: 6px; background: #fff; }
#apps .apps-side { border-left: 1px solid var(--line); display: flex; flex-direction: column; min-height: 0; }
#apps .apps-pane { flex: 1; overflow: auto; padding: 8px; }
#apps .step { display: grid; grid-template-columns: 16px 230px 1fr; gap: 6px; padding: 3px 0; border-bottom: 1px solid var(--line); }
#apps .step.wait { color: var(--dim); }
#apps .step.stuck { color: var(--bad); font-weight: 600; }
#apps .step small { color: var(--dim); font-weight: 400; overflow-wrap: anywhere; }
#apps .msg summary { cursor: pointer; font-family: var(--mono); font-size: 12px; padding: 2px 0; }
#apps .msg summary .dir { display: inline-block; width: 64px; color: var(--dim); }
#apps .entry { border-bottom: 1px solid var(--line); padding: 6px 0; display: flex; flex-direction: column; gap: 4px; }
`
document.head.append(style)

const frameBox = h("div", { class: "apps-frame" })
const head = h("div", { class: "apps-head" })
const tabs = h("div", { class: "tabs" })
const pane = h("div", { class: "apps-pane" })
const dock = h("section", { id: "apps", hidden: true }, head, h("div", { class: "apps-body" }, frameBox, h("div", { class: "apps-side" }, tabs, pane)))
document.body.append(dock)

/* ---------------------------------------------------------------- 화면 명령어 목록 · 버튼 */

/** 호출 프로필에게 보이는 화면 도구 (_meta.ui). 프로필이 바뀌면 다시 읽는다 */
async function loadViews() {
  const profile = S.profile
  try {
    const body = await getJson(`/api/apps/views?as=${encodeURIComponent(profile)}`)
    if (profile !== S.profile) return
    P.views = new Map(body.ok ? body.views.map((view) => [view.tool, view]) : [])
  } catch {
    P.views = new Map()
  }
  decorate()
}

/** 가운데 명령어 화면의 호출 버튼 줄에 "Open view" (화면 있는 명령어만). renderCenter 가 다시 그릴 때마다 */
function decorate() {
  const actions = document.querySelector("#center .row.actions")
  if (!actions || actions.querySelector("[data-apps-open]")) return
  const view = P.views.get(S.selected)
  if (!view || typeof view.resourceUri !== "string") return
  const id = S.selected
  actions.append(
    h("button", { "data-apps-open": true, disabled: S.running !== null, title: `Call ${id} with this input and render its view (${view.resourceUri})`, onclick: () => void openView(id, view) }, `Open view as ${S.profile}`),
  )
}

new MutationObserver(decorate).observe(document.getElementById("center"), { childList: true })
document.getElementById("profile").addEventListener("change", () => void loadViews())
;(function waitForPage() {
  if (S.state && S.profile) void loadViews()
  else setTimeout(waitForPage, 100)
})()

/* ---------------------------------------------------------------- 열기 · 생명주기 */

const now = () => performance.now()

function mark(session, step, detail, bad) {
  if (session.steps.has(step)) return
  session.steps.set(step, { at: now(), ...(detail !== undefined ? { detail } : {}), ...(bad ? { bad: true } : {}) })
  render()
}

/** 입력 폼 값으로 호출 + UI 자원 read (같은 프로필) → sandbox 에 렌더 */
async function openView(tool, view) {
  let input
  try {
    input = readForm()
  } catch (error) {
    return toast(error.message)
  }
  await closeView()
  const profile = S.profile
  const session = { tool, profile, input, view, started: now(), steps: new Map(), messages: [], model: [], open: true }
  P.session = session
  dock.hidden = false
  frameBox.replaceChildren(h("div", { class: "muted" }, "Reading the UI resource…"))
  render()
  const call = runCall(session)
  let resource
  try {
    resource = await getJson(`/api/apps/resource?uri=${encodeURIComponent(view.resourceUri)}&as=${encodeURIComponent(profile)}`)
  } catch (error) {
    resource = { ok: false, errors: [error.message] }
  }
  if (P.session !== session) return
  const size = typeof resource.html === "string" ? `${new Blob([resource.html]).size} bytes` : "no content"
  mark(session, "resources/read", resource.ok ? `${resource.mimeType}, ${size}` : resource.errors.join("; "), !resource.ok)
  if (!resource.ok) {
    // 결과 없음 호출: 렌더하지 않고 이유 (§10.2)
    session.open = false
    frameBox.replaceChildren(h("div", { class: "note" }, `Not rendered: ${resource.errors.join("; ")}`))
    render()
    return
  }
  session.resource = resource
  await mount(session)
  await call
}

/** inspector 의 호출 (가운데 결과 카드 · 승인 확인 창 · 입력 요청 · 기록 그대로) */
async function runCall(session) {
  S.cards = []
  S.running = new AbortController()
  const signal = S.running.signal
  renderCenter()
  try {
    await callOnce(session.tool, session.input, session.profile, S.confirmed, signal)
  } finally {
    S.running = null
    renderCenter()
  }
  const card = S.cards[S.cards.length - 1]
  const record = card && card.record
  session.call = { at: now(), cancelled: signal.aborted || !record, record }
  if (P.session !== session) return
  render()
  deliver(session)
}

async function mount(session) {
  const meta = session.resource.meta || {}
  const iframe = h("iframe", { title: `${session.tool} view`, src: `${SANDBOX}/?host=${encodeURIComponent(location.origin)}&csp=${base64url(JSON.stringify(meta.csp || {}))}` })
  const allow = allowOf(meta.permissions)
  if (allow) iframe.setAttribute("allow", allow)
  frameBox.replaceChildren(iframe)
  session.iframe = iframe
  const bridge = new AppBridge(
    null,
    { name: "mext inspect", version: S.state.version },
    { openLinks: {}, downloadFile: {}, logging: {}, message: { text: {}, image: {}, resource: {}, resourceLink: {} }, updateModelContext: { text: {}, image: {}, resource: {}, resourceLink: {}, structuredContent: {} } },
    { hostContext: hostContext() },
  )
  session.bridge = bridge
  bridge.addEventListener("sandboxready", () => {
    mark(session, "sandbox-proxy-ready")
    void bridge.sendSandboxResourceReady({ html: session.resource.html, ...(meta.csp ? { csp: meta.csp } : {}), ...(meta.permissions ? { permissions: meta.permissions } : {}) })
  })
  bridge.addEventListener("initialized", () => {
    mark(session, "initialized")
    void bridge.sendToolInput({ arguments: session.input }).then(() => {
      mark(session, "tool-input")
      deliver(session)
    })
  })
  bridge.addEventListener("sizechange", ({ height }) => {
    if (typeof height === "number" && height > 0) iframe.style.height = `${Math.ceil(height)}px`
  })
  bridge.addEventListener("requestteardown", () => {
    note(session, "ui/notifications/request-teardown", {})
    void closeView()
  })
  // 모델 쪽 요청 = 표시만 (보내지 않는다). 링크 · 내려받기 = 확인 후 실행
  bridge.onmessage = async (params) => (note(session, "ui/message", params), {})
  bridge.onupdatemodelcontext = async (params) => (note(session, "ui/update-model-context", params), {})
  bridge.onopenlink = async (params) => {
    note(session, "ui/open-link", params)
    const url = String(params.url)
    const yes = /^https?:\/\//i.test(url) && (await ask({ title: "Open a link", body: [h("p", {}, `${session.tool} asks to open:`), jsonBlock(url)], buttons: [{ label: "Cancel", value: false }, { label: "Open in a new tab", value: true, primary: true }] }))
    if (yes) window.open(url, "_blank", "noopener,noreferrer")
    return yes ? {} : { isError: true }
  }
  bridge.ondownloadfile = async (params) => {
    note(session, "ui/download-file", params)
    const files = (params.contents || []).filter((c) => c.type === "resource" && c.resource)
    const yes = files.length > 0 && (await ask({ title: "Save a file", body: [h("p", {}, `${session.tool} asks to save ${files.length} file(s):`), jsonBlock(files.map((f) => f.resource.uri))], buttons: [{ label: "Cancel", value: false }, { label: "Save", value: true, primary: true }] }))
    if (yes) for (const file of files) save(file.resource)
    return yes ? {} : { isError: true }
  }
  bridge.onrequestdisplaymode = async () => ({ mode: "inline" })
  // 화면발 tools/call 중계는 아직 없다 (specs/apps.md §10.4)
  bridge.oncalltool = async (params) => {
    throw new Error(`mext inspect does not relay tools/call from views yet (${params.name})`)
  }

  const transport = new PostMessageTransport(iframe.contentWindow, iframe.contentWindow)
  const send = transport.send.bind(transport)
  transport.send = (message, options) => {
    record(session, "out", message)
    return send(message, options)
  }
  const listener = (event) => {
    if (event.source === iframe.contentWindow) record(session, "in", event.data)
  }
  window.addEventListener("message", listener)
  session.cleanup = () => window.removeEventListener("message", listener)
  await bridge.connect(transport)
}

/** 호출 결과 → 화면 (initialized · tool-input 뒤) */
function deliver(session) {
  if (!session.call || !session.steps.has("tool-input") || session.delivered || !session.bridge) return
  session.delivered = true
  if (session.call.cancelled) {
    void session.bridge.sendToolCancelled({ reason: "The call was cancelled in the inspector." }).then(() => mark(session, "tool-cancelled"))
    return
  }
  void session.bridge.sendToolResult(toolResultOf(session.call.record)).then(() => mark(session, "tool-result"))
}

/** 닫기 = ui/resource-teardown (응답 대기 TEARDOWN_MS) → iframe 제거. 기록은 남긴다 */
async function closeView() {
  const session = P.session
  if (!session || !session.open) return
  session.open = false
  if (session.bridge) {
    const started = now()
    // 답 = 성공 · 오류 (예: 화면이 처리기를 두지 않음 = Method not found) · 시간 초과
    const outcome = await Promise.race([
      session.bridge.teardownResource({}).then(
        () => ({ detail: `answered in ${Math.round(now() - started)} ms` }),
        (error) => ({ detail: `error: ${error.message}`, bad: true }),
      ),
      new Promise((resolve) => setTimeout(() => resolve({ detail: `no answer in ${TEARDOWN_MS} ms`, bad: true }), TEARDOWN_MS)),
    ])
    session.steps.set("teardown", { at: now(), ...outcome })
    await session.bridge.close().catch(() => {})
  }
  if (session.cleanup) session.cleanup()
  if (P.session === session) frameBox.replaceChildren(h("div", { class: "muted" }, "Closed."))
  render()
}

/** CallToolResult 그대로 = 기록의 tools/call 응답 (마지막 라운드). 없으면 (task 등) 결과 값으로 만든다 */
function toolResultOf(record) {
  for (let i = record.exchanges.length - 1; i >= 0; i--) {
    const exchange = record.exchanges[i]
    if (exchange.rpc !== "tools/call" || !exchange.response) continue
    const messages = Array.isArray(exchange.response.body) ? exchange.response.body : [exchange.response.body]
    for (let j = messages.length - 1; j >= 0; j--) {
      const result = messages[j] && messages[j].result
      if (result && typeof result === "object" && result.resultType !== "input_required" && result.resultType !== "task") return result
    }
  }
  if (record.ok) {
    const structured = record.value !== null && typeof record.value === "object" && !Array.isArray(record.value)
    return { content: [{ type: "text", text: JSON.stringify(record.value) }], ...(structured ? { structuredContent: record.value } : {}) }
  }
  return { isError: true, content: [{ type: "text", text: JSON.stringify(record.error) }] }
}

function hostContext() {
  return {
    theme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    displayMode: "inline",
    availableDisplayModes: ["inline"],
    platform: "web",
    locale: navigator.language,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    containerDimensions: { width: Math.max(200, frameBox.clientWidth - 20), maxHeight: 2000 },
  }
}

const FEATURES = { camera: "camera", microphone: "microphone", geolocation: "geolocation", clipboardWrite: "clipboard-write" }
function allowOf(permissions) {
  const names = Array.isArray(permissions) ? permissions : Object.keys(permissions || {})
  return names.map((name) => FEATURES[name]).filter(Boolean).join("; ")
}

function base64url(text) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function save(resource) {
  const bytes = typeof resource.blob === "string" ? Uint8Array.from(atob(resource.blob), (c) => c.charCodeAt(0)) : new TextEncoder().encode(resource.text || "")
  const link = h("a", { href: URL.createObjectURL(new Blob([bytes], { type: resource.mimeType || "application/octet-stream" })), download: String(resource.uri || "download").split("/").pop() || "download" })
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

/* ---------------------------------------------------------------- 메시지 기록 · 모델 쪽 요청 */

function record(session, direction, message) {
  if (P.session !== session || session.messages.length >= MESSAGE_LIMIT) return
  session.messages.push({ at: now(), direction, message })
  if (message && typeof message === "object") {
    if (direction === "in" && message.method === "ui/initialize") {
      session.initializeId = message.id
      const params = message.params || {}
      const app = params.appInfo ? `${params.appInfo.name} ${params.appInfo.version}` : "no appInfo"
      mark(session, "ui/initialize", `${app} · capabilities ${JSON.stringify(params.appCapabilities || {})}`)
    } else if (direction === "out" && session.initializeId !== undefined && message.id === session.initializeId && !message.method) {
      mark(session, "host-context", message.error ? `error: ${message.error.message}` : `protocol ${message.result && message.result.protocolVersion}`, Boolean(message.error))
    }
  }
  if (P.tab === "messages") renderPane()
}

function note(session, kind, params) {
  session.model.push({ at: now(), kind, params })
  render()
}

/* ---------------------------------------------------------------- 그리기 */

function render() {
  const session = P.session
  if (!session) return
  head.replaceChildren(
    h("strong", {}, "View"),
    h("code", {}, session.tool),
    h("span", { class: "muted" }, `as ${session.profile} · ${session.view.resourceUri}`),
    // _meta.ui.domain = 호스트별 형식이라 따르지 않는다 (sandbox 출처에 렌더). 선언값만 표시
    ...(session.resource && session.resource.meta && session.resource.meta.domain !== undefined
      ? [h("span", { class: "chip", title: "Host-specific; the inspector renders on its sandbox origin instead" }, `domain ${JSON.stringify(session.resource.meta.domain)}: not applied`)]
      : []),
    h("span", { class: "grow" }),
    h("button", { onclick: () => void openView(session.tool, session.view), disabled: S.running !== null }, "Reopen"),
    h("button", { onclick: () => void closeView(), disabled: !session.open }, "Close"),
    h("button", { onclick: () => (void closeView(), (dock.hidden = true)) }, "Hide"),
  )
  renderPane()
}

/** 탭 · 내용 (대기 중 단계의 경과 시간은 이것만 다시 그린다) */
function renderPane() {
  const session = P.session
  const since = (at) => `+${Math.round(at - session.started)} ms`
  const tab = (id, label) => h("button", { class: P.tab === id ? "on" : "", onclick: () => ((P.tab = id), renderPane()) }, label)
  tabs.replaceChildren(tab("lifecycle", "Lifecycle"), tab("messages", `Messages (${session.messages.length})`), tab("model", `For the model (${session.model.length})`))

  if (P.tab === "lifecycle") {
    const rows = []
    let previous = session.started
    let waiting = false
    for (const [id, label] of STEPS) {
      const step = session.steps.get(id === "tool-result" && session.steps.has("tool-cancelled") ? "tool-cancelled" : id)
      if (step) {
        rows.push(h("div", { class: `step${step.bad ? " stuck" : ""}` }, step.bad ? "✗" : "✓", h("span", {}, label, " ", h("small", {}, since(step.at), ` (${Math.round(step.at - previous)} ms)`)), h("small", {}, step.detail || "")))
        previous = step.at
      } else if (!waiting && session.open) {
        waiting = true
        // tool-result 는 tools/call 이 끝나야 온다
        const blocked = id === "tool-result" && !session.call
        const stuck = !blocked && now() - previous > STUCK_MS
        rows.push(h("div", { class: `step ${stuck ? "stuck" : "wait"}` }, "…", label, h("small", {}, blocked ? "waiting for tools/call" : `${stuck ? "stuck? " : ""}waiting ${Math.round((now() - previous) / 1000)} s`)))
      } else rows.push(h("div", { class: "step wait" }, "", label, ""))
    }
    const call = session.call
    rows.push(h("div", { class: "step" }, call ? (call.record && call.record.ok ? "✓" : "✗") : "…", h("span", {}, "tools/call (inspector)", call ? h("small", {}, ` ${since(call.at)}`) : ""), h("small", {}, call ? (call.cancelled ? "cancelled" : call.record.ok ? "ok" : call.record.error.code) : "running")))
    const teardown = session.steps.get("teardown")
    if (teardown) rows.push(h("div", { class: `step${teardown.bad ? " stuck" : ""}` }, teardown.bad ? "✗" : "✓", h("span", {}, "ui/resource-teardown ", h("small", {}, since(teardown.at))), h("small", {}, teardown.detail)))
    pane.replaceChildren(...rows)
  } else if (P.tab === "messages") {
    pane.replaceChildren(
      ...(session.messages.length ? session.messages.map((m) => h("details", { class: "msg" }, h("summary", {}, h("span", { class: "dir" }, m.direction === "in" ? "← view" : "→ view"), `${since(m.at)} ${label(m.message)}`), jsonBlock(m.message))) : [h("div", { class: "muted" }, "No messages yet.")]),
      ...(session.messages.length >= MESSAGE_LIMIT ? [h("div", { class: "muted" }, `Only the first ${MESSAGE_LIMIT} messages are kept.`)] : []),
    )
  } else {
    pane.replaceChildren(
      h("div", { class: "note" }, "What the view asked the host to give the model or the user. The inspector shows it here and sends nothing."),
      ...(session.model.length ? session.model.map((e) => h("div", { class: "entry" }, h("div", {}, h("code", {}, e.kind), " ", h("small", { class: "muted" }, since(e.at))), jsonBlock(e.params))) : [h("div", { class: "muted" }, "Nothing yet.")]),
    )
  }
}

function label(message) {
  if (!message || typeof message !== "object") return String(message)
  if (message.method) return `${message.method}${message.id !== undefined ? ` #${message.id}` : ""}`
  if (message.error) return `error #${message.id}: ${message.error.message}`
  return `result #${message.id}`
}

/** 아직 오지 않은 생명주기 단계가 있음 */
const waiting = (session) => session.open && STEPS.some(([id]) => !session.steps.has(id) && !(id === "tool-result" && session.steps.has("tool-cancelled")))

// 대기 중 단계의 경과 시간 · 멈춤 표시
setInterval(() => {
  if (P.session && waiting(P.session) && P.tab === "lifecycle" && !dock.hidden) renderPane()
}, 1000)
