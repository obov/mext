/**
 * Apps 패널의 sandbox proxy 문서 (specs/apps.md §10.2). sandbox 포트가 제공하고, 페이지의 AppBridge 와 화면 iframe 사이에서
 * postMessage 를 중계한다 (MCP Apps 의 이중 iframe 구조). 세션 토큰 · /api 없음.
 *
 * 1. 로드 → 페이지 (?host=<페이지 출처>, 허용 목록 안) 에 ui/notifications/sandbox-proxy-ready
 * 2. 페이지의 ui/notifications/sandbox-resource-ready { html } → 화면 iframe (srcdoc, 불투명 출처: allow-same-origin 없음).
 *    allow = 서버가 ?permissions= 로 만든 값 (permissionsAllow, 메시지의 permissions 는 쓰지 않는다)
 * 3. 이후 페이지 → 화면 · 화면 → 페이지 메시지를 그대로 전달. 다른 창 · 다른 출처의 메시지 = 버린다
 * 화면의 CSP = 이 문서의 응답 헤더 (srcdoc 은 부모의 CSP 를 물려받는다, apps.ts viewCsp).
 * CSP 위반 (specs/apps.md §10.5) = 화면 HTML 앞에 넣는 listener 가 securitypolicyviolation 을 { "mext/csp-violation": … } 로 알린다
 * (JSON-RPC 아님: AppBridge 는 무시하고 패널이 받는다)
 */

/** 화면 iframe 의 sandbox (불투명 출처: 화면끼리 · sandbox 출처와 저장소를 나누지 않는다) */
export const VIEW_SANDBOX = "allow-scripts allow-forms"

/** permissions → iframe allow (사양 이름 → 기능 정책 이름) */
export const PERMISSION_FEATURES: Readonly<Record<string, string>> = {
  camera: "camera",
  microphone: "microphone",
  geolocation: "geolocation",
  clipboardWrite: "clipboard-write",
}

/** 화면의 CSP 위반 알림 (화면 문서 안에서 실행. 화면 = 신뢰하지 않는 코드라 표시만) */
export const VIOLATION_MESSAGE = "mext/csp-violation"
const VIOLATION_REPORTER = `document.addEventListener("securitypolicyviolation", (e) => parent.postMessage({ ${JSON.stringify(VIOLATION_MESSAGE)}: { directive: e.effectiveDirective, blockedURI: e.blockedURI, sourceFile: e.sourceFile, line: e.lineNumber, column: e.columnNumber, sample: e.sample, disposition: e.disposition } }, "*"))`

/** 자원 _meta.ui.permissions (객체 { name: {} } · 배열) → iframe allow. 선언된 것 중 아는 기능만 (선언 밖 = 넣지 않는다) */
export function permissionsAllow(permissions: unknown): string {
  const names = Array.isArray(permissions) ? permissions : typeof permissions === "object" && permissions !== null ? Object.keys(permissions) : []
  const features = names.filter((name): name is string => typeof name === "string" && Object.hasOwn(PERMISSION_FEATURES, name)).map((name) => PERMISSION_FEATURES[name]!)
  return [...new Set(features)].join("; ")
}

/** pageOrigins = 메시지를 주고받을 수 있는 페이지 출처 (127.0.0.1 · localhost). allow = 화면 iframe 의 allow (permissionsAllow) */
export function sandboxDocument(pageOrigins: readonly string[], allow = ""): string {
  const config = JSON.stringify({ origins: pageOrigins, sandbox: VIEW_SANDBOX, allow, reporter: VIOLATION_REPORTER }).replace(/</g, "\\u003c")
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>mext inspect view sandbox</title>
<style>
html, body { margin: 0; height: 100%; background: transparent; }
iframe { display: block; border: 0; width: 100%; height: 100%; }
</style>
</head>
<body>
<script>
"use strict"
;(() => {
  const config = ${config}
  const host = new URLSearchParams(location.search).get("host")
  if (!config.origins.includes(host)) {
    document.body.textContent = "mext inspect: this page only runs inside the inspector."
    return
  }
  let view = null
  window.addEventListener("message", (event) => {
    const data = event.data
    if (event.source === window.parent && event.origin === host) {
      if (data && data.method === "ui/notifications/sandbox-resource-ready") {
        const params = data.params || {}
        if (view) view.remove()
        view = document.createElement("iframe")
        view.setAttribute("sandbox", config.sandbox)
        if (config.allow) view.setAttribute("allow", config.allow)
        // 위반 listener = 화면의 다른 스크립트보다 먼저 (doctype 뒤)
        const html = typeof params.html === "string" ? params.html : ""
        const doctype = /^\\s*<!doctype[^>]*>/i.exec(html)
        const reporter = "<script>" + config.reporter + "<\\/script>"
        view.srcdoc = doctype ? doctype[0] + reporter + html.slice(doctype[0].length) : reporter + html
        document.body.append(view)
        return
      }
      if (view && view.contentWindow) view.contentWindow.postMessage(data, "*")
      return
    }
    if (view && event.source === view.contentWindow) window.parent.postMessage(data, host)
  })
  window.parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready", params: {} }, host)
})()
</script>
</body>
</html>
`
}
