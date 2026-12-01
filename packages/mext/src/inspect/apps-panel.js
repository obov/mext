// mext inspect Apps 패널 (specs/apps.md §10.1 · §10.2). 브라우저 원본: mext inspect ui 가 시작할 때 도입 프로젝트의
// @modelcontextprotocol/ext-apps/app-bridge 와 함께 묶어 /apps.js 로 준다 (대상에 화면 명령어가 있을 때만 페이지가 읽는다).
// ui.html 의 페이지 스크립트 위에 얹는다: 전역 S · h · getJson · postJson · stream · involved · callOnce · askInput · auditFor · auditLine · readForm · renderCenter · toast · ask · jsonBlock 을 쓴다.
// 화면 = 신뢰하지 않는 코드: sandbox 출처 (다른 포트) 의 proxy 문서 안 불투명 출처 iframe. 화면 ↔ 패널 = postMessage (AppBridge) 만.
// 서버가 준 값은 textContent 로만 넣는다 (innerHTML 없음)
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge"
import { createHostFile, fileInput, handleHostResource, isHostResourceRequest, RESOURCE_META_KEY } from "./host-resource.js"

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

/** sessions = 패널에 나란히 있는 화면 (프로필별 미리보기 = 여러 개, §10.6). session = 탭이 보여 주는 화면 */
const P = { views: new Map(), sessions: [], session: null, tab: "lifecycle", viewCall: false }
const live = (session) => P.sessions.includes(session)

/* ---------------------------------------------------------------- 호스트 환경 (§10.3) */

/** containerDimensions 프리셋. panel = 패널 폭 · 최대 높이 */
const SIZES = {
  panel: { label: "Panel width", dims: (session) => ({ width: Math.max(200, (session ? session.frame.clientWidth : frameBox.clientWidth - 20)), maxHeight: 2000 }) },
  phone: { label: "Phone 375 × max 667", dims: () => ({ width: 375, maxHeight: 667 }) },
  tablet: { label: "Tablet 768 × max 1024", dims: () => ({ width: 768, maxHeight: 1024 }) },
  fixed: { label: "Fixed 600 × 400", dims: () => ({ width: 600, height: 400 }) },
}
const DISPLAY_MODES = ["inline", "fullscreen", "pip"]
const PLATFORMS = ["web", "desktop", "mobile"]
/** "" = 브라우저 값 */
const LOCALES = ["", "en-US", "ko-KR", "ja-JP", "de-DE"]
const ZONES = ["", "UTC", "Asia/Seoul", "America/New_York", "Europe/Berlin"]
/** styles 기본 변수 세트 (사양 McpUiStyleVariableKey 중 색 · 글꼴 · 모서리). theme 를 따른다, none = 변수 없음 */
const STYLE_SETS = {
  light: {
    "--color-background-primary": "#ffffff", "--color-background-secondary": "#f6f7f9", "--color-background-tertiary": "#eef1f5", "--color-background-inverse": "#1c2128",
    "--color-background-info": "#e3edff", "--color-background-danger": "#fdecea", "--color-background-success": "#e7f5ea", "--color-background-warning": "#fff4d6",
    "--color-text-primary": "#1c2128", "--color-text-secondary": "#4b5563", "--color-text-tertiary": "#667085", "--color-text-inverse": "#ffffff",
    "--color-text-info": "#2f6feb", "--color-text-danger": "#c62828", "--color-text-success": "#1a7f37", "--color-text-warning": "#9a6700",
    "--color-border-primary": "#dfe3e8", "--color-border-secondary": "#eef1f5", "--color-ring-primary": "#2f6feb",
    "--font-sans": "system-ui, -apple-system, 'Segoe UI', sans-serif", "--font-mono": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "--border-radius-sm": "4px", "--border-radius-md": "6px", "--border-radius-lg": "10px", "--border-radius-full": "9999px",
  },
  dark: {
    "--color-background-primary": "#171b21", "--color-background-secondary": "#0f1216", "--color-background-tertiary": "#222830", "--color-background-inverse": "#e6e9ee",
    "--color-background-info": "#1d2a44", "--color-background-danger": "#3a1d1d", "--color-background-success": "#16301f", "--color-background-warning": "#3a2f12",
    "--color-text-primary": "#e6e9ee", "--color-text-secondary": "#b3bcc8", "--color-text-tertiary": "#8b96a5", "--color-text-inverse": "#0b1220",
    "--color-text-info": "#5b93ff", "--color-text-danger": "#ff7b72", "--color-text-success": "#4cc26b", "--color-text-warning": "#e3b341",
    "--color-border-primary": "#2a313a", "--color-border-secondary": "#222830", "--color-ring-primary": "#5b93ff",
    "--font-sans": "system-ui, -apple-system, 'Segoe UI', sans-serif", "--font-mono": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "--border-radius-sm": "4px", "--border-radius-md": "6px", "--border-radius-lg": "10px", "--border-radius-full": "9999px",
  },
}
P.host = {
  theme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
  displayMode: "inline",
  size: "panel",
  locale: "",
  timeZone: "",
  platform: "web",
  styles: "theme",
  /** 화면을 띄우는 호출 (tools/call) 에 MCP Apps 선언 (선언 제어) */
  declare: true,
  /** hostContext["openai/deepLink"] 의 app-relative URL (specs/extensions.md §7). "" = 없음 */
  deepLink: "",
}
/** file entrypoint 로 연 파일 순번 (host-resource://mext-inspect/<n>) */
let fileSeq = 0

// 선언 제어: 화면을 띄우는 호출만 /api/call 에 apps 를 싣는다 (페이지의 stream 을 감싼다. 다른 호출 = 그대로)
const pageStream = window.stream
window.stream = (path, body, signal) => pageStream(path, P.viewCall && path === "/api/call" ? { ...body, apps: P.host.declare } : body, signal)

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
#apps .apps-frame.multi { display: grid; gap: 10px; align-items: start; }
#apps .apps-col { min-width: 0; }
#apps .apps-col-head { display: block; width: 100%; text-align: left; margin-bottom: 6px; }
#apps .apps-col-head[hidden] { display: none; }
#apps .apps-col-head.on { border-color: var(--accent); }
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
  const names = involved()
  // file entrypoint (ChatGPT Desktop): 로컬 파일 → FileInput 으로 호출 · 화면의 host-resource:// 요청은 inspector 가 처리
  const extensions = Array.isArray(view.fileExtensions) ? view.fileExtensions : []
  const picker = extensions.length
    ? h("input", {
        type: "file",
        accept: extensions.join(","),
        hidden: true,
        onchange: (event) => {
          const picked = event.target.files && event.target.files[0]
          event.target.value = ""
          void openFile(id, view, picked)
        },
      })
    : null
  actions.append(
    h("button", { "data-apps-open": true, disabled: S.running !== null, title: `Call ${id} with this input and render its view (${view.resourceUri})`, onclick: () => void openView(id, view) }, `Open view as ${S.profile}`),
    ...(picker
      ? [picker, h("button", { "data-apps-open-file": true, disabled: S.running !== null, title: `Open a ${extensions.join(" · ")} file with ${id} (file entrypoint, ChatGPT Desktop only)`, onclick: () => picker.click() }, `Open a file (${extensions.join(" · ")})`)]
      : []),
    ...(names.length > 1
      ? [h("button", { "data-apps-open-all": true, disabled: S.running !== null, title: `Call ${id} as each profile and render the views side by side`, onclick: () => void openViews(id, view, names) }, `Open views as ${names.join(", ")}`)]
      : []),
  )
}

new MutationObserver(decorate).observe(document.getElementById("center"), { childList: true })
document.getElementById("profile").addEventListener("change", () => void loadViews())
;(function waitForPage() {
  if (S.state && S.profile) void loadViews().then(() => (AUTO ? openRecorded() : undefined))
  else setTimeout(waitForPage, 100)
})()

/* ---------------------------------------------------------------- 열기 · 생명주기 */

const now = () => performance.now()

function mark(session, step, detail, bad) {
  if (session.steps.has(step)) return
  session.steps.set(step, { at: now(), ...(detail !== undefined ? { detail } : {}), ...(bad ? { bad: true } : {}) })
  if (step === "tool-result" && session.auto) session.auto.textContent = "ready"
  render()
}

/**
 * 자동 모드 (§10.9, ui.html AUTO): 시나리오 실행기가 부른 호출 기록으로 화면을 띄운다 (다시 호출하지 않는다).
 * 상태 = #mext-view-status 글자 loading → ready (tool-result 전달) | failed: <이유>
 */
async function openRecorded() {
  const status = h("output", { id: "mext-view-status", hidden: true }, "loading")
  document.body.append(status)
  const fail = (reason) => {
    status.textContent = `failed: ${reason}`
  }
  try {
    const view = P.views.get(AUTO.view)
    if (!view || typeof view.resourceUri !== "string") return fail(`${AUTO.view} is not a view tool for ${S.profile} (_meta.ui.resourceUri)`)
    const record = (await getJson("/api/history")).find((r) => r.id === AUTO.record)
    if (!record) return fail(`call record ${AUTO.record} not found`)
    const session = newSession(AUTO.view, view, S.profile, record.input)
    session.auto = status
    start([session])
    session.call = { at: now(), cancelled: false, record }
    session.callDone = Promise.resolve()
    let resource
    try {
      resource = await getJson(`/api/apps/resource?uri=${encodeURIComponent(view.resourceUri)}&as=${encodeURIComponent(session.profile)}`)
    } catch (error) {
      resource = { ok: false, errors: [error.message] }
    }
    await present(session, resource)
  } catch (error) {
    fail(error.message)
  }
}

/** 입력 폼 값으로 호출 + UI 자원 read (같은 프로필) → sandbox 에 렌더 */
async function openView(tool, view) {
  let input
  try {
    input = readForm()
  } catch (error) {
    return toast(error.message)
  }
  await closeAll()
  const session = newSession(tool, view, S.profile, input)
  start([session])
  const call = runCall(session)
  session.callDone = call
  let resource
  try {
    resource = await getJson(`/api/apps/resource?uri=${encodeURIComponent(view.resourceUri)}&as=${encodeURIComponent(session.profile)}`)
  } catch (error) {
    resource = { ok: false, errors: [error.message] }
  }
  if (!live(session)) return
  await present(session, resource)
  await call
}

/**
 * file entrypoint 모의 열기 (specs/extensions.md §7): 파일 → 메모리 사본 (host-resource://mext-inspect/<n>) → FileInput 으로 같은 호출 경로 ·
 * tool-input 같은 인자. 화면의 그 URI read · subscribe · openai/resources/write = inspector 가 응답 (서버로 보내지 않는다)
 */
async function openFile(tool, view, picked) {
  if (!picked) return
  const file = createHostFile({ name: picked.name, bytes: await picked.arrayBuffer(), mimeType: picked.type || undefined, n: ++fileSeq })
  await closeAll()
  const session = newSession(tool, view, S.profile, fileInput(file))
  session.file = file
  start([session])
  const call = runCall(session)
  session.callDone = call
  let resource
  try {
    resource = await getJson(`/api/apps/resource?uri=${encodeURIComponent(view.resourceUri)}&as=${encodeURIComponent(session.profile)}`)
  } catch (error) {
    resource = { ok: false, errors: [error.message] }
  }
  if (!live(session)) return
  await present(session, resource)
  await call
}

/**
 * 프로필별 미리보기 (§10.6): 같은 입력 · 같은 hostContext 로 프로필마다 화면을 나란히. 호출 = POST /api/apps/preview (프로필마다 기록).
 * 그 프로필에게 없는 도구 = 렌더 없이 이유. 화면마다 자기 AppBridge · iframe, 화면의 호출 = 그 화면의 프로필로
 */
async function openViews(tool, view, profiles) {
  let input
  try {
    input = readForm()
  } catch (error) {
    return toast(error.message)
  }
  await closeAll()
  const sessions = profiles.map((profile) => newSession(tool, view, profile, input))
  start(sessions)
  let body
  try {
    body = await postJson("/api/apps/preview", { tool, input, as: profiles, confirmed: S.confirmed })
  } catch (error) {
    for (const session of sessions) stop(session, `Preview failed: ${error.message}`)
    return render()
  }
  await Promise.all(
    body.previews.map(async (preview) => {
      const session = sessions.find((s) => s.profile === preview.profile)
      if (!session || !live(session)) return
      if (!preview.listed) {
        session.missing = preview.reason || (preview.error && preview.error.message) || "Not listed."
        return stop(session, `No tool for ${session.profile}: ${session.missing}`)
      }
      session.call = { at: now(), cancelled: false, record: preview.record, result: preview.result }
      session.callDone = Promise.resolve()
      if (!preview.resource) return stop(session, `${tool} has no _meta.ui.resourceUri for ${session.profile}.`)
      await present(session, preview.resource)
    }),
  )
  render()
}

function newSession(tool, view, profile, input) {
  const session = { tool, profile, input, view, readOnly: S.info ? S.info.readOnly : undefined, started: now(), steps: new Map(), messages: [], model: [], calls: [], violations: [], hostResource: [], relays: new AbortController(), open: true }
  session.frame = h("div", { class: "apps-slot" }, h("div", { class: "muted" }, "Reading the UI resource…"))
  session.label = h("button", { class: "apps-col-head", onclick: () => ((P.session = session), render()) })
  session.col = h("div", { class: "apps-col" }, session.label, session.frame)
  return session
}

/** 화면들을 패널에 (여러 개 = 나란히). 탭 = 첫 화면 */
function start(sessions) {
  P.sessions = sessions
  P.session = sessions[0]
  frameBox.classList.toggle("multi", sessions.length > 1)
  frameBox.style.gridTemplateColumns = sessions.length > 1 ? `repeat(${sessions.length}, minmax(0, 1fr))` : ""
  frameBox.replaceChildren(...sessions.map((s) => s.col))
  dock.hidden = false
  render()
}

/** 렌더하지 않는 화면: 이유만 */
function stop(session, reason) {
  session.open = false
  if (session.auto) session.auto.textContent = `failed: ${reason}`
  session.frame.replaceChildren(h("div", { class: "note" }, reason))
  render()
}

/** UI 자원 read 결과 → 생명주기 첫 단계 · 렌더 (결과 없음 호출 = 렌더하지 않고 이유, §10.2) */
async function present(session, resource) {
  const size = typeof resource.html === "string" ? `${new Blob([resource.html]).size} bytes` : "no content"
  const warned = resource.warnings && resource.warnings.length ? ` · ${resource.warnings.length} CSP warning(s), see the CSP tab` : ""
  mark(session, "resources/read", resource.ok ? `${resource.mimeType}, ${size}${warned}` : resource.errors.join("; "), !resource.ok)
  if (!resource.ok) return stop(session, `Not rendered: ${resource.errors.join("; ")}`)
  session.resource = resource
  await mount(session)
}

/** inspector 의 호출 (가운데 결과 카드 · 승인 확인 창 · 입력 요청 · 기록 그대로) */
async function runCall(session) {
  S.cards = []
  S.running = new AbortController()
  const signal = S.running.signal
  renderCenter()
  P.viewCall = true
  try {
    await callOnce(session.tool, session.input, session.profile, S.confirmed, signal)
  } finally {
    P.viewCall = false
    S.running = null
    renderCenter()
  }
  const card = S.cards[S.cards.length - 1]
  const record = card && card.record
  session.call = { at: now(), cancelled: signal.aborted || !record, record }
  if (!live(session)) return
  render()
  deliver(session)
}

async function mount(session) {
  const meta = session.resource.meta || {}
  // CSP · allow = sandbox 서버가 선언값으로 만든다 (§10.5). 바깥 iframe allow = 서버가 계산한 같은 값
  const params = `host=${encodeURIComponent(location.origin)}&csp=${base64url(JSON.stringify(meta.csp || {}))}&permissions=${base64url(JSON.stringify(meta.permissions || {}))}`
  const iframe = h("iframe", { title: `${session.tool} view`, src: `${SANDBOX}/?${params}` })
  if (session.resource.allow) iframe.setAttribute("allow", session.resource.allow)
  session.frame.replaceChildren(iframe)
  session.iframe = iframe
  const bridge = new AppBridge(
    null,
    { name: "mext inspect", version: S.state.version },
    {
      openLinks: {}, downloadFile: {}, logging: {}, serverTools: {}, message: { text: {}, image: {}, resource: {}, resourceLink: {} }, updateModelContext: { text: {}, image: {}, resource: {}, resourceLink: {}, structuredContent: {} },
      // file entrypoint 로 연 화면 = 호스트 자원 API 광고 (OpenAI MCP extensions)
      ...(session.file ? { experimental: { [RESOURCE_META_KEY]: {} } } : {}),
    },
    { hostContext: hostContext(session) },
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
    session.height = height
    applySize(session)
  })
  bridge.addEventListener("requestteardown", () => {
    note(session, "ui/notifications/request-teardown", {})
    void closeView(session)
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
  // 화면이 요청한 표시 방식 = 지원하는 값이면 바꾸고 알린다
  bridge.onrequestdisplaymode = async (params) => {
    note(session, "ui/request-display-mode", params)
    if (DISPLAY_MODES.includes(params.mode)) setHost({ displayMode: params.mode })
    return { mode: P.host.displayMode }
  }
  // 화면발 tools/call = inspector 가 호스트로서 중계 (visibility · 기록 via view · 감사 연결, specs/apps.md §10.4)
  bridge.oncalltool = (params) => relay(session, params)

  const transport = new PostMessageTransport(iframe.contentWindow, iframe.contentWindow)
  const send = transport.send.bind(transport)
  transport.send = (message, options) => {
    record(session, "out", message)
    return send(message, options)
  }
  // host-resource:// 요청 = bridge (서버 중계) 에 넘기지 않고 inspector 가 응답 (ChatGPT 가 가로채는 것과 같다)
  let inbound
  Object.defineProperty(transport, "onmessage", {
    configurable: true,
    get: () => (inbound ? intercept : undefined),
    set: (handler) => {
      inbound = handler
    },
  })
  const intercept = (message, extra) => {
    if (!isHostResourceRequest(message)) return inbound(message, extra)
    const { response, notification, problem } = handleHostResource(session.file, message)
    session.hostResource.push({ at: now(), method: message.method, ok: !response.error && !problem, ...(problem ? { problem } : {}) })
    void transport.send(response).then(() => (notification ? transport.send(notification) : undefined))
    render()
  }
  const listener = (event) => {
    if (event.source !== iframe.contentWindow) return
    const violation = event.data && typeof event.data === "object" ? event.data["mext/csp-violation"] : undefined
    if (violation && typeof violation === "object") return violated(session, violation)
    record(session, "in", event.data)
  }
  window.addEventListener("message", listener)
  session.cleanup = () => window.removeEventListener("message", listener)
  applySize(session)
  await bridge.connect(transport)
}

/** iframe 크기 = 표시 방식 · containerDimensions · 화면이 알린 높이 (size-changed) */
function applySize(session) {
  const iframe = session.iframe
  if (!iframe) return
  const dims = SIZES[P.host.size].dims(session)
  const mode = P.host.displayMode
  iframe.style.width = mode === "pip" ? "320px" : mode === "fullscreen" || P.host.size === "panel" ? "100%" : `${dims.width}px`
  let height = typeof session.height === "number" && session.height > 0 ? Math.ceil(session.height) : 320
  if (dims.height !== undefined) height = dims.height
  else if (mode === "fullscreen") height = Math.max(height, frameBox.clientHeight - 24)
  else if (dims.maxHeight !== undefined) height = Math.min(height, dims.maxHeight)
  if (mode === "pip") height = Math.min(height, 240)
  iframe.style.height = `${height}px`
}

/** 호스트 환경을 바꾼다 → 크기 반영 + ui/notifications/host-context-changed (바뀐 값만, 다시 렌더하지 않는다) */
function setHost(change) {
  Object.assign(P.host, change)
  for (const session of P.sessions) {
    if (!session.open || !session.bridge) continue
    applySize(session)
    session.bridge.setHostContext(hostContext(session))
  }
  renderPane()
}

/** 호출 결과 → 화면 (initialized · tool-input 뒤) */
function deliver(session) {
  if (!session.call || !session.steps.has("tool-input") || session.delivered || !session.bridge) return
  session.delivered = true
  if (session.call.cancelled) {
    void session.bridge.sendToolCancelled({ reason: "The call was cancelled in the inspector." }).then(() => mark(session, "tool-cancelled"))
    return
  }
  void session.bridge.sendToolResult(session.call.result || toolResultOf(session.call.record)).then(() => mark(session, "tool-result"))
}

/** 닫기 = ui/resource-teardown (응답 대기 TEARDOWN_MS) → iframe 제거. 기록은 남긴다 */
async function closeView(session = P.session) {
  if (!session || !session.open) return
  session.open = false
  session.relays.abort()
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
  if (live(session)) session.frame.replaceChildren(h("div", { class: "muted" }, "Closed."))
  render()
}

const closeAll = () => Promise.all(P.sessions.map((session) => closeView(session)))

/**
 * 화면의 tools/call → POST /api/apps/call (같은 프로필, 부모 = 화면을 띄운 호출). 입력 요청 = 입력 창, 승인 필요 (unconfirmed) = 확인 창 →
 * 예 = 확인 표시로 다시. 화면에 주는 것 = 최종 CallToolResult (거부 · 오류 = isError)
 */
async function relay(session, params, confirmed = AUTO ? AUTO.confirmed : false) {
  const entry = { at: now(), tool: params.name, arguments: params.arguments || {}, confirmed, record: null, result: null }
  session.calls.push(entry)
  renderPane()
  // 화면을 띄운 호출이 아직 진행 중이면 끝날 때까지 (부모 기록 id)
  await session.callDone
  const parent = session.call && session.call.record ? session.call.record.id : undefined
  try {
    const body = { tool: entry.tool, arguments: entry.arguments, as: session.profile, confirmed, ...(parent !== undefined ? { parent } : {}) }
    for await (const event of stream("/api/apps/call", body, session.relays.signal)) {
      if (event.type === "start") entry.call = event.call
      else if (event.type === "input") {
        const answer = await askInput(session.profile, entry.tool, event.request)
        await postJson("/api/call/input", { call: entry.call, request: event.request.id, answer })
      } else if (event.type === "record") entry.record = event.record
      else if (event.type === "result") entry.result = event.result
    }
  } catch (error) {
    entry.failed = session.relays.signal.aborted ? "Cancelled: the view was closed." : error.message
  }
  renderPane()
  const error = entry.record && !entry.record.ok ? entry.record.error : null
  if (error && error.code === "APPROVAL_REQUIRED" && error.reason === "unconfirmed" && !confirmed && session.open) {
    const yes = await ask({
      title: "Confirmation required",
      body: [h("p", {}, `The view calls ${entry.tool} as ${session.profile} with:`), jsonBlock(entry.arguments), h("p", { class: "muted" }, "The server asked for a person's confirmation. “Yes” sends the same call again with the confirmation mark; the view gets that result.")],
      buttons: [{ label: "No", value: false }, { label: "Yes, run it", value: true, primary: true }],
    })
    if (yes) return relay(session, params, true)
  }
  return entry.result || { isError: true, content: [{ type: "text", text: entry.failed || "The inspector could not relay the call." }] }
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

function hostContext(session) {
  const host = P.host
  return {
    theme: host.theme,
    displayMode: host.displayMode,
    availableDisplayModes: DISPLAY_MODES,
    platform: host.platform,
    locale: host.locale || navigator.language,
    timeZone: host.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone,
    containerDimensions: SIZES[host.size].dims(session),
    ...(host.styles === "none" ? {} : { styles: { variables: STYLE_SETS[host.theme] } }),
    // OpenAI deep link (global entrypoint): app-relative URL
    ...(host.deepLink ? { "openai/deepLink": { url: host.deepLink } } : {}),
  }
}

/** deep link 값 검사: "/" 로 시작 · fragment 없음 (OpenAI MCP extensions "Deep Links"). "" = 없음. 문제 = 문자열 */
function deepLinkProblem(url) {
  if (url === "") return undefined
  if (!url.startsWith("/")) return "must start with /"
  if (url.includes("#")) return "must not contain a fragment (#)"
  return undefined
}

/** 화면의 CSP 위반 (sandbox 의 securitypolicyviolation listener 가 알림. 화면이 보낼 수도 있는 값이라 표시만) */
function violated(session, v) {
  if (!live(session) || session.violations.length >= MESSAGE_LIMIT) return
  const text = (value) => (typeof value === "string" ? value : value === undefined || value === null ? "" : String(value))
  session.violations.push({ at: now(), directive: text(v.directive), blocked: text(v.blockedURI), source: text(v.sourceFile), line: Number(v.line) || 0, column: Number(v.column) || 0, sample: text(v.sample) })
  render()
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
  if (!live(session) || session.messages.length >= MESSAGE_LIMIT) return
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
  if (P.tab === "messages" && P.session === session) renderPane()
}

function note(session, kind, params) {
  session.model.push({ at: now(), kind, params })
  render()
}

/* ---------------------------------------------------------------- 그리기 */

function render() {
  const session = P.session
  if (!session) return
  // 나란히 (§10.6): 화면마다 프로필 · 첫 결과. 누르면 탭이 그 화면을 보여 준다
  for (const s of P.sessions) {
    s.label.hidden = P.sessions.length < 2
    s.label.classList.toggle("on", s === session)
    const r = s.call && s.call.record
    s.label.textContent = `${s.profile} · ${s.missing ? "no tool" : !r ? "calling…" : r.ok ? "✓ ok" : `✗ ${r.error.code}${typeof r.error.reason === "string" ? ` (${r.error.reason})` : ""}`}`
  }
  head.replaceChildren(
    h("strong", {}, "View"),
    h("code", {}, session.tool),
    h("span", { class: "muted" }, `as ${session.profile} · ${session.view.resourceUri}`),
    // _meta.ui.domain = 호스트별 형식이라 따르지 않는다 (sandbox 출처에 렌더). 선언값만 표시
    ...(session.resource && session.resource.meta && session.resource.meta.domain !== undefined
      ? [h("span", { class: "chip", title: "Host-specific; the inspector renders on its sandbox origin instead" }, `domain ${JSON.stringify(session.resource.meta.domain)}: not applied`)]
      : []),
    ...(session.violations.length ? [h("button", { class: "chip bad", title: "Requests the view's CSP blocked", onclick: () => ((P.tab = "csp"), renderPane()) }, `CSP violations ${session.violations.length}`)] : []),
    // file entrypoint: 연 파일 · 호스트가 처리한 자원 요청 (이 화면의 파일이 아닌 URI = fail)
    ...(session.file
      ? [
          h("span", { class: "chip", title: `${session.file.uri} · ChatGPT Desktop only` }, `file ${session.file.name} · v${session.file.version}${session.file.subscribed ? " · subscribed" : ""}`),
          ...(session.hostResource.some((r) => r.problem)
            ? [h("button", { class: "chip bad", title: session.hostResource.filter((r) => r.problem).map((r) => r.problem).join("\n"), onclick: () => ((P.tab = "messages"), renderPane()) }, `Host resource fail ${session.hostResource.filter((r) => r.problem).length}`)]
            : []),
        ]
      : []),
    h("span", { class: "grow" }),
    h("button", { onclick: () => void (P.sessions.length > 1 ? openViews(session.tool, session.view, P.sessions.map((s) => s.profile)) : openView(session.tool, session.view)), disabled: S.running !== null }, "Reopen"),
    h("button", { onclick: () => void closeAll(), disabled: !P.sessions.some((s) => s.open) }, "Close"),
    h("button", { onclick: () => (void closeAll(), (dock.hidden = true)) }, "Hide"),
  )
  renderPane()
}

/** 탭 · 내용 (대기 중 단계의 경과 시간은 이것만 다시 그린다) */
function renderPane() {
  const session = P.session
  if (!session) return
  const since = (at) => `+${Math.round(at - session.started)} ms`
  const tab = (id, label) => h("button", { class: P.tab === id ? "on" : "", onclick: () => ((P.tab = id), renderPane()) }, label)
  tabs.replaceChildren(
    tab("lifecycle", "Lifecycle"),
    tab("messages", `Messages (${session.messages.length})`),
    tab("calls", `Calls from the view (${session.calls.length})`),
    tab("csp", `CSP (${session.violations.length})`),
    tab("model", `For the model (${session.model.length})`),
    tab("host", "Host"),
    tab("compare", "Without MCP Apps"),
  )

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
  } else if (P.tab === "calls") {
    P.auditSeen = S.audit.length
    pane.replaceChildren(
      h("div", { class: "note" }, "tools/call requests from the view. The inspector relays them as the host: a tool whose _meta.ui.visibility has no “app” is refused without a request. Each call has its own trace ID; the server's audit events with that ID are shown with it."),
      ...(session.calls.length ? session.calls.map((entry) => viewCallEntry(session, entry)) : [h("div", { class: "muted" }, "No calls from the view yet.")]),
    )
  } else if (P.tab === "csp") {
    pane.replaceChildren(...cspView(session))
  } else if (P.tab === "host") {
    pane.replaceChildren(...hostControls())
  } else if (P.tab === "compare") {
    pane.replaceChildren(...compareView(session))
  } else {
    pane.replaceChildren(
      h("div", { class: "note" }, "What the view asked the host to give the model or the user. The inspector shows it here and sends nothing."),
      ...(session.model.length ? session.model.map((e) => h("div", { class: "entry" }, h("div", {}, h("code", {}, e.kind), " ", h("small", { class: "muted" }, since(e.at))), jsonBlock(e.params))) : [h("div", { class: "muted" }, "Nothing yet.")]),
    )
  }
}

/** 화면발 호출 1건: 결과 · 거부 이유 · 부모 호출 · 감사 이벤트 (trace ID) · 화면에 준 CallToolResult */
function viewCallEntry(session, entry) {
  const r = entry.record
  const since = `+${Math.round(entry.at - session.started)} ms`
  const status = !r
    ? h("span", { class: entry.failed ? "bad" : "muted" }, entry.failed || "calling…")
    : r.ok
      ? h("span", { class: "ok" }, "✓ ok")
      : h("span", { class: "bad" }, `✗ ${r.error.reason === "visibility" && r.error.source === "host" ? "refused by visibility" : `${r.error.code}${typeof r.error.reason === "string" ? ` (${r.error.reason})` : ""}`}`)
  const facts = r
    ? [
        r.command !== entry.tool ? `command ${r.command}` : null,
        `call #${r.id}`,
        r.via && r.via.parent !== undefined ? `parent #${r.via.parent}` : "no parent call",
        r.exchanges.length ? `${r.durationMs} ms` : "not sent to the server",
        r.confirmed ? "confirmed" : null,
      ].filter(Boolean).join(" · ")
    : ""
  const events = r ? auditFor(r) : []
  return h(
    "div",
    { class: "entry" },
    h("div", {}, h("code", {}, entry.tool), " ", status, " ", h("small", { class: "muted" }, `${since}${facts ? ` · ${facts}` : ""}`)),
    ...(r && !r.ok ? [h("small", {}, r.error.message)] : []),
    ...(r && r.via && r.via.note ? [h("small", { class: "muted" }, r.via.note)] : []),
    ...(r && r.exchanges.length && S.state.audit.available ? [h("small", { class: "muted" }, events.length ? `Audit events (trace ${r.traceId.slice(0, 8)}…): ${events.length}` : `No audit event for trace ${r.traceId.slice(0, 8)}… yet`)] : []),
    ...events.map((e) => jsonBlock(auditLine(e))),
    h("details", {}, h("summary", {}, "Arguments · result sent to the view"), jsonBlock({ arguments: entry.arguments, result: entry.result })),
  )
}

/** CSP 점검 (§10.5): 적용한 CSP · allow · 렌더 전 정적 점검 (mext inspect app 과 같은 경고) · 위반 */
function cspView(session) {
  const resource = session.resource
  if (!resource) return [h("div", { class: "muted" }, "The UI resource has not been read.")]
  const since = (at) => `+${Math.round(at - session.started)} ms`
  return [
    h("div", { class: "note" }, "The view's CSP is built from the resource's _meta.ui.csp (none = the spec default: no external requests). It is never broader than declared."),
    h("strong", {}, "Applied CSP"),
    h("pre", {}, String(resource.csp || "").split("; ").join("\n")),
    h("div", {}, "iframe allow: ", resource.allow ? h("code", {}, resource.allow) : h("span", { class: "muted" }, "none (no permissions declared)")),
    h("strong", {}, `Static check before rendering (${(resource.warnings || []).length})`),
    ...((resource.warnings || []).length ? resource.warnings.map((w) => h("div", { class: "bad" }, w)) : [h("div", { class: "muted" }, "No external URL outside the declared csp.")]),
    h("strong", {}, `Violations (${session.violations.length})`),
    ...(session.violations.length
      ? session.violations.map((v) =>
          h(
            "div",
            { class: "entry" },
            h("div", {}, h("code", {}, v.directive || "?"), " blocked ", h("code", {}, v.blocked || "(inline)"), " ", h("small", { class: "muted" }, since(v.at))),
            v.line ? h("small", { class: "muted" }, `at ${v.source && !/^about(:srcdoc)?$/.test(v.source) ? v.source : "the view HTML"}:${v.line}:${v.column}`) : "",
            v.sample ? h("small", {}, v.sample) : "",
          ),
        )
      : [h("div", { class: "muted" }, "No violation reported.")]),
  ]
}

/** 호스트 환경 선택. 바꾸면 열린 화면에 host-context-changed */
function hostControls() {
  const host = P.host
  const select = (key, values, text = (v) => v) =>
    h("select", { onchange: (event) => setHost({ [key]: event.target.value }) }, values.map((v) => h("option", { value: v, selected: host[key] === v }, text(v))))
  const row = (name, control) => h("div", { class: "field" }, h("label", {}, name), h("div", {}, control))
  return [
    h("div", { class: "note" }, "Changes are sent to the open view as ui/notifications/host-context-changed (the view is not reloaded)."),
    row("theme", select("theme", ["light", "dark"])),
    row("styles", select("styles", ["theme", "none"], (v) => (v === "theme" ? "Default variables for the theme" : "No variables"))),
    row("displayMode", select("displayMode", DISPLAY_MODES)),
    row("containerDimensions", select("size", Object.keys(SIZES), (v) => SIZES[v].label)),
    row("platform", select("platform", PLATFORMS)),
    row("locale", select("locale", LOCALES, (v) => v || `Browser (${navigator.language})`)),
    row("timeZone", select("timeZone", ZONES, (v) => v || `Browser (${Intl.DateTimeFormat().resolvedOptions().timeZone})`)),
    row(
      "openai/deepLink",
      h("input", {
        value: host.deepLink,
        placeholder: "/parts?tag=bolt (app-relative URL, empty = none)",
        onchange: (event) => {
          const url = event.target.value.trim()
          const problem = deepLinkProblem(url)
          if (problem) return toast(`Deep link ${problem}`)
          setHost({ deepLink: url })
        },
      }),
    ),
    row(
      "MCP Apps",
      h("label", { class: "row" }, h("input", { type: "checkbox", checked: host.declare, onchange: (event) => setHost({ declare: event.target.checked }) }), "Declare the extension on the call that opens the view"),
    ),
  ]
}

/** 같은 프로필 · 같은 입력을 MCP Apps 를 선언하지 않은 호스트로 (POST /api/apps/compare) */
async function compare(session) {
  if (session.readOnly !== true) {
    const yes = await ask({
      title: "Call it twice?",
      body: [h("p", {}, `${session.tool} is not read-only. The comparison calls it twice as ${session.profile}: once declaring MCP Apps, once without.`)],
      buttons: [{ label: "Cancel", value: false }, { label: "Call twice", value: true, primary: true }],
    })
    if (!yes) return
  }
  session.compare = { running: true }
  renderPane()
  try {
    session.compare = await postJson("/api/apps/compare", { tool: session.tool, input: session.input, as: session.profile })
  } catch (error) {
    session.compare = { ok: false, error: { message: error.message } }
  }
  if (P.session === session) renderPane()
}

function compareView(session) {
  const c = session.compare
  const out = [
    h("div", { class: "note" }, "A host without MCP Apps: the same call as the same profile, from a client that does not declare the extension. Shows what the model gets and how tools/list differs."),
    h("div", { class: "row" }, h("button", { disabled: Boolean(c && c.running), onclick: () => void compare(session) }, c && c.running ? "Calling…" : "Compare")),
  ]
  if (!c || c.running) return out
  if (!c.ok) return [...out, h("div", { class: "bad" }, c.error.message)]
  out.push(
    h("div", { class: c.sameResult ? "ok" : "bad" }, c.sameResult ? "✓ The model gets the same result" : "✗ The results differ"),
    h("div", {}, "Only with MCP Apps in tools/list: ", c.onlyDeclared.length ? c.onlyDeclared.join(", ") : h("span", { class: "muted" }, "none")),
  )
  const side = (title, s) =>
    h(
      "div",
      { class: "entry" },
      h("strong", {}, title),
      h("small", { class: "muted" }, `${s.listed ? "listed in tools/list" : "not in tools/list (called by name)"}${s.ui ? ` · _meta.ui ${JSON.stringify(s.ui)}` : ""}`),
      ...(s.error ? [h("div", { class: "bad" }, s.error.message)] : modelContent(s.result)),
    )
  out.push(side("With MCP Apps", c.declared), side("Without MCP Apps", c.undeclared))
  return out
}

/** 모델이 받을 내용: content 블록 (text = 글) · structuredContent · isError */
function modelContent(result) {
  const blocks = Array.isArray(result.content) ? result.content : []
  return [
    ...(result.isError ? [h("div", { class: "bad" }, "isError")] : []),
    ...blocks.map((b) => (b && b.type === "text" ? h("pre", {}, b.text) : jsonBlock(b))),
    ...(result.structuredContent !== undefined ? [h("small", { class: "muted" }, "structuredContent"), jsonBlock(result.structuredContent)] : []),
  ]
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
  // 화면발 호출의 감사 이벤트는 호출 뒤에 온다
  else if (P.session && P.tab === "calls" && S.audit.length !== P.auditSeen && !dock.hidden) renderPane()
}, 1000)
