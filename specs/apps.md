# apps — MCP Apps 화면 (`ui`)

명령어 파일에 화면 (HTML) 하나를 붙이면, 그 명령어의 MCP 도구 결과가 호스트 (Claude · VS Code 등) 의 대화 안에서 화면으로 그려진다.
기준 = MCP Apps 확장 `io.modelcontextprotocol/ui` (SEP-1865, Stable 2026-01-26). 명령어 · invoke · 권한 규칙 (mext.md §4) 은 그대로이고, 화면에서 부른 도구도 같은 경계를 지난다.
이 문서의 기능은 전부 opt-in 이다. `ui` 를 쓰는 명령어가 없으면 tools/list · 자원 · capability · manifest · 빌드 산출물이 지금과 같다 (§12).
MCP 전용. CLI · HTTP API (http.md) 에는 화면이 없다.

구현: §3 (ui 필드 · 검사 · manifest) · §4 (UI 자원) · §5 ~ §7 (도구 연결 · entrypoints · 확장 협상) · §8 빌드 경고 · §9 (번들 · .mext/ui/ · dev · serve · start) · §10 (inspector: Apps 패널 · sandbox · 생명주기 · 호스트 환경 · 미지원 비교 · 화면발 호출 · CSP 점검 · 프로필별 미리보기 · mext inspect app · 화면 시나리오 단계 §10.9). 미결 = 끝의 P8 (호스트 실측).

```text
commands/sales/report.ts  ui: "./_report/view.html"
        │
        ├─ mext build ─► .mext/ui/sales/report.html   단일 HTML (스크립트 · CSS 인라인, §9)
        │
        ├─ tools/list    sales.report  _meta.ui.resourceUri = "ui://shop/sales.report"         (§5)
        └─ resources/*   ui://shop/sales.report  mimeType text/html;profile=mcp-app · _meta.ui.csp (§4)

호스트 ── tools/call sales.report ──► POST /mcp ─► auth ─► invoke ─► 핸들러       (모델이 부름)
  │  └─ resources/read ui://… ─► iframe (sandbox) 에 화면 표시 · 결과 전달
화면 ─ postMessage tools/call ─► 호스트 ─► POST /mcp ─► auth ─► invoke ─► 핸들러  (화면이 부름. 서버에는 같은 요청, §8)
```

## 1. 용어

```text
화면 (view)        호스트가 iframe 에 그리는 HTML 문서. MCP Apps 사양의 View
호스트             MCP 클라이언트 중 화면을 그리는 쪽 (Claude · VS Code GitHub Copilot 등). 화면 ↔ 서버 중계
UI 자원            ui:// URI 의 MCP 자원. 내용 = 화면 HTML (§4)
visibility         도구를 누가 부를 수 있는지의 호스트 표시. model (에이전트) · app (같은 서버의 화면). 호스트가 지키는 규칙, 서버는 판정하지 않는다
화면 명령어        ui 필드에 entry 가 있는 명령어. 자기 도구 · 자기 UI 자원을 가진다
화면 전용 명령어   ui.visibility = ["app"] 인 명령어. 모델 목록에 없고 화면만 부르도록 표시한 명령어 (새로고침 · 페이지 이동 · 폼 제출)
                   보안 경계 아님 (§6). 다른 명령어와 같이 authorize · scopes · expose 로 지킨다
```

## 2. 사양 대응

mext 가 따르는 MCP Apps 규칙. 확인 근거 = 사양 원문 (ext-apps `specification/2026-01-26/apps.mdx`) · ext-apps `src/spec.types.ts` · modelcontextprotocol.io 문서.

```text
확장 ID           io.modelcontextprotocol/ui. 서버 · 클라이언트가 모두 선언할 때만 사용 (선언 없음 = 일반 도구)
UI 자원           uri = ui:// (MUST). mimeType = text/html;profile=mcp-app. 내용 = text 또는 blob, 유효한 HTML5 문서
자원 _meta.ui     csp { connectDomains · resourceDomains · frameDomains · baseUriDomains } · permissions { camera · microphone · geolocation · clipboardWrite } ·
                  domain (호스트별 형식) · prefersBorder
                  csp 없음 = 호스트 기본 (connect-src 'none', 외부 자원 없음). 호스트는 선언보다 넓히지 않는다 (MUST NOT)
도구 _meta.ui     resourceUri (화면) · visibility (기본 ["model", "app"])
visibility        app 없음 = 호스트가 화면의 호출을 거부. model 없음 = 호스트가 모델 목록에서 뺀다. 다른 서버의 화면은 부를 수 없다
화면 ↔ 호스트     postMessage JSON-RPC. ui/initialize · ui/notifications/tool-input · tool-result · tools/call · resources/read · ui/message ·
                  ui/update-model-context · ui/open-link 등. 서버는 이 대화에 참여하지 않는다 (호스트가 중계한 tools/call · resources/read 만 받는다)
협상 위치         2026-07-28 = 요청 _meta["io.modelcontextprotocol/clientCapabilities"].extensions · 서버 = server/discover capabilities.extensions
                  2025 판 = initialize 의 capabilities.extensions
```

확인 필요 (2차 출처만 있음. 구현 단계의 실측 항목으로 확인한다):

```text
클라이언트 선언   extensions["io.modelcontextprotocol/ui"] = { mimeTypes: ["text/html;profile=mcp-app"] } 모양 · 서버 응답 = {}
visibility 강제   위 visibility 줄의 MUST 문구 (도구 _meta.ui 의 타입 정의 주석은 원문으로 확인)
출처 표시         화면이 부른 tools/call 을 서버가 구분하는 표준 필드 = 없음 (검색 결과 · 구현체 이슈). §6 app 표면 없음의 근거
_meta 전달        VS Code 가 화면의 tools/call 에서 params._meta 를 버린다는 보고 (microsoft/vscode #345894). §8 승인의 근거
HTML 캐시         2026-07-28 호스트는 ui:// HTML 을 캐시할 수 있다 (resources/read 의 ttlMs · cacheScope, SEP-2549). §4 캐시의 근거
                  SEP-2549 의 cache hint (ttlMs · cacheScope, list · read 결과) 자체는 사양. 호스트가 UI 자원에 적용하는 방식은 미확인
```

## 3. 명령어 화면 (`ui`)

```ts
// commands/sales/report.ts
export default defineCommand({
  description: "Sales report by region",
  input: z.object({ quarter: z.string() }),
  readOnly: true,
  ui: "./_report/view.html",                       // 화면 entry. 이 파일 기준 상대 경로
  // ui: {
  //   entry: "./_report/view.html",
  //   csp: { connectDomains: ["https://api.example.com"], resourceDomains: ["https://cdn.example.com"] },
  //   permissions: ["clipboardWrite"],
  //   prefersBorder: true,
  //   domain: "…",                                  // 호스트별 형식 그대로 전달
  // },
  async execute({ quarter }, ctx) { return ctx.app.sales.byRegion(quarter) },
})
```

```ts
// commands/sales/refresh.ts — 화면 전용 (화면의 새로고침 버튼)
export default defineCommand({
  description: "Reload one region",
  input: z.object({ quarter: z.string(), region: z.string() }),
  readOnly: true,
  ui: { visibility: ["app"] },
  async execute(input, ctx) { /* … */ },
})
```

```text
ui                 선택. 문자열 = { entry } 의 줄임
entry              화면 HTML 경로 (명령어 파일 기준). 프로젝트 루트 안 .html 만. 없음 = 화면 없는 명령어 (visibility 만 표시)
                   화면 소스 (.ts · .tsx · .css) 를 commands/ 안에 두면 _ 접두 폴더 · 파일 (mext.md §3 private) 이어야 한다. 아니면 명령어로 스캔된다
visibility         선택. ["model"] · ["app"] · ["model", "app"]. 빈 배열 · 중복 · 다른 값 = 빌드 오류. 없음 = 사양 기본 (둘 다)
csp                선택. 사양 csp 그대로 (connectDomains · resourceDomains · frameDomains · baseUriDomains)
                   항목 = origin (scheme://host[:port]). resourceDomains 만 서브도메인 와일드카드 (https://*.example.com). 그 외 형식 = 빌드 오류
permissions        선택. camera · microphone · geolocation · clipboardWrite 의 배열 → 자원 _meta.ui.permissions { <이름>: {} }
prefersBorder      선택. boolean. 없음 = 호스트가 정한다
domain             선택. 문자열 그대로 (형식은 호스트마다 다르다. mext 는 검사하지 않는다)
entrypoints        deprecated 별칭 (§5.1). extensions["com.openai"].entrypoints 와 같은 값 ("global" · "thread" 만, file = extensions 로만). 형식 오류 = INVALID_UI, 빌드 경고 EXTENSION_ALIAS
csp · permissions · prefersBorder · domain · entrypoints
                   entry 가 있을 때만. entry 없이 쓰면 빌드 오류
검사 오류 code     INVALID_UI (빌드 오류 · mext dev 로드 오류)
manifest           commands[].ui = { uri?, entry?, file?, visibility?, csp?, permissions?, prefersBorder?, domain? } (선택 필드, schemaVersion 1 유지)
                   ui.entrypoints 별칭 = commands[].extensions["com.openai"].entrypoints 로 옮겨 싣는다 (specs/extensions.md §2.1)
                   uri · entry (선언 그대로) · file (.mext/ui/ 경로) = entry 가 있을 때만
검사 시점          형식 = Registry 생성 (mext build · mext dev · mext serve 로드). entry 파일 · 예약 접두 · dispatcher 이름 = 프로젝트 검사 (같은 시점)
                   defineCommand 는 형식 오류에 TypeError 를 던지지 않는다 (빌드 오류로 다른 issue 와 함께 모은다)
manifestHash       영향 없음 (CLI 입력 · 안전성과 무관)
고객 CLI           내장 manifest 에 싣지 않는다
필드 모양          ui 하나에 화면 · visibility 를 함께 둔다 (사양 도구 _meta.ui 와 같은 묶음)
```

## 4. UI 자원

```text
URI               ui://<mcp.name>/<명령어 ID>. mcp.name 기본 "mext" (mext.md §6), URI 안에서는 퍼센트 인코딩. 예: ui://shop/sales.report
                  명령어마다 하나. 여러 명령어가 같은 entry = 같은 HTML, URI 는 명령어마다
목록              resources/list 에 포함. name = 명령어 ID · description = 명령어 description · mimeType = text/html;profile=mcp-app ·
                  _meta.ui = csp · permissions · prefersBorder · domain (적은 것만)
read              contents[0] = { uri, mimeType, text (HTML), _meta.ui (목록과 같은 값) }
노출              그 호출자에게 명령어가 보일 때만 (expose, mext.md §4). 숨긴 명령어의 UI 자원 = 목록에 없고 read = 없는 자원 (-32602)
scopes            검사하지 않는다 (화면 = 정적 템플릿. 데이터는 tools/call 결과로 받고 그쪽이 scopes 를 검사한다)
                  anonymous 도 보이는 명령어의 UI 자원은 읽는다
capability        화면 (entry) 있는 ui 명령어가 하나라도 있으면 resources capability 선언 (resources/ 폴더가 없어도). subscribe 대상 아님
                  선언 · 핸들러는 호출자와 무관 (expose 로 화면이 모두 숨겨진 호출자도 read = -32602, 없는 메서드 아님)
예약              ui://<mcp.name>/ 접두 = mext 생성 전용. ui 명령어가 있을 때 resources/ 의 같은 접두 자원 = 빌드 오류 (INVALID_UI)
                  그 외 ui:// 자원은 resources/ 에 직접 둘 수 있다 (mext 는 내용 · mimeType 을 바꾸지 않는다)
캐시              resources/list 캐시 힌트 = mext.md §12.3 그대로 (private)
                  UI 자원 read = ttlMs 300_000 (tools/list 와 같은 값) · cacheScope = expose 를 쓰는 명령어가 없으면 public, 있으면 private
                  (tools/list 와 같은 판정, mext.md §4 캐시 힌트). mext dev = ttlMs 0 (화면 수정이 바로 보이게)
                  캐시 필드는 2026-07-28 응답에만 (2025 응답은 바꾸지 않는다)
                  근거 = 내용이 빌드 결과 하나뿐이다 (아래 내용 규칙 · §9 결정적 번들). 같은 버전의 모든 인스턴스 · 재시작 · 주체가 같은 HTML
                  resources/ 에 직접 둔 ui:// 자원 = 다른 자원과 같다 (ttlMs 0 · private)
내용 규칙         UI 자원 HTML 에 사용자별 · 요청별 데이터를 넣지 않는다. 데이터는 도구 입력 · 결과 (tool-input · tool-result) 로만 화면에 간다
                  mext 가 만든 UI 자원 = 빌드 결과 그대로라 이 규칙이 구조로 지켜진다 (read 에 ctx · 템플릿 치환 없음)
                  resources/ 에 직접 둔 ui:// 자원은 도입 프로젝트가 지킨다 (호스트가 HTML 을 캐시할 수 있다, §2 확인 필요)
관측              span = mext.resource ui://<mcp.name>/<명령어 ID>
```

## 5. 도구 연결 · 노출 방식

`_meta.ui` 는 도구 단위다. 기본 노출 방식 (`tools: "execute"`) 은 도구가 하나라 명령어마다 화면을 붙일 수 없다.
그래서 execute · split 에서는 ui 필드가 있는 명령어마다 도구 1개를 더 등록한다 (혼합 등록).
도구 모양 = tools: "command" 의 그 명령어 도구 (mext.md §12.2). dispatcher 는 그대로 (CLI 원격 · help 그대로).
같은 명령어를 두 도구로 부를 수 있고 둘 다 invoke 를 지난다. dispatcher 로 부르면 화면 없음 (dispatcher 에 resourceUri 가 없다).

```text
대상              ui 필드가 있는 명령어 (entry · visibility 어느 쪽이든). tools: "command" = 모든 명령어가 이미 도구 (추가 없음)
도구 _meta        _meta.ui = { resourceUri?: entry 가 있을 때 UI 자원 URI, visibility?: 적었을 때 }
                  _meta["dev.mext/command"] (mext.md §12.2) 는 그대로 함께
도구 이름 충돌    명령어 ID = dispatcher 이름 (execute · query · mutate) = 빌드 오류 (execute · split 에서 그 명령어가 ui 를 쓸 때)
dispatcher 자신   _meta.ui 없음 = 사양 기본 visibility (model · app). 화면은 dispatcher 로 모든 보이는 명령어를 부를 수 있다
결과              그대로 (mext.md §4 결과 콘텐츠). content = 값 text + 콘텐츠 블록, structuredContent = 값. 화면은 structuredContent 를 쓴다
tools/list 캐시   그대로 (expose 사용 시 private). 클라이언트 선언에 따른 차이 (§7) 는 같은 클라이언트에게 늘 같다
```

화면 전용 명령어 (`visibility: ["app"]`).

```text
tools/list        자기 도구로 싣는다 (_meta.ui.visibility ["app"]). 모델 목록에서 빼는 것은 호스트 (사양 visibility). 모든 노출 방식 같다
                  tools: "command" 도 같다: 도구를 빼지 않고 visibility 를 붙여 싣는다. 예외 = 미지원 클라이언트 (§7)
dispatcher        MCP 의 dispatcher 도구 설명 · help (목록 · 대상) 에서 뺀다 (dispatcher 는 호스트가 거를 수 없는 목록이라)
호출              어느 도구로 불러도 실행한다 (서버는 화면 호출을 구분하지 못한다, §8). visibility 는 표시이고 권한이 아니다
로컬 CLI          mext run · 로컬 bin help = 그대로 보인다 (visibility 는 MCP 표시). CLI 에서 숨기려면 expose
원격 CLI          서버 help 를 따르므로 보이지 않는다. 호출은 된다
권한              화면 전용 명령어도 모델 · 에이전트가 부를 수 있다고 보고 authorize · scopes · expose 로 지킨다 (§6)
```

### 5.1 entrypoints (사용자가 직접 여는 화면)

화면은 보통 모델이 도구를 불러야 나타난다. entrypoints 를 선언한 명령어는 사용자가 호스트 UI (사이드바 · 대화의 탭) 에서 직접 연다.
기능 카탈로그 항목 com.openai/entrypoints (specs/extensions.md §3.3, status proposed). 선언 이름 = OpenAI 문서 그대로.
근거 = OpenAI MCP extensions (openai/mcp-extensions docs/spec.md "MCP App Entrypoints", `_meta["openai/ui"].entrypoints`, ChatGPT 지원) ·
MCP Apps draft (ext-apps PR #847, Draft. OpenAI 설계를 가져온 제안, `_meta.ui.entrypoints`).

```ts
// commands/todos/list.ts
export default defineCommand({
  description: "Show my todo list",
  input: z.object({}),                                 // entrypoint = 입력 {} 로 열린다
  readOnly: true,
  ui: "./_views/todos.html",
  extensions: { "com.openai": { entrypoints: ["global"] } },
  execute: (_input, ctx) => listOf(ctx.app.todos, ctx.principal.id),
})
```

```ts
// commands/cad/open.ts — 파일 확장자 처리 (ChatGPT Desktop 전용)
export default defineCommand({
  description: "Open a CAD file",
  input: z.object({ file: z.object({ name: z.string(), resourceUri: z.string() }) }),   // FileInput
  readOnly: true,
  ui: "./_views/viewer.html",
  extensions: { "com.openai": { entrypoints: [{ type: "file", extensions: [".stl", ".step"] }] } },
  execute: ({ file }) => ({ name: file.name }),
})
```

```text
선언              extensions["com.openai"].entrypoints = "global" · "thread" · { type: "file", extensions: [".<확장자>", …] } 의 배열.
                  종류마다 1개 (최대 3개, OpenAI 문서 "up to three entrypoints"). 빈 배열 · 같은 종류 두 번 · 다른 값 = 빌드 오류 INVALID_EXTENSION
                  ui.entry 없음 = 빌드 오류 (열 화면이 없다)
                  ui.entrypoints = deprecated 별칭 (같은 값, 형식 오류 = INVALID_UI). 빌드 경고 EXTENSION_ALIAS. 둘 다 = INVALID_EXTENSION
종류              global = 호스트 전역 탐색 (사이드바) 에서 전체 화면으로 연다. thread = 대화 안의 탭으로 연다 (대화마다 다른 인스턴스)
                  file = 파일 확장자 처리. 대화에 나온 그 확장자 파일을 기본 뷰어 대신 이 화면으로 연다. ChatGPT Desktop 전용 (Web · iOS · Android 미지원)
                  근거 = OpenAI 문서 "File Extension Entrypoint" 만 (MCP Apps draft 에 없다)
file 선언         extensions = 비어 있지 않은 배열. 값마다 HTML accept 의 확장자 형식: "." 시작 · 공백 · 쉼표 · / · \ 없음 (예 ".stl").
                  대소문자만 다른 중복 포함 중복 = INVALID_EXTENSION (accept 비교는 대소문자 무시). 값은 적은 그대로 출력
도구 _meta        _meta["openai/ui"] = { entrypoints: [{ type } · { type: "file", extensions }] } (OpenAI 키). 선언 순서 그대로. 조건 = 클라이언트가 MCP Apps 지원 (§7 판정)
                  _meta.ui.entrypoints (draft 키) = 출력하지 않는다 (사양 아님 · 읽는 호스트 미확인)
                  entrypoints 없는 명령어 = openai/ui 없다
표준 승격         PR #847 이 사양에 들어가면 descriptor emit 에 "mcp" 규칙 (_meta.ui.entrypoints) 을 더하고 ui.entrypoints 를
                  deprecated 아닌 별칭으로 바꾼다 (specs/extensions.md §3.4). 명령어 파일 수정 없음. OpenAI 키는 ChatGPT 가 표준 키를 읽을 때까지 유지
입력              global · thread = 호스트는 {} 로 부른다 (두 문서 모두 서버가 {} 를 받아야 한다). 명령어 입력 스키마가 {} 를 검증 통과하지 못함 = 빌드 오류
                  판정 = 등록 시 입력 Zod 스키마 safeParse({}) (기본값 · optional 만 있는 입력 = 통과)
                  file = 호스트는 FileInput { file: { name, resourceUri } } 로 부르고 화면에도 같은 인자를 ui/notifications/tool-input 으로 준다
                  판정 = safeParse({ file: { name: "example<첫 확장자>", resourceUri: "host-resource://example" } }) 통과 + 결과에 file.name ·
                  file.resourceUri 가 그대로 남음. 실패 · file 을 버리는 입력 (z.object({}) 등) = 빌드 오류 INVALID_EXTENSION
                  (경고가 아닌 이유: 호스트가 늘 이 모양으로 부르므로 불일치 = 열 때마다 INVALID_ARGUMENT, {} 규칙과 같은 판단)
                  file 과 global · thread 를 함께 = 두 판정 모두 (file 을 optional 로)
file 자원         FileInput.resourceUri = 호스트 불투명 URI (파일 경로 아님). 그 URI 의 resources/read · subscribe · openai/resources/write 는
                  ChatGPT 가 가로채 처리한다 → 서버 handler 추가 없음 (specs/extensions.md §7). 화면 코드가 호스트에 직접 요청한다
호출              entrypoint 로 연 호출도 tools/call 하나 = invoke (expose · scopes · authorize · 승인 · 감사 그대로). 서버는 entrypoint 호출을 구분하지 못한다
                  OpenAI 문서: entrypoint 로 열 때 visibility 는 무시된다 (모델 · 화면 경로를 거치지 않는다). draft 는 정하지 않았다
                  → visibility 는 여기서도 보안 경계가 아니다 (§6). 사용자가 직접 연 호출에도 authorize 가 그대로 적용된다
권장              변경 없는 명령어 (readOnly). draft = 여는 호출은 아무것도 바꾸지 않는 것이 좋다 (SHOULD NOT change)
                  visibility 에 model 유지. draft = 모델을 통해 여는 호스트는 model 없는 도구를 열 수 없다
mext inspect app  _meta["openai/ui"].entrypoints · _meta.ui.entrypoints (draft 키. 다른 서버 점검용으로 읽기 유지, 행에 "(draft key)") 형식
                  (객체 배열 · type 문자열), 모르는 type, 두 키 불일치, resourceUri 없음, inputSchema 필수 입력 (global · thread), readOnlyHint 아님 ·
                  visibility 에 model 없음 · file 의 extensions 형식 · inputSchema 에 file { name, resourceUri } 없음 = 경고 (§10.7)
```

## 6. visibility 와 expose

```text
expose            서버 판정. 주체의 표면 (principal.surface) 기준으로 명령어를 없는 것으로 (UNKNOWN_COMMAND). 강제
visibility        호스트 규칙. 모델 목록 · 화면 호출을 호스트가 거른다. 서버는 강제하지 않는다
순서              expose 가 먼저. 숨긴 명령어 = 도구 · UI 자원 · _meta.ui 모두 없다. 보이는 명령어에만 visibility 를 싣는다
app 표면          없다. 화면의 호출은 서버에 모델의 호출과 같은 요청으로 온다 (같은 호스트 · 같은 토큰 · 출처 표시 없음, §2 확인 필요)
                  서버가 정할 수 없는 값은 표면이 될 수 없다 (mext.md §4: 표면 = 서버가 정한 값만). ctx.caller 에도 화면 출처 표시 없음
보안 경계 아님    visibility: ["app"] 은 모델이 못 부르게 하는 장치가 아니다:
                  호스트 구현 차이 (visibility 무시 보고) · dispatcher 경유 · 판정 불가 클라이언트 (§7) · 같은 토큰을 쓰는 다른 클라이언트
                  화면 전용 명령어에도 authorize 를 둔다 (입력 · 주체 기준 판정. 모델이 불러도 안전해야 한다)
                  사람만 해야 하는 일 = authorize · needsApproval · expose (mext.md §4). 화면에서의 사람 확인 = §8 도메인 상태 승인
```

## 7. 확장 협상

```text
서버 선언         capabilities.extensions["io.modelcontextprotocol/ui"] = {}
                  위치 = server/discover (2026-07-28) · initialize 결과 (2025 stdio). HTTP · stdio 공통
                  조건 = 그 호출자에게 보이는 ui 명령어가 있을 때 (tasks 확장 선언과 같은 방식, mext.md §12.6 · §4 표면별 노출)
클라이언트 판정   지원 = 클라이언트 선언 extensions["io.modelcontextprotocol/ui"].mimeTypes 에 text/html;profile=mcp-app
                  2026-07-28 요청 = 요청 _meta 의 clientCapabilities. 2025 stdio = initialize 의 capabilities
                  2025-11-25 이하 HTTP 요청 = 판정 불가 (stateless, 요청에 선언 없음, mext.md §6)
```

```text
클라이언트                  tools/list 의 _meta.ui   화면 전용 명령어 도구   UI 자원 (list · read)   tools/call
지원                        있음                     목록에 있음             있음                    같다
미지원 (선언 없음 · 판정됨)  없음                     목록에 없음             있음                    같다 (화면 전용 도구도 이름으로 부르면 실행)
판정 불가 (2025 HTTP)       있음                     목록에 있음             있음                    같다
```

```text
미지원 처리       화면 전용 도구가 모델 목록에 섞이지 않게 뺀다 (visibility 를 모르는 클라이언트는 그대로 모델에게 보인다)
                  도구 _meta["openai/ui"] (entrypoints, §5.1) 도 _meta.ui 와 함께 뺀다: 기능 requires = io.modelcontextprotocol/ui (specs/extensions.md §4).
                  ChatGPT 는 io.modelcontextprotocol/ui 확장을 선언하므로 (§11 실측) 지원 판정 = 두 키를 받는다
                  execute · split 에 더한 ui 명령어 도구 (§5) 도 목록에서 뺀다 (화면 없이는 dispatcher 와 겹치는 도구). 이름으로 부르면 실행
                  판정 시점 = tools/list 요청마다 (2025 stdio = initialize 이후 연결 동안 같다)
판정 불가 처리    지원으로 간주한다. 아니면 2025 세대 HTTP 호스트는 화면을 전혀 쓸 수 없다 (서버가 선언을 볼 방법이 없다)
trade-off         판정 불가 클라이언트가 실제로 MCP Apps 를 모르면 (2025 HTTP 에이전트) 화면 전용 도구가 그 모델에게 보이고 불릴 수 있다
                  막는 수단 = §6 authorize (화면 전용 명령어도 모델이 불러도 안전하게). mext 는 이 경우를 따로 막지 않는다
tools/call        협상과 무관하게 같은 실행 · 같은 결과. 화면 유무는 호스트가 정한다
```

## 8. 실행 경계

화면에서 부른 도구도 `invoke` (mext.md §4) 하나를 지난다. 새 실행 경로 · 새 어댑터 없음.

```text
경로              화면 → 호스트 (postMessage tools/call) → 호스트가 서버에 tools/call → POST /mcp (또는 stdio) → auth → invoke
같은 것           expose · scopes · authorize · needsApproval · audit · onCommandError · span · output 검증 · task
ctx.caller        모델 호출과 같다. surface = auth 가 정한 값 (기본 mcp) · transport · client (호스트의 clientInfo)
                  화면 출처 필드 없음 (§6 app 표면). 화면 호출만 다르게 다뤄야 하면 도입 프로젝트가 별도 명령어 (화면 전용) 로 나눈다
감사              모델 호출과 같은 이벤트. 화면 호출 구분 없음
resources/read    화면이 부른 자원 읽기 = 다른 resources/read 와 같다 (scopes · expose)
```

승인 (`needsApproval` · `requiresConfirmation`, mext.md §4 승인) 을 화면에서 부를 때.

```text
mext 동작         바꾸지 않는다 (승인 판정은 지금 규칙 그대로)
ask 방식          InputRequiredResult (MRTR) 를 호스트가 화면 호출에 대해 처리하는지 = 호스트마다 다르고 확인하지 못함 (실측 항목)
                  2025 요청 = INPUT_UNAVAILABLE (지금과 같다)
client 방식       확인 표시 _meta["dev.mext/approval"] 를 화면 호출에 실어야 한다. 행위자 human 조건 (서버 auth 가 정함) 은 그대로
                  호스트가 화면 호출의 _meta 를 버리면 (VS Code 보고, §2 확인 필요) 표시가 전달되지 않아 늘 APPROVAL_REQUIRED (unconfirmed)
빌드 경고         visibility 에 app 이 포함된 ui 명령어 (visibility 없음 = 사양 기본 둘 다 → 포함) 에 needsApproval · requiresConfirmation =
                  경고 1줄 "<id>: approval from a view may not reach the server on some hosts; prefer domain-state approval (specs/apps.md §8)"
                  ui 없는 명령어 (dispatcher 로 화면이 부를 수 있다) 는 경고하지 않는다 (화면에서 부르는지 알 수 없다)
```

도메인 상태 승인 (권장 패턴). 승인을 호출의 메타데이터 (확인 표시 · 확인 응답) 가 아니라 도메인 데이터로 둔다. 호스트가 `_meta` · MRTR 을 어떻게 다루든 같게 동작한다.

```text
요청              화면 = 요청 명령어 (예: posts.request-publish). 상태를 pending 으로 기록만. needsApproval 없음 · authorize 로 요청 자격 판정
승인              사람 표면 (web · cli 등, 확인 방식이 보장되는 곳) 의 승인 명령어 (예: posts.approve). needsApproval · authorize (actor human)
실행              승인 명령어 또는 그 뒤의 실행 명령어가 상태 approved 일 때만 실행. 상태 · 버전 (해시) 은 핸들러가 저장소에서 확인
화면              상태 표시 · 승인 화면 링크 (ui/open-link) · 갱신 버튼 (화면 전용 조회 명령어). 승인 여부를 화면이 정하지 않는다
감사              요청 · 승인 · 실행이 각자 이벤트 (누가 어느 표면에서). mext.md §11.1 그대로
```

## 9. 빌드 · dev

화면 HTML 은 단일 파일로 번들한다 (외부 요청 없이 그려지게. 사양 기본 CSP = 외부 자원 없음).

```text
입력              entry HTML. 안의 <script type="module" src="./…"> · <link rel="stylesheet" href="./…"> (로컬 경로) 를 번들해 인라인
                  스크립트 = rolldown (mext build 와 같은 선택 peer, mext.md §10. platform browser · 분할 없음 · process.env.NODE_ENV = "production").
                  TypeScript · JSX · node_modules import (@modelcontextprotocol/ext-apps 등) 포함. 해석 못 한 import = 번들 오류
                  JS 안 CSS import = 내용을 그 <script> 앞 <style> 로 (모듈 실행 순서). CSS 의 로컬 @import = 내용 인라인
                  외부 URL (https://… · //…) 은 그대로 둔다. / 시작 로컬 경로 = 프로젝트 루트 기준, 그 외 = 참조한 파일 기준
HTML 읽기         의존 없는 최소 태그 스캐너 (주석 · script · style 내용은 태그로 읽지 않는다). 태그 · 속성을 읽지 못함 = 번들 오류
data: URL         로컬 파일 참조 = img · source · audio · track · input src, video src · poster, link rel icon, CSS url(), JS import.
                  이미지 · 글꼴 · 미디어 확장자 (png jpg jpeg gif webp avif svg ico bmp woff woff2 ttf otf mp3 wav mp4 webm). 크기 상한 없음.
                  그 외 확장자 = 번들 오류. srcset · style 속성 · a href 는 바꾸지 않는다
출력              .mext/ui/<명령어 파일 경로>.html (예: commands/sales/report.ts → .mext/ui/sales/report.html). manifest commands[].ui.file = 그 경로
                  + 짝 텍스트 모듈 .html.js (· 소스맵이 있으면 .html.map.js) = 내용 문자열 default export (handler.js 모듈 표, mext.md §10.1)
                  같은 entry 를 쓰는 명령어 = 번들 1번, 명령어마다 같은 파일
검사              외부 URL 의 origin 이 csp.resourceDomains 에 없음 = 빌드 경고 UI_EXTERNAL_URL (명령어 · origin 당 1줄, 호스트가 막는다)
                  대상 = script src · link (stylesheet · icon) href · 미디어 src · CSS url() · @import
                  entry 없음 · HTML 파싱 실패 · 로컬 파일 없음 · 번들 실패 = 빌드 오류 (INVALID_UI). 검증 오류는 모아 한 번에 출력 (mext.md §10)
rolldown 없음     ui entry 가 있는 프로젝트만 설치 안내 오류 (mext build · mext dev · mext serve). 없는 프로젝트 = 지금과 같다
mext start        .mext/ui/ 파일만 읽는다 (번들하지 않는다)
mext dev          첫 resources/read 에서 번들 후 메모리 보관 (키 = entry 절대 경로, 자식 수명). 감시 대상 = 지금 감시 + entry 와 번들 입력 파일
                  (감시 폴더 · node_modules 밖, 번들 후 자식이 보고). 변경 = 지금처럼 자식 교체 (보관 무효). mext dev --stdio = 감시 없음
                  번들 오류 = 그 read 만 실패 (-32603 + stderr). 서버는 계속 처리
mext serve        시작 시 1회 번들 (메모리, rolldown 필요). 실패 = 시작 실패 (로드 오류와 같다)
결정적 번들       같은 소스 · 같은 의존성 = 바이트 단위로 같은 HTML. mext build · mext dev · mext serve · Node · Bun 모두 같은 출력
                  시각 · 절대 경로 · 임의 값 · 파일 순회 순서를 출력에 넣지 않는다 (정렬된 입력 · 상대 경로만)
                  근거 = UI 자원 캐시 (§4): 인스턴스 · 재시작마다 같은 내용이어야 호스트 캐시가 맞다
handler.js        모듈 표의 텍스트 모듈 (.mext/ui/<경로>.html.js = HTML 문자열) 우선, 없으면 .mext/ui/ 를 manifest 경로로 읽는다 (server.js 와 같다).
                  폴더 URL 없는 런타임 (Workers) 도 화면 제공 (mext.md §10.1)
build 출력        명령어 표에 UI 열 (화면 · app · model)
```

## 10. 인스펙터 (`mext inspect`)

`mext inspect` (inspector.md) 가 화면 명령어를 호스트처럼 그리고 점검한다. inspector 는 이때 MCP Apps 호스트 역할이다:
화면을 sandbox iframe 에 띄우고, 화면의 요청 (tools/call · resources/read) 을 선택한 프로필로 중계하고, 호스트 규칙 (visibility · CSP) 을 적용한다.
대상 · 프로필 · 중계 · 감사 연결은 inspector.md 그대로. 이 절은 화면에 필요한 것만 더한다.

```text
inspector 페이지 (127.0.0.1:<port>)                                    sandbox (127.0.0.1:<sandbox port>)
  Apps 패널 ─ AppBridge ─ postMessage ─────────────────────────────►  proxy 문서 ─► 화면 iframe (CSP = 자원 _meta.ui.csp)
     │  화면의 tools/call · resources/read                                 세션 토큰 없음 · /api 접근 없음
     └─ 같은 출처 /api/* ─► mext inspect ui (프로필 · trace) ─► POST /mcp ─► 대상 서버 ─► 감사 tap ─► 호출 옆 감사 이벤트
```

### 10.1 위치 · 의존

```text
화면 렌더 코드    @modelcontextprotocol/ext-apps/app-bridge (AppBridge · sandbox proxy). mext 본체 · 서버 실행 · 고객 CLI 는 import 하지 않는다
ui.html           그대로 (의존성 · 빌드 단계 없는 단일 HTML, inspector.md §5). Apps 패널 스크립트는 따로 둔다
                  대상 서버가 화면 명령어를 가질 때만 페이지가 그 스크립트를 읽는다
번들              도입 프로젝트에 설치된 @modelcontextprotocol/ext-apps 를 mext inspect ui 시작 시 rolldown 으로 번들 (.mext/inspect/apps.js)
                  mext 의 의존성 (dependencies · peerDependencies) 에 ext-apps 를 추가하지 않는다
                  화면 명령어 프로젝트는 이미 rolldown (§9) 과 ext-apps (화면 코드의 App) 를 가진다
없음              ext-apps 또는 rolldown 이 설치되지 않은 프로젝트 = Apps 패널 비활성 + 설치 안내. 다른 기능은 지금과 같다
대상              화면 명령어를 가진 서버 (tools/list 의 _meta.ui.resourceUri). mext 서버가 아니어도 같다 (표준 MCP Apps)
                  판정 = 시작할 때 값이 있는 프로필마다 MCP Apps 를 선언한 tools/list. 하나라도 있으면 대상
패널 원본        packages/mext/src/inspect/apps-panel.js (브라우저 ES 모듈, ui.html 처럼 빌드 단계 없음. 패키지 빌드 = dist 로 복사)
                  ui.html 의 페이지 스크립트 위에 얹는다 (전역 상태 · 호출 · 확인 창을 같이 쓴다)
캐시              없음: 시작마다 번들 (결정적, 같은 입력 = 같은 바이트). .mext/inspect/apps.js = 마지막 결과
버전              설치된 ext-apps 버전 = 시작 출력 · /api/state apps.extAppsVersion. 범위 검사 없음 (app-bridge API 가 바뀌면 패널이 깨질 수 있다)
```

### 10.2 화면 미리보기 · 생명주기

```text
열기              명령어 화면에서 "화면으로 호출" = 입력 폼 값으로 호출 + UI 자원 read (같은 프로필) → sandbox 에 렌더
sandbox           별도 포트 (기본 = 페이지 포트 + 1, --sandbox-port). 127.0.0.1 만. Host 검사 = 페이지와 같다
                  sandbox 출처에는 세션 토큰 · /api 가 없다 (화면 = 신뢰하지 않는 코드). 화면 ↔ inspector = postMessage 로만
                  _meta.ui.domain 선언 = 따르지 않고 sandbox 출처에 렌더, 선언값 · 미적용 표시 (호스트별 형식이라 흉내 내지 않는다)
전달              ui/notifications/tool-input (입력) → tool-result (CallToolResult 그대로) · 취소 = tool-cancelled
생명주기 표시     ui/initialize (appInfo · appCapabilities) → hostContext 응답 → ui/notifications/initialized → tool-input → tool-result →
                  상호작용 → ui/resource-teardown (닫기 · 다시 열기). 단계마다 시각 · 소요. 멈춘 단계 = 강조 (예: initialized 없음)
메시지 기록       화면 ↔ inspector JSON-RPC 전부 (방향 · method · 본문 · 시간). 접을 수 있는 원시 보기
모델 쪽 요청      ui/message · ui/update-model-context = "모델에게 갈 내용" 패널에 표시만 (보내지 않는다)
                  ui/open-link = URL 표시 → 확인 후 새 탭. ui/download-file = 내용 표시 → 확인 후 저장
                  size-changed = iframe 크기 반영 + 기록
결과 없음 호출    UI 자원 read 실패 · mimeType 불일치 · ui:// 아님 = 렌더하지 않고 이유 표시
```

```text
페이지            화면 명령어가 있을 때만: <script type="module" nonce src="/apps.js" data-sandbox="<sandbox 출처>"> 를 </body> 앞에 더하고
                  CSP 에 frame-src <sandbox 출처>. 그 외 = 지금 페이지 바이트 그대로
API               GET /apps.js = 패널 스크립트 (토큰 없음, 공개 코드)
                  GET /api/apps/views?as=<프로필> = { profile, ok, views: [{ tool, resourceUri?, visibility? }] | error } (MCP Apps 선언 tools/list)
                  GET /api/apps/resource?uri=&as= = { profile, ok, errors, mimeType?, meta?, html? } (errors = 결과 없음 호출의 이유, §10.7 과 같은 검사)
                  화면 명령어 없는 대상 = 셋 다 404
sandbox 문서      GET / 만 (?host=<페이지 출처> · ?csp=<base64url JSON>). 그 외 = 404
                  proxy 문서가 sandbox-proxy-ready 를 보내고, sandbox-resource-ready { html, permissions } 로 화면 iframe 을 만든 뒤 메시지를 그대로 전달
                  페이지 출처 (127.0.0.1 · localhost 의 페이지 포트) 가 아닌 창 · 출처의 메시지 = 버린다
격리              화면 iframe = proxy 문서 안 srcdoc, sandbox="allow-scripts allow-forms" (불투명 출처: 화면끼리 · sandbox 출처와 저장소를 나누지 않는다)
CSP               proxy 문서의 응답 헤더 = 화면 csp 로 만든 값 (srcdoc 이 물려받는다, §10.5) + frame-ancestors = 페이지 출처
                  permissions = 바깥 · 화면 iframe 의 allow (camera · microphone · geolocation · clipboard-write)
호출              "Open view" = 가운데 호출과 같은 경로 (POST /api/call: 결과 카드 · 승인 확인 · 입력 요청 · 호출 기록)
                  tool-result = 그 기록의 tools/call 응답 (CallToolResult). 응답이 없으면 (task 등) 결과 값으로 만든다
hostContext       theme (브라우저 설정) · displayMode inline · platform web · locale · timeZone · containerDimensions (패널 폭). 전환 = §10.3
화면발 요청       tools/call 중계 = §10.4 (hostCapabilities.serverTools 선언). resources/read 중계 없음 (serverResources 를 선언하지 않는다)
```

### 10.3 호스트 환경 전환

```text
hostContext       theme (light · dark) · displayMode (inline · fullscreen · pip) · containerDimensions (폭 · 높이 또는 최대값 프리셋) ·
                  locale · timeZone · platform (web · desktop · mobile). 바꾸면 ui/notifications/host-context-changed 로 전달 (다시 렌더하지 않는다)
                  styles = 기본 변수 세트 (밝음 · 어두움). 화면이 변수 없이도 그려지는지 = "변수 없음" 선택
미지원 호스트     같은 입력 · 같은 프로필로 MCP Apps 를 선언하지 않은 요청을 함께 보낸다 → 나란히 표시:
                  모델이 받을 내용 (content 블록 · 값 text) · tools/list 차이 (_meta.ui · 화면 전용 도구 유무, §7)
선언 제어         inspector 의 타입 client 요청에 MCP Apps 확장 선언을 켜고 끈다 (client.md 의 클라이언트 capability 옵션 추가)
```

```text
패널              Host 탭 = theme · styles · displayMode · containerDimensions · platform · locale · timeZone 선택. 바꾸면 setHostContext (바뀐 값만 알림)
크기 프리셋       Panel width (패널 폭 · maxHeight 2000) · Phone 375 × max 667 · Tablet 768 × max 1024 · Fixed 600 × 400
                  iframe 크기 = 프리셋 · 표시 방식 (fullscreen = 패널 높이, pip = 320 × max 240) · 화면이 알린 높이 (size-changed, max 안에서)
styles            theme 를 따르는 기본 변수 세트 (색 · 글꼴 · 모서리, 사양 McpUiStyleVariableKey 일부) · none = 변수 없음
표시 방식 요청    ui/request-display-mode = 세 가지 중 하나면 바꾸고 알린다. 응답 = 지금 표시 방식
비교 API          POST /api/apps/compare { tool, input?, as? } → { profile, ok, tool, declared, undeclared, onlyDeclared, sameResult }
                  각 쪽 = { tools (tools/list 이름), listed, ui? (_meta.ui), result? (CallToolResult) | error? }
                  sameResult = content · structuredContent · isError 가 같음. 명령어는 두 번 실행된다 (readOnly 아님 = 패널이 먼저 확인)
                  호출 기록에 남지 않는다 (서버의 감사 이벤트는 남는다)
선언 제어 (패널)  Host 탭 체크 = 화면을 띄우는 호출 (POST /api/call { apps: true }) 에 MCP Apps 선언. 기본 켬. 그 외 호출 = 선언 없음 (지금과 같다)
```

### 10.4 화면발 도구 호출 추적

```text
기록              화면의 tools/call = 호출 기록 (inspector.md §5) 에 via "view" + 부모 호출 (화면을 띄운 호출) 로 남긴다. 모델 쪽 호출과 구분은 inspector 만 안다
                  (서버는 구분하지 못한다, §8)
trace             화면 호출마다 새 trace ID (inspector.md §6 호출과 잇기). 감사 이벤트를 그 호출 옆에 표시
visibility        inspector 가 호스트로서 강제: 화면이 visibility 에 app 이 없는 도구를 부름 = 서버로 보내지 않고 거부 (isError CallToolResult) + 기록 "visibility 거부"
                  다른 서버의 도구 = 해당 없음 (대상 서버 하나)
                  dispatcher (execute · split) 경유 호출 = 도구 visibility 기준 (dispatcher = 기본 둘 다, §5). 화면 전용이 아닌 명령어를 이렇게 부르면 표시만
결과              거부 · 오류 (PERMISSION_DENIED · APPROVAL_REQUIRED 등) 는 화면에 CallToolResult (isError) 로 전달, 패널에 code · reason
승인              화면 호출의 APPROVAL_REQUIRED · 입력 요청 = inspector 의 확인 창 · 입력 창 (inspector.md §5) 그대로. 화면에 나가는 결과는 최종 결과
```

```text
API               POST /api/apps/call { tool, arguments?, parent?, as?, confirmed? } → NDJSON (POST /api/call 과 같은 이벤트 · 입력 답 = /api/call/input)
                  마지막 두 줄 = { type: "record", record } · { type: "result", result } (화면에 줄 CallToolResult)
                  parent = 화면을 띄운 호출의 기록 id. 패널은 그 호출이 끝난 뒤 보낸다
판정              그 프로필의 tools/list (MCP Apps 선언) 에서 도구의 _meta.ui.visibility 가 배열이고 app 이 없음 = 거부. 목록에 없는 도구 = 판정 없이 보낸다 (서버가 답한다)
거부 기록         ok false · error { code PERMISSION_DENIED, reason "visibility", source "host", command, visibility } · exchanges 없음 · traceId ""
요청              MCP Apps 선언 + 새 trace ID. 화면이 부른 도구 · 인자 그대로 (command 노출로 부른다)
                  dispatcher (execute · query · mutate + 인자 command) = 기록 command · input = 인자의 command · args, 요청 = 서버의 노출 방식대로
                  (Mcp-Param-Command 헤더를 client 가 싣는다). via.note = 판정 기준이 dispatcher 도구임을 표시
기록              CallRecord.via = { kind "view", tool, parent?, note? }. 호출 기록 · /api/events 에 다른 호출과 같이 나온다
결과              기록의 tools/call 응답 그대로 (서버의 isError 결과 포함). 응답이 없으면 (거부 · JSON-RPC 오류 · task) 서버 오류 결과와 같은 모양으로 만든다
                  (content text "<code>: <message>" + 본문, structuredContent.error, isError)
패널              "Calls from the view" 탭 = 화면발 호출마다 결과 · 거부 이유 · 부모 호출 · trace ID 의 감사 이벤트 · 화면에 준 결과
                  화면을 닫으면 진행 중 중계 = 취소
```

### 10.5 CSP 점검

```text
적용              화면 iframe 의 CSP = 자원 _meta.ui.csp 로 만든 값. 없음 = 사양 기본 (§2). 선언보다 넓히지 않는다
위반              sandbox 의 securitypolicyviolation 이벤트를 postMessage 로 받아 표시 (지시어 · 막힌 URL · 위치). 위반 수 = 패널 배지
정적 점검         렌더 전 HTML 의 외부 URL (script · link · img · iframe) 을 csp 와 대조 = 경고 (§9 빌드 경고와 같은 규칙. 빌드 산출물이 아닌 서버에도 적용)
permissions       선언된 permissions 만 iframe allow 에 넣는다. 선언 밖 기능 요청 = 브라우저 거부 그대로 (표시는 메시지 기록)
```

```text
CSP 값            viewCsp: default-src 'none' · script-src · style-src = 'unsafe-inline' + resourceDomains · img-src · media-src = data: blob: + resourceDomains ·
                  font-src = data: + resourceDomains · connect-src = connectDomains · frame-src = frameDomains · base-uri = baseUriDomains (없음 = 'none') ·
                  object-src 'none'. origin 형식이 아닌 값 (§3 cspProblems 와 같은 규칙) = 버린다 (넓히지 않는다)
전달              sandbox 문서 ?csp= · ?permissions= (base64url JSON, 페이지가 자원 _meta.ui 값을 그대로) → 응답 CSP 헤더 · 화면 iframe allow
                  allow = permissionsAllow (camera · microphone · geolocation · clipboard-write 중 선언된 것). 바깥 iframe allow = 같은 값 (/api/apps/resource)
위반 수집         proxy 가 화면 HTML 앞 (doctype 뒤) 에 securitypolicyviolation listener 를 넣는다 → { "mext/csp-violation": { directive · blockedURI ·
                  sourceFile · line · column · sample · disposition } } (JSON-RPC 아님: AppBridge 는 무시, 패널이 받는다). 화면이 보낼 수도 있는 값이라 표시만
API               GET /api/apps/resource 에 warnings (정적 점검 = mext inspect app 의 자원 경고와 같은 함수 resourceWarnings) · csp (적용할 CSP) · allow
패널              CSP 탭 = 적용한 CSP (지시어별) · allow · 렌더 전 정적 점검 · 위반 (지시어 · 막힌 URL · 위치 · 시각). 위반 수 = 화면 머리줄 배지
                  정적 경고 수 = 생명주기의 resources/read 줄에도 표시
```

### 10.6 프로필별 미리보기

```text
비교              호출 프로필 + 비교 프로필 (inspector.md §5) 마다 화면을 나란히 렌더. 같은 입력 · 같은 hostContext
                  화면마다 자기 AppBridge · 자기 iframe. 화면의 호출 = 그 화면의 프로필로
표시              프로필별 차이 = 도구 · UI 자원 보임 (expose) · 첫 결과 (authorize · scopes 거부 = isError 결과) · 화면발 호출 결과
                  숨겨진 프로필 = 렌더 없이 "없는 도구"
격리              화면끼리 저장소 · 쿠키를 공유하지 않는다 (불투명 출처 sandbox 또는 화면마다 다른 sandbox 출처)
```

```text
API               POST /api/apps/preview { tool, input?, as? (이름 배열 · 쉼표 문자열, 생략 = default), confirmed? } → { tool, previews: [...] } (프로필 순서)
                  각 프로필 = MCP Apps 선언 tools/list 에 도구 없음 → { profile, listed false, reason } (호출 · UI 자원 read 없음) · 목록 실패 = error
                  있음 → { profile, listed true, ui (_meta.ui), record (호출 기록, MCP Apps 선언), result (CallToolResult), resource? (GET /api/apps/resource 와 같은 모양) }
                  입력 요청 = 답 없음 (INPUT_UNAVAILABLE), APPROVAL_REQUIRED = isError 결과 그대로 (비교라 다시 묻지 않는다)
격리 (구현)       화면 iframe = 불투명 출처 (sandbox 에 allow-same-origin 없음). proxy 문서는 sandbox 출처 하나를 같이 쓰고 저장소를 쓰지 않는다
패널              비교 프로필이 있으면 "Open views as <프로필들>" = 화면을 나란히 (열마다 프로필 · 첫 결과 ok · code (reason) · "no tool").
                  열 머리를 누르면 탭 (생명주기 · 메시지 · 화면발 호출 · CSP …) 이 그 화면을 보여 준다. Host 탭의 변경 = 열린 화면 모두에 host-context-changed
                  Reopen = 같은 프로필들로 다시. 한 프로필 "Open view" = 지금과 같다 (가운데 결과 카드 · 확인 창 · 입력 창)
```

### 10.7 CLI 점검 (브라우저 없음)

```text
명령              mext inspect app [<명령어 ID>] [--as <프로필>] [--json]
내용              화면 명령어마다 resourceUri · visibility · UI 자원 read 결과 (mimeType · 크기 · _meta.ui) · csp origin 형식 · 외부 URL 대조 (10.5 정적 점검)
                  화면 전용 명령어 목록. 렌더 · 화면발 호출은 하지 않는다
exit code         0 = 문제 없음 · 1 = 오류 (read 실패 · mimeType · URI) · 경고만 = 0 (--strict = 1)
요청              MCP Apps 를 선언한 클라이언트 (extensions["io.modelcontextprotocol/ui"].mimeTypes) 로 tools/list · resources/read 만
대상              _meta.ui 가 있는 도구. 명령어 ID = 그 도구만 (없는 도구 · _meta.ui 없음 = 오류). 화면 전용 = visibility 에 model 없음
경고              csp origin 형식 (§3 과 같은 규칙) · csp 밖 외부 URL: script · link · img 등 · style 안 @import · url() = resourceDomains,
                  iframe = frameDomains (§9 와 같은 태그 규칙). visibility 값 · 읽을 수 없는 HTML · entrypoints (§5.1)
```

### 10.8 공식 Inspector · MCPJam 으로 먼저 검증

mext inspector 의 화면 기능보다 먼저, 표준 호스트로 서버 쪽 구현 (§3 ~ §7) 을 확인한다.

```text
공식 Inspector    CLI: npx @modelcontextprotocol/inspector --cli --transport http --server-url <url> --method tools/list --app-info
                    = 도구마다 JSON 한 줄 (hasApp · resourceUri · csp · permissions · prefersBorder). 화면 도구 있음 = exit 0
                  웹: --web 의 Apps 탭에서 렌더 (sandbox 포트 6275 · domain 선언 화면 = 포트 6278).
                    deep link ?openApp=<도구>&appArgs=<base64url JSON> + data-app-status="ready" 대기 (Playwright)
                  출처 = modelcontextprotocol/inspector docs/mcp-app-review.md (원문 확인)
MCPJam            MCP Apps 지원 호스트 (§11). 렌더 · 화면발 호출을 수동 확인
위치              examples/10-apps · examples/11-todo-app README 의 검증 절차. CLI --app-info 는 CI e2e 에 넣는다 (npx 내려받기)
실측 예제         examples/11-todo-app = 호스트 실측 (P8) 대상. 화면 명령어 3 (목록 · 추가 · 완료 일괄 삭제 needsApproval) · 화면 전용 2 (authorize)
                  감사 sink = NDJSON 파일 (명령어 호출) · 요청 기록 프록시 = NDJSON (clientInfo · capabilities · _meta 키 · 승인 표시, 입력 · 토큰 원문 없음)
                  감사 이벤트 (mext.md §11.1) 에는 clientInfo (client) 만 있다. capabilities · _meta 는 요청 기록이 남긴다
mext inspector    공식 도구로 확인되지 않는 것만 담당: 프로필 비교 · 감사 이벤트 연결 · 시나리오 · expose · authorize 결과
```

화면 시나리오 (시나리오의 화면 단계 · 브라우저 자동화) = §10.9

### 10.9 화면 시나리오 단계 (브라우저 자동화)

시나리오 (inspector.md §4) 에 화면 단계 `ui` 를 더한다. 화면을 열고 그 안에서 클릭 · 입력 · 결과 확인 · 스크린샷을 한다.
브라우저를 모는 코드 = UI 드라이버 (본체 밖 모듈, agent plugin 과 같은 방식, inspector.md §7). 판정 · 기록 = 본체.

```text
mext inspect run --ui <모듈>
  └─ 시나리오 실행기 (본체) ─ 여는 호출 · 기대 비교 · 기록 ─► Inspector ─► 대상 서버
       ├─ inspect ui 서버 (같은 Inspector, 빈 포트, Apps 패널) ── /?view=… ── 화면 렌더 · 화면발 호출 중계 (§10.2 · §10.4)
       └─ UiDriver (plugin) ── 그 페이지를 열고 화면 iframe 안을 조작 · 읽기 · 스크린샷
```

```json
{
  "name": "화면에서 할 일을 추가한다",
  "as": "host",
  "steps": [
    {
      "ui": "todos.list",
      "expect": { "ok": true },
      "actions": [
        { "fill": "input[name=text]", "text": "Buy milk" },
        { "click": "#add button[type=submit]" },
        { "expect": { "calls": [{ "tool": "todos.add", "ok": true }] } },
        { "expect": { "selector": "#items li", "text": "Buy milk" } },
        { "screenshot": "added" }
      ]
    }
  ]
}
```

```text
ui                화면 도구 이름 (그 프로필의 MCP Apps 선언 tools/list 에서 _meta.ui.resourceUri 가 있는 도구)
여는 호출          실행기가 MCP Apps 선언으로 tools/call (call 단계와 같은 경로 · 호출 기록 · 감사 trace)
                  input · confirmed · answers · decline · expect (ok · value · error · audit) · save = call 단계와 같은 규칙 (여는 호출에 적용)
렌더              실행기가 페이지 /?view=<도구>&as=<프로필>&record=<기록 id> 를 드라이버로 연다. 페이지 = 그 기록의 결과로 화면을 띄운다
                  (Apps 패널 "Open view" 와 같은 sandbox · AppBridge · 생명주기, 호출을 다시 하지 않는다)
                  페이지의 #mext-view-status 글자 = loading → ready (tool-result 전달) | failed: <이유> (UI 자원 read 실패 · 기록 없음 등)
                  여는 호출이 오류 = 그 isError 결과를 화면에 그대로 전달 (호스트와 같다). ready 가 시간 안에 오지 않음 = 단계 실패
자동 모드          ?view 로 연 페이지 = 사람 창을 띄우지 않는다: 확인 · 승인 창 = 아니오 · 입력 요청 = 거절 · 링크 열기 · 내려받기 = 거절
                  confirmed: true 인 단계 = 화면발 호출도 처음부터 확인 표시 (사람이 확인했다는 시나리오 선언, call 단계 confirmed 와 같은 뜻)
actions           순서대로. 동작 하나 = 키 하나 (+ 그 동작의 인자). 실패 = 단계 실패 + 나머지 동작 건너뜀 (failures path = actions[<n>])
  click           { "click": "<선택자>" } 화면 안 요소 클릭 (나타나고 누를 수 있을 때까지 기다린다)
  fill            { "fill": "<선택자>", "text": "<값>" } 입력란 값을 바꾼다
  press           { "press": "<선택자>", "key": "<키>" } 키 입력 (Enter · Tab · Escape …, 키 이름 = Playwright 키 이름)
  expect          { "expect": { "selector": …, "text"?: …, "count"?: n } } 화면 안 요소. text = 맞는 요소 중 하나의 글자에 포함 ·
                    count = 맞는 요소 수 · selector 만 = 1개 이상. 맞을 때까지 다시 읽는다 (timeoutMs)
                  { "expect": { "calls": [{ "tool", "ok"?, "value"?, "error"? }] } } 화면발 호출 (via view, 부모 = 여는 호출) 중
                    앞 calls 확인 뒤에 생긴 것을 순서대로 비교 (ok · value · error = call 단계 expect 규칙). 수가 찰 때까지 기다린다
                  한 expect 에 selector 쪽과 calls 를 같이 쓰지 않는다
  screenshot      { "screenshot": "<이름>" } 화면 iframe 의 PNG. "page": true = 페이지 전체. 이름 = [A-Za-z0-9._-]+, 같은 이름 = 덮어쓴다
                  파일 = <스크린샷 폴더>/<시나리오 파일 이름 (확장자 없음)>/<이름>.png
선택자 · 값        화면 문서 기준 CSS 선택자 (드라이버가 페이지 → sandbox proxy iframe → 화면 iframe 으로 들어가 찾는다)
                  {{변수}} 치환 = 선택자 · text · key (§4 save 의 변수). 없는 변수 = 그 동작 실패
                  Playwright 드라이버는 Playwright 선택자 문법도 받는다 (text= · role= …). 드라이버를 바꿔도 되게 = CSS 권장
timeoutMs         동작마다 기다리는 상한 (기본 5000). 화면 열기 (ready) = 이 값과 15000 중 큰 값
결과              outcome = 여는 호출 결과 (call 단계와 같은 모양) + screenshots (파일 경로, cwd 기준) + calls (화면발 호출 요약 { tool, ok, code? })
                  실패한 단계 = 페이지 스크린샷 step-<n>-failure.png 를 같은 폴더에 남기고 screenshots 에 넣는다 (남기지 못함 = 무시)
                  record = 여는 호출 기록 ID. 이름 생략 = "<도구> view as <프로필>"
형식 오류          ui 와 call · commands · agent 를 같이 씀 · 모르는 키 · 동작의 키가 하나가 아님 · 모르는 동작 · 인자 타입 · screenshot 이름 형식
                  = 실행 전 오류 (exit 2, §4 형식 오류와 같다)
페이지 정리        단계가 끝나면 (통과 · 실패) 그 페이지를 닫는다 (화면 teardown 은 기다리지 않는다). 단계마다 새 페이지
```

```text
CLI               mext inspect run [--ui <모듈>] [--screenshots <폴더>] [경로…]
                  모듈 default export = UiDriver, 또는 ({ cwd, env }) → UiDriver | Promise<UiDriver> (--agent 와 같은 규칙)
                  ui 단계가 있는데 --ui 없음 = 사용법 오류 (exit 2). --screenshots 기본 = .mext/inspect/screenshots
                  ui 단계가 있을 때만 실행기가 inspect ui 서버를 127.0.0.1 빈 포트 (sandbox 도 빈 포트) 로 띄우고, 끝나면 드라이버 close · 서버를 닫는다
                  Apps 패널을 켤 수 없는 프로젝트 (ext-apps · rolldown 없음, §10.1) = ui 단계 실패 (APPS_UNAVAILABLE + 이유)
--json            단계 결과 그대로 (outcome.screenshots · calls 포함)
웹 UI             mext inspect ui 의 시나리오 실행 = ui 단계 실패 (UI_UNAVAILABLE: mext inspect run --ui 로 실행). 브라우저 안에서 다른 브라우저를 몰지 않는다
프로그램 API      runScenario(inspector, scenario, { ui: { driver, pageUrl, screenshots } }) (@obov/mext/inspect). pageUrl = 같은 Inspector 의 startUiServer url
```

```text
계약              UiDriver = { name?, open, close? } (@obov/mext/inspect 의 타입). 드라이버는 시나리오 · 기대 결과를 모른다 (조작 · 읽기만)
open              ({ url, frames, timeoutMs, signal? }) → Promise<UiPage>. url 을 새 페이지로 열고 load 까지
                  frames = 페이지 문서에서 화면 문서까지 들어갈 iframe 선택자 목록 (본체가 준다: Apps 패널 · sandbox 구조를 드라이버가 몰라도 되게)
UiPage            click(selector, { timeoutMs }) · fill(selector, text, { timeoutMs }) · press(selector, key, { timeoutMs })
                  texts(selector, { page? }) → string[]  지금 맞는 요소들의 textContent (기다리지 않는다. page = 페이지 문서 기준, 그 외 = 화면 문서)
                  screenshot(file, { page? })            화면 = frames 의 첫 iframe 요소 · page = 페이지 전체. 폴더는 실행기가 만든다
                  close()
                  실패 = throw (사람이 읽을 이유. 실행기가 failures 의 actual 로 싣는다)
close             선택. 모든 시나리오가 끝난 뒤 만든 쪽이 부른다
```

```text
Playwright 드라이버
위치              packages/mext-ui-playwright (@obov/mext-ui-playwright, private workspace 패키지. npm 배포 대상 아님)
                  mext inspect run --ui packages/mext-ui-playwright/src/index.ts
의존              playwright-core (브라우저를 내려받지 않는다). 본체 (@obov/mext) 는 이 패키지를 모른다 (의존성 · import 없음)
브라우저          MEXT_UI_BROWSER = Chromium 계열 실행 파일 경로. 없으면 설치된 Google Chrome (channel chrome). 둘 다 없음 = open 실패 (안내)
                  headless 기본 · MEXT_UI_HEADED=1 = 창 보이기. 브라우저 하나 (첫 open 에 시작) · 단계마다 새 context · 페이지
분리 이유         본체 inspector = 런타임 의존성 없음 (inspector.md §1). Playwright · 브라우저 실행 파일은 크고 설치 환경을 탄다.
                  화면 단계를 쓰지 않는 도입 프로젝트에 설치 부담 · 공급망 표면을 더하지 않는다. 계약 (UiDriver) 만 본체에 두면 다른 드라이버
                  (Puppeteer · 사용자 브라우저 자동화 도구) 로 바꿀 수 있다. 공개 패키지 (예 @obov/mext-test) = 후속 (§13)
```

## 11. 호스트 지원

```text
확인됨 (modelcontextprotocol.io MCP Apps 문서의 지원 목록)
  Claude (web) · Claude Desktop · VS Code GitHub Copilot · Microsoft 365 Copilot · Goose · Postman · MCPJam · Archestra.AI
부분 (확장 지원 표)
  MCP Inspector
확인됨 (실측, 아래)
  ChatGPT: 확장 선언 · UI 자원 read · 모델 호출 결과의 화면 렌더
확인 못함
  Claude Code · Codex CLI (터미널. 화면 미지원이면 일반 도구로 동작, §7)
알려진 차이 (2차 출처)
  VS Code: 화면 호출의 params._meta 를 버린다는 보고 → client 방식 승인 표시가 전달되지 않을 수 있다 (§8)
  일부 클라이언트 라이브러리: visibility 를 무시하고 화면 전용 도구를 모델에게 보인다는 보고 (§6)
```

ChatGPT 실측 (examples/11-todo-app, 2026-11-13, 공개 터널 · 인증 없음)
  프로토콜 2026-07-28 (요청 MCP-Protocol-Version · _meta). clientInfo openai-mcp · "openai-mcp (Codex)" 1.0.0
  clientCapabilities.extensions["io.modelcontextprotocol/ui"].mimeTypes = ["text/html;profile=mcp-app"] (호출 1건 + text/html+skybridge),
  experimental["openai/visibility"], elicitation form (· url), extensions["openai/elicitation"]. Origin 없음 (서버 간 요청)
  등록 시 server/discover → tools/list → 화면 UI 자원 전부 resources/read. 모델 호출 결과 = 화면 렌더 (사용자 확인)
  화면발 tools/call · 승인 (needsApproval) 경로 · entrypoints (§5.1) = 미확인

P8 (지원 표 확정) = §11.1 로 해소 (2026-12-09). 빈 칸 (미확인) 의 실측은 후속이며 구현 단계를 막지 않는다 (§7 판정은 클라이언트 선언 기준).
실측 대상 = examples/11-todo-app (§10.8). Claude Desktop · MCPJam 은 실측하면 열을 더한다.

### 11.1 지원표 (기능 × 호스트 × 인증)

위 기록과 specs/mext.md · specs/extensions.md 의 실측을 한 곳에 모은 판정표. 원 기록은 각 위치에 그대로 둔다 (이 표는 색인).

```text
판정 단계   I = Implemented   mext 구현 완료 (모든 행 해당)
            S = Spec Verified 사양 · 계약 테스트 또는 모의 호스트로 확인 (저장소 tests/)
            H = Host Verified 그 호스트 · 인증 방식에서 실측
            미확인 = 실측 기록 없음 (괄호 = 확인된 최고 단계) · 실패 = 실측에서 동작하지 않음 · 해당 없음
            호스트 하나의 H 는 다른 호스트 · 인증 방식의 지원을 뜻하지 않는다. Production Ready = 기준이 정해지면 추가
열          ChatGPT 무인증 = Work · dots 커넥터 No authentication · ChatGPT OAuth = 같은 커넥터 OAuth (T9 실측 인가 서버)
            Claude Code · Codex · VS Code (2차 = 2차 출처만 있음, 실측 아님)

1 연결 · 도구 (server/discover · tools/list · tools/call)
  ChatGPT 무인증  H  §11 ChatGPT 실측 (2026-11-13) · mext.md §11.3 T1-C
  ChatGPT OAuth   H  mext.md §11.3 T9 OAuth "연결" (PRM → 동적 등록 → PKCE → discover · tools/list)
  Claude Code     H (stdio)  Claude Code 2.1.317 stdio 연결 (impl 6857136, mext.md §6 stdioEra). HTTP 연결 (2026-12-10) = H: Claude Code 2.1.341
                  `claude -p --mcp-config` 로 Bearer demo-host-token 연결. 프로토콜 2026-07-28 · server/discover → tools/list → tools/call (todos.list · add) 성공 (MYA-143)
  Codex           H (부분)  Codex 0.171 (ChatGPT Desktop 로컬 plugin) 이 인증 없는 서버에 initialize (extensions.md §5 "인증 표기", 2026-12-01).
                  Codex CLI 단독 (2026-12-10) = H: codex-cli 0.173.0 `codex exec` 가 Bearer 로 HTTP 연결. 프로토콜 2025-06-18 · tools/list · tools/call (todos.list) 성공 (MYA-143). OAuth = 미확인
  VS Code         미확인 (S: tests/client-compat.test.ts SDK 클라이언트 호환)
2 명령어 title · icons 표시
  ChatGPT 무인증  H  extensions.md §3.3 title · icons 검사 (2026-11-30 메뉴 이름 · 2026-12-01 다크 모드 아이콘)
  ChatGPT OAuth   미확인 (S)
  Claude Code · Codex · VS Code  미확인 (S)
3 Apps 화면 렌더 (ui 명령어 결과)
  ChatGPT 무인증  H  §11 ChatGPT 실측 (확장 선언 · UI 자원 read · 화면 렌더)
  ChatGPT OAuth   미확인 (S)
  Claude Code · Codex  해당 없음 (터미널, ui 확장 미선언). ui 명령어 todos.list 가 일반 도구로 동작 확인 (2026-12-10, MYA-143).
                  clientCapabilities = Claude Code roots · elicitation / Codex elicitation, io.modelcontextprotocol/ui 없음. 화면 렌더는 실측하지 않음
  VS Code         2차 (MCP Apps 문서 지원 목록 · VS Code GitHub Copilot) · 미확인 (S)
4 Apps 화면발 tools/call · 승인 (needsApproval) · entrypoints (§5.1)
  ChatGPT 무인증 · OAuth  미확인 (S)  §11 ChatGPT 실측 마지막 줄. 2026-12-10 자동 실측 시도 (MYA-143): ChatGPT 에 이 서버를 가리키는 등록 커넥터가 없어
                  (플러그인 목록 확인) 새 커넥터 생성이 필요 → 사용자 승인 필요로 중단
  Claude Code     부분 H (needsApproval, 2026-12-10): 서버 ask → InputRequiredResult (ask-0) 전달까지 확인. `claude -p` (비대화) 는 자동 거절 INPUT_DECLINED
                  (감사 approval.confirmed=false, 요청 기록 logs-measure/requests-claude-code.ndjson). 대화형 확인 창 = 미확인. 화면발 호출 · entrypoints = 해당 없음 (화면 미지원)
  Codex           미확인 (S). `codex exec` 승인 정책 never 로 클라이언트가 서버 도달 전 차단 (요청 기록 없음). 대화형 = 미확인
  VS Code         2차: 화면 호출의 params._meta 를 버린다는 보고 (§8 승인 표시 미전달 가능) · 미확인
5 Events 발견 · 구독 · callback 검증 · 전달 (2xx)
  ChatGPT 무인증  H  mext.md §11.3 T1-C · T9 단일 주체
  ChatGPT OAuth   H  mext.md §11.3 T9 OAuth (격리 행의 delivered 200)
  Claude Code · Codex · VS Code  미확인 (S: tests/mcp-events.test.ts · T1-B 가짜 호스트)
6 Events 갱신 · 수명주기 (만료 전 재구독 · 일시 중지 · 삭제 = unsubscribe)
  ChatGPT 무인증  H  mext.md §11.3 T1-C "갱신 · 수명주기" · T9 단일 "갱신"
  ChatGPT OAuth   H  mext.md §11.3 T9 OAuth "토큰 갱신 · 해제" (재구독 직전 refresh)
  Claude Code · Codex · VS Code  미확인 (S)
7 Events 재시작 복구 · 중복 전달
  ChatGPT 무인증  H  mext.md §11.3 T9 단일 "재시작 복구 · 중복" (durable store)
  ChatGPT OAuth   미확인 (S: eventStoreConformance durable 시나리오). OAuth 실측은 메모리 store
  Claude Code · Codex · VS Code  미확인 (S)
8 Events 사용자별 격리 · 권한 철회
  ChatGPT 무인증  해당 없음 (정적 bearer 없음 = 단일 주체. mext.md §11.3 T1-C "인증 선택지")
  ChatGPT OAuth   H  mext.md §11.3 T9 OAuth "격리 · 권한 철회" (철회 → 전달 중단 상한 = 남은 구독 TTL)
  Claude Code · Codex · VS Code  미확인 (S: tests/mcp-events.test.ts 다른 principal = 다른 구독)
9 Events 전달 뒤 호스트 agent 실행 (호스트 동작, mext 보장 밖)
  ChatGPT 무인증  H  mext.md §11.3 T9 단일 "정식 구현 회귀" (원래 대화에 결과)
  ChatGPT OAuth   실패 · 원인 미확인  mext.md §11.3 T9 OAuth "agent 실행", 미결 (T9), Linear MYA-101
  Claude Code · Codex · VS Code  미확인
10 Claude channel 알림 (stdio, experimental claude/channel)
  Claude Code     H  2025 연결 (stdioEra legacy) = 세션에 전달. 2026-07-28 연결 = 호스트가 버림 (같은 실측, plan a7412b1 · impl 6857136)
  그 외           해당 없음 (Claude Code 전용 확장)
```

## 12. 기존 도입 프로젝트 호환

```text
ui 없음           tools/list · resources/list · capabilities · server/discover · manifest · .mext/ · help = 지금과 같다 (바이트 단위)
                  rolldown 요구 없음
새 선택 필드      defineCommand ui · manifest commands[].ui (schemaVersion 1 유지)
manifestHash      불변 (ui 는 해시 입력이 아니다)
고객 CLI          변경 없음 (화면 없음, 원격 경로 = dispatcher 그대로)
mext inspect      화면 명령어가 없는 대상 = 지금과 같다 (Apps 패널 · sandbox 포트 · 추가 스크립트 없음). ui.html 무변경
타입 client       클라이언트 capability 옵션 (§10.3) = 선택. 주지 않으면 지금 요청과 같다
http.md           영향 없음. 화면은 HTTP API 를 직접 부르지 않는다 (호스트가 /mcp 로 중계. HTTP API 는 CORS 를 보내지 않는다, http.md §4.3)
```

깨질 수 있는 지점 (업그레이드 시 확인).

```text
ui:// 접두        ui 를 쓰기 시작한 프로젝트에 ui://<mcp.name>/ 로 시작하는 resources/ 자원이 있으면 빌드 오류 (§4 예약)
                  ui 를 쓰지 않는 프로젝트 = 검사하지 않는다
mcp.name 변경     UI 자원 URI 가 바뀐다 (호스트 캐시 · 저장된 대화의 화면이 옛 URI 를 가리킬 수 있다)
도구 수           execute · split 프로젝트가 ui 를 쓰면 tools/list 에 ui 명령어 도구가 늘어난다 (§5 O1)
```

## 13. 후속

화면 안 타입 client. ext-apps `App.callServerTool` 을 transport 로 쓰는 MextClient (client.md) 로 화면 코드가 `Commands` 타입 · `@obov/mext/action` (http.md §12) 을 그대로 쓰게 한다. 화면 전용 명령어 이름 · 입력이 타입으로 묶인다.
도구 결과의 화면 전용 데이터. 모델 문맥에 넣지 않고 화면에만 주는 값 (사양 확인 필요). 지금은 structuredContent 하나를 함께 쓴다.
화면 출처 표시. 사양이 화면 호출 표시를 정하면 ctx.caller 에 보고값 (client 와 같은 자가 신고, 판정 근거 아님) 으로 싣는다.
UI 드라이버 공개 패키지. Playwright 드라이버 (§10.9) 를 npm 패키지 (예 @obov/mext-test) 로 낼지 = UiDriver 계약이 실제 시나리오로 굳은 뒤. 웹 UI 에서 화면 단계 실행 (지금 = UI_UNAVAILABLE).
