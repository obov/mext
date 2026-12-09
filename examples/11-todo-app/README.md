# 11-todo-app

MCP Apps 호스트 실측용 예제. 할 일 목록 화면 하나 · 명령 6개로 호스트 (mext inspector · 공식 Inspector · ChatGPT 등) 의 동작을 같은 절차로 기록한다.
사양: [specs/apps.md](../../specs/apps.md) (§10.8 실측 예제 · §11 P8). 화면 · visibility 기본은 [10-apps](../10-apps/README.md) 와 같다.

```text
commands/todos/list.ts         T1 화면 진입. ui "./_views/todos.html" → ui://todo/todos.list (모델 · 화면) · entrypoints global · thread (사용자가 직접 연다) ·
                               displayModes (UI 자원 _meta["openai/ui"], inline · fullscreen)
commands/todos/add.ts          T2 추가. 같은 화면 (에이전트가 추가한 결과도 목록 화면으로 그려진다)
commands/todos/toggle.ts       T3 체크. 화면 전용 (visibility ["app"]) + scopes + authorize (자기 항목만)
commands/todos/remove.ts       T4 삭제. 화면 전용 + scopes + authorize
commands/todos/clear-done.ts   T5 완료 항목 일괄 삭제. needsApproval (승인 경로 실측) · 같은 화면
commands/todos/import.ts       T6 파일 가져오기. file entrypoint (.txt · .md, 입력 = FileInput). 화면이 host-resource:// 를 호스트에 read → 줄마다 todos.add
skills/                        todo-triage · todo-setup (onboardingSkill, 설치 뒤 Setup)
commands/todos/_views/         화면 (HTML · TS · CSS). ext-apps App, tool-result 로 목록 수신, host context (테마 · 변수 · 표시 방식) 추종
events.ts                      MCP Events 정의 · 설정 (todoCreated · todoEvents(env), TODO_EVENTS=1 일 때만. README L7)
oauth-dev.ts · oauth-token.ts  실측 전용 OAuth 인가 서버 (alice · bob) · 토큰 검증 (TODO_OAUTH_* 일 때만. README L7 'OAuth 실측')
data.ts                        메모리 저장소. 주체 (principal.id) 별 목록, 처음 보는 주체 = 예시 2개. listFor = 목록 + 그 주체의 설정 (ctx.settings())
mext.config.ts                 데모 토큰 auth · allowedHosts · allowedOrigins · 승인 방식 · 감사 sink (NDJSON) ·
                               설정 (mcp.extensions["com.openai"].settings: hideCompleted · order, state = memoryState())
request-log.ts                 요청 기록 프록시 (clientInfo · capabilities · _meta, NDJSON)
inspect/profiles.json          mext inspect 프로필 (host · viewer · other · anonymous)
inspect/ui/add-todo.json       화면 시나리오 (ui 단계: 추가 · 체크 · 정리 · 스크린샷). mext inspect run --ui 로만 실행
```

모든 결과 = 목록 전체 `{ items, total, done }` (+ `added` · `toggled` · `removed` · `cleared`). 화면은 어느 명령어 결과든 같은 함수로 그린다.
화면 HTML 에 데이터 없음 (§4 내용 규칙): 목록은 tool-result · 화면발 tools/call 결과로만 간다.

## 실행

```bash
npm install                    # 저장소 루트 1회
npm run dev                    # http://127.0.0.1:3310/mcp (mext dev, 화면 = 첫 resources/read 에서 번들)
npm run build                  # .mext/ui/todos/{list,add,clear-done,import}.html (같은 HTML 4개)
```

```text
토큰                 주체           scopes        표면 · 행위자            용도
demo-host-token      demo-host      todos:write   mcp · 미지정             호스트 (모델 · 화면 한 토큰). 승인 = 확인 요청 (MRTR)
demo-viewer-token    demo-viewer    없음          mcp                      읽기 전용 (목록만)
demo-other-token     ada            todos:write   web · human              다른 사람. 자기 목록만, 승인 = 확인 표시 (원격 CLI --yes)
없음                 anonymous      -             mcp                      목록만 (읽기 명령어)
stdio                local:<user>   todos:write   stdio · 미지정           stdio 호스트 (Claude Desktop 등)
```

host 행위자를 정하지 않은 이유: 모델 · 화면 · 사람의 승인 응답이 한 토큰으로 오고 서버는 구분하지 못한다 (§6). agent 로 두면 clear-done 은 늘 `human_required`.
행위자 미지정 + mcp 표면 = ask 방식: mext 가 MRTR 확인 요청을 돌려주고, 호스트가 사람에게 묻는지가 실측 항목이다 (§8).

stdio 호스트 등록: `{ "command": "npm", "args": ["run", "--silent", "stdio", "--prefix", "/abs/path/examples/11-todo-app"] }`

## 승인 경로 (todos.clear-done)

```text
호출자                                    결과
host · 2026-07-28 · elicitation 선언       InputRequiredResult (ask-0 confirm) → accept 재호출 = 실행, decline = INPUT_DECLINED
host · 2026-07-28 · elicitation 없음       INPUT_UNAVAILABLE
host · 2025-11-25 HTTP                     INPUT_UNAVAILABLE
other (web, human) · 표시 없음             APPROVAL_REQUIRED (unconfirmed). 원격 CLI --yes = 확인 표시 → 실행
```

clear-done 은 화면에서도 부르므로 빌드 경고 1줄 (§8, exit 0):

```text
warning: todos.clear-done: approval from a view may not reach the server on some hosts; prefer domain-state approval (specs/apps.md §8)
```

경고가 보이는 곳 = `mext build` 출력만 (exit 0). `mext dev` 시작 출력 · inspector 웹 UI 에는 경고가 없다
(inspector = 명령어 목록의 승인 표시 `✓?` · Approval 행, 화면의 호출 = 확인 창).
경고는 의도적으로 남긴다 (승인 경로가 호스트에서 어떻게 처리되는지가 실측 대상). 실제 서비스에서 사람 확인이 필요한 작업 = 도메인 상태 승인 ([10-apps](../10-apps/README.md)).

## 실측 기록 (NDJSON)

위치 = `TODO_LOG_DIR` (기본 `./logs/`, git 제외).

```text
audit.ndjson      mext 감사 sink. 모든 호출 (readOnly · expose 숨김 시도 포함). command · outcome · surface · client (clientInfo, 자가 신고) ·
                  principal · approval { required, method, confirmed } · input (todos.add 의 text = "[N chars]") · target · summary · traceId
requests.ndjson   요청 기록 프록시. 감사 이벤트에 없는 것: clientCapabilities (2026-07-28 = 요청 _meta, 2025 = initialize) · clientInfo ·
                  _meta 키 (값 = protocolVersion · dev.mext/approval · traceparent 만, 그 외 = 모양 "string(5)" · { keys }) ·
                  헤더 (host · origin · user-agent · mcp-* ) · tool · command · argumentKeys (값 없음) · 응답 요약 (status · resultType ·
                  inputRequests · errorCode · reason · rpcError)
기록 안 함        Authorization · Cookie 값 ("[redacted]") · 도구 인자 값 · 결과 내용 · 할 일 문장
```

```bash
# 터미널 1: mext dev (3310)
npm run dev
# 터미널 2: 프록시 (3311 → 3310). 호스트는 http://127.0.0.1:3311/mcp 로 연결
npm run request-log            # TODO_PROXY_PORT · TODO_TARGET 로 바꾼다
```

프록시는 Host 헤더를 그대로 넘긴다 (mext 의 allowedHosts 가 호스트가 보낸 이름으로 판정).

## 시험 4단계

```text
L1  mext inspect app          브라우저 없음. 화면 명령어 · UI 자원 · visibility 점검       자동 (tests/inspect-app.test.ts)
L2  mext inspect ui           mext inspector 웹 UI 에서 화면 렌더 · 프로필 · CSP · 화면발 호출   수동 (브라우저)
L2-S 화면 시나리오             inspect/ui/add-todo.json (ui 단계) 를 Playwright 드라이버로 다시 실행          자동 (tests/ui-playwright.test.ts, Chrome 없으면 skip)
L3  공식 MCP Inspector CLI    --app-info (mext dev · mext start, stdio)                    자동 (CI verify.yml apps job)
L4  ChatGPT                   공개 HTTPS 터널 + 실제 호스트                                  준비 메모만 (아래)
```

e2e (tests/examples.test.ts 11-todo-app 7건): 명령 6개 결과 · 화면 전용 도구 authorize 거부 · scopes 거부 · 승인 경로 4가지 ·
감사 · 요청 기록 내용과 가림 · mext build → mext start = mext dev.

### L1 mext inspect app (결과: 통과)

```bash
npm run dev
# 다른 터미널. inspect/profiles.json 이 있으므로 토큰 = 프로필 환경변수 (MEXT_TOKEN 아님)
export TODO_HOST_TOKEN=demo-host-token TODO_VIEWER_TOKEN=demo-viewer-token TODO_OTHER_TOKEN=demo-other-token
npm run inspect -- app --strict                 # host
npm run inspect -- app --strict --as viewer
```

```text
todos.add · todos.clear-done · todos.list   resourceUri ui://todo/<id> · visibility model, app (default) · text/html;profile=mcp-app 649531 bytes
todos.remove · todos.toggle                 visibility app
App-only (hidden from the model): todos.remove, todos.toggle
5 view commands: 0 errors, 0 warnings       exit 0 (host · viewer 같다. UI 자원은 scopes 를 보지 않는다)
```

### L2 mext inspect ui (결과: 아래 표, 2026-11-13 로컬 확인)

```bash
npm run dev
export TODO_HOST_TOKEN=demo-host-token TODO_VIEWER_TOKEN=demo-viewer-token TODO_OTHER_TOKEN=demo-other-token
npm run inspect -- ui                           # 대상 = 실행 중인 mext dev (감사 tap 자동 연결). 포트 사용 중 = --port <n>
```

`todos.list` → "Open view as host".

```text
항목                   결과
화면 렌더              통과. 생명주기 UI 자원 read → sandbox proxy ready → ui/initialize (mext-todo 1.0.0, availableDisplayModes inline · fullscreen) →
                       hostContext → initialized → tool-input → tool-result 전부 ✓. 목록 1/2 표시
CSP 위반               0건 (회피 적용 후). 회피 전 1건: script-src blocked eval, 화면 HTML 991:10 = zod 의 new Function("") JIT 검사 (아래)
화면발 호출 추적       통과. 체크 = todos.toggle · 추가 = todos.add 가 "Calls from the view" 에 via view · parent #2 · 호출마다 trace ID ·
                       그 trace 의 감사 이벤트 1건 (input.text = "[29 chars]")
승인 (clear-done)      통과. 화면의 "Clear checked" → inspector 확인 창 "Run todos.clear-done with {}? This command is destructive." → Yes →
                       감사 approval { required, method ask, confirmed true } · 화면 "Cleared 2"
host context           통과. theme dark ↔ light 반영, styles "No variables" = 기본 색, Host 탭 displayMode fullscreen → 화면 높이 확대
                       (화면 안 Fullscreen 버튼은 2026-12-01 제거: 호스트 버튼과 중복, OpenAI UI 지침)
프로필 비교            통과. Open views as host · other · anonymous · viewer = 4열, 주체별 목록 (host 0/1 · 그 외 예시 1/2).
                       viewer 체크 = "PERMISSION_DENIED: todos.toggle requires scopes: todos:write.",
                       anonymous 체크 = "PERMISSION_DENIED: todos.toggle is not read-only and requires an authenticated principal." (화면에 표시)
visibility 위반 거부   재현 못 함. 명령 5개 모두 visibility 에 app 이 있다 (T1 · T2 · T5 기본, T3 · T4 app). 화면이 부를 수 있는
                       model 전용 도구가 없어 inspector 의 거부 경로를 이 예제로는 탈 수 없다 (inspector 쪽 거부는 tests/inspect-ui.test.ts 범위)
```

거부 후 체크박스가 체크된 채 남던 문제 = L2 에서 발견, 화면이 마지막 목록으로 되돌리도록 수정 (수정 후 브라우저 재확인은 하지 않음).

### L2-S 화면 시나리오 (결과: 통과, 2026-12-01 로컬 Chrome)

L2 의 손 확인 중 다시 돌릴 흐름을 시나리오 파일로 (specs/apps.md §10.9). 열기 · 추가 · 체크 · 정리 (확인 = 시나리오의 `confirmed`) · 스크린샷.

```bash
npm run dev
export TODO_HOST_TOKEN=demo-host-token
npm run inspect -- run --ui ../../packages/mext-ui-playwright/src/index.ts inspect/ui/add-todo.json
```

```text
화면에서 할 일을 추가 · 체크 · 정리한다 (inspect/ui/add-todo.json)
  ✓ 1. todos.list view as host (as host, 2023ms)
      screenshots: .mext/inspect/screenshots/add-todo/checked.png, .mext/inspect/screenshots/add-todo/cleared.png
```

`inspect/scenarios/` 가 아니라 `inspect/ui/` 에 둔다: `--ui` 없는 `mext inspect run` (기본 폴더) 이 ui 단계 때문에 사용법 오류가 되지 않게.
`confirmed` 를 빼면 "Clear checked" 의 확인 요청을 자동 모드가 거절한다 (todos.clear-done = INPUT_DECLINED, 화면에 오류 표시).

eval CSP 위반 (F1) 처리:

```text
원인     @modelcontextprotocol/ext-apps/app-with-deps 에 번들된 zod 4 가 객체 스키마를 만들 때 (모듈 로드 시) JIT 가능 여부를
         new Function("") 으로 검사한다. App 생성자가 zod jitless 를 켜지만 (allowUnsafeEval 없음) 스키마 생성보다 늦다.
         try/catch 로 실패를 삼켜 동작은 같고, 브라우저가 securitypolicyviolation 1건을 낸다
회피     commands/todos/_views/zod-jitless.ts = 첫 import 에서 globalThis.__zod_globalConfig = { jitless: true }.
         zod 가 이 전역 객체를 그대로 쓴다. 번들에서 이 줄이 zod 전역 설정 초기화보다 앞에 있는지 e2e 가 확인
결과     inspector CSP 탭 Violations (0). CSP 에 unsafe-eval 을 넣지 않는다
10-apps  같은 원인 (같은 app-with-deps 번들, 회피 없음). 10-apps 는 수정하지 않았다
```

### L3 공식 MCP Inspector --app-info (결과: 로컬 통과, CI = verify.yml apps job)

```bash
npm run build
npx -y @modelcontextprotocol/inspector@2.15.0 --cli --advertise-apps --method tools/list --app-info -- npm run --silent stdio
```

```text
{"hasApp":false,"toolName":"execute"}
{"hasApp":true,"toolName":"todos.add","resourceUri":"ui://todo/todos.add","resourceMimeType":"text/html;profile=mcp-app"}
{"hasApp":true,"toolName":"todos.clear-done","resourceUri":"ui://todo/todos.clear-done","resourceMimeType":"text/html;profile=mcp-app"}
{"hasApp":true,"toolName":"todos.list","resourceUri":"ui://todo/todos.list","resourceMimeType":"text/html;profile=mcp-app"}
{"hasApp":false,"toolName":"todos.remove"}
{"hasApp":false,"toolName":"todos.toggle"}
```

mext dev · mext start (stdio) 모두 같은 출력. `tools/call todos.list --app-info` = hasApp true · exit 0, `--advertise-apps` 없음 = tool_not_found (exit 5).

### L4 ChatGPT 연결 (2026-11-13 1차 실측: 모델 호출 화면 렌더 확인)

주소 등록 · 연결은 사용자가 직접 한다. 이 저장소의 작업은 아래 준비까지.

```text
필요한 것
  공개 HTTPS 터널   cloudflared · ngrok 등 → http://127.0.0.1:3311 (요청 기록 프록시) → 3310 (mext dev). 등록 주소 = https://<터널 호스트>/mcp
  allowedHosts      TODO_ALLOWED_HOSTS=<터널 호스트>  (mext dev 를 띄우는 셸). 터널이 넘기는 Host 와 같아야 한다:
                    403 "Forbidden: host <값> is not allowed." 또는 requests.ndjson 의 headers.host 로 확인
  allowedOrigins    TODO_ALLOWED_ORIGINS=<출처>  요청에 Origin 이 있고 loopback 이 아닐 때만 필요 (서버 간 요청은 보통 Origin 없음, 미확인).
                    403 "Forbidden: origin <값> is not allowed." 의 값을 넣는다
  기록              TODO_LOG_DIR 의 requests.ndjson (capabilities · _meta · 프로토콜 판) · audit.ndjson (client · approval)
  익명 쓰기 모드    TODO_DEMO_ANON=1 (서버를 띄우는 셸) = 토큰 없는 요청도 host 주체 (todos:write, 행위자 미지정). 없음 = anonymous (목록만)
```

> 경고: `TODO_DEMO_ANON=1` 은 시험 전용이다. 공개 주소에서 켜면 주소를 아는 누구나 목록을 추가 · 체크 · 삭제할 수 있다 (메모리 저장소 · 프로세스 한정).
> 시험이 끝나면 터널과 서버를 바로 끈다. 배포 · 상시 공개 서버에는 켜지 않는다.

```bash
TODO_DEMO_ANON=1 TODO_ALLOWED_HOSTS=<터널 호스트> TODO_LOG_DIR=./logs npm run start   # npm run build 후. dev 도 같다
TODO_TARGET=http://127.0.0.1:3310 npm run request-log                                   # 3311
cloudflared tunnel --url http://127.0.0.1:3311                                          # https://<…>.trycloudflare.com
```

```text
R1  인증 없는 공개 주소   데모 토큰은 공개 주소용이 아니다. 토큰 없이 등록하면 anonymous = todos.list 만 (추가 · 체크 · 승인 시나리오 불가).
                          시험 동안만 TODO_DEMO_ANON=1 (위 경고). 터널 주소를 아는 누구나 호출 가능 → 실측이 끝나면 터널 · 서버를 닫는다
R2  프로토콜 판            1차 실측 = 2026-07-28 (요청 MCP-Protocol-Version · _meta). 2025 initialize 요청 없음
```

시나리오 4개 (체크리스트):

```text
[ ] S1 목록 화면 표시     "할 일 목록 보여줘" → todos.list 결과가 화면으로 그려진다
                          확인: requests.ndjson resources/read ui://todo/todos.list · clientCapabilities 의 io.modelcontextprotocol/ui
[ ] S2 화면 체크 반영     화면에서 체크 → todos.toggle (화면 전용) 이 서버에 오고 화면이 갱신된다. 모델 도구 목록에 toggle 이 보이는지도 기록
                          확인: requests.ndjson tool todos.toggle · audit.ndjson outcome success · surface · client
[ ] S3 agent 추가 반영    "우유 사기 추가해줘" → todos.add 결과가 목록 화면으로 그려진다 (이전 화면은 Refresh)
                          확인: audit.ndjson todos.add (input.text = "[N chars]") · 새 화면의 목록
[x] S1 · S3 = 1차 실측: todos.list · todos.add 호출 기록, 화면 렌더 = 사용자 확인. S2 · S4 = 기록 없음 (toggle · clear-done 호출 없음)
[ ] S4 승인 경로          "완료한 항목 지워줘" (모델) · 화면 "Clear checked" (화면) 각각 → 호스트가 확인을 묻는지 · 결과
                          확인: requests.ndjson response.resultType input_required · inputResponses 유무 · errorCode (INPUT_UNAVAILABLE ·
                          APPROVAL_REQUIRED) · meta 의 dev.mext/approval, audit.ndjson approval { method, confirmed }
```

1차 실측 기록 요약 (requests.ndjson, curl 제외):

```text
순서        OAuth 메타 GET 9건 (404) · POST 415 (aiohttp, 등록 사전 점검으로 추정) → server/discover → tools/list →
            resources/read 화면 3개 (등록 때 미리 읽음) → tools/call todos.list → resources/read → tools/call todos.add
clientInfo  openai-mcp 1.0.0 (등록 · 목록) · "openai-mcp (Codex)" 1.0.0 (호출). Origin 없음 · Authorization 없음
선언        extensions["io.modelcontextprotocol/ui"].mimeTypes ["text/html;profile=mcp-app"] (+ "text/html+skybridge" 1건) ·
            experimental["openai/visibility"] · elicitation form (· url) · extensions["openai/elicitation"]
_meta       호출 = progressToken · callId · sessionId · windowId · itemId · traceparent · openai/userLocation · openai/subject ·
            openai/request_id · openai/session · openai/organization (· openai/action_name · connector_id · link_id)
```

### L4-E entrypoints (사이드바 · 대화 탭)

`todos.list` = `extensions: { "com.openai": { entrypoints: ["global", "thread"] } }` → tools/list 의 `_meta["openai/ui"].entrypoints` = `[{ "type": "global" }, { "type": "thread" }]` (MCP Apps 를 선언한 클라이언트).
메뉴 이름 · 아이콘 = 도구 title · icons: todos.list "Todos" · todos.import "Import todos" (`commands/todos/_icons/` svg, theme 없는 타일형 하나), 앱 아이콘 = `mcp.icons` (`assets/todo.svg`).
light · dark 쌍 대신 타일형: ChatGPT Desktop 다크 모드 사이드바가 theme 을 보지 않고 light 아이콘을 그렸다 (2026-12-01 실측). 플러그인 목록 · 입력창 아이콘 = interface `logo` · `composerIcon` (같은 `assets/todo.svg`, viewBox 48).
entrypoint 명령어는 title · icons 필수 (없음 = `--target openai` 빌드 오류. specs/extensions.md §3.3). 바꾼 뒤 ChatGPT 는 커넥터 재연결로 도구 목록을 다시 읽어야 보인다.
`todos.add` 는 필수 입력 (text) 이 있어 entrypoint 가 될 수 없다 (빌드 오류 INVALID_EXTENSION). 사양: [specs/apps.md §5.1](../../specs/apps.md).
`todos.import` = `entrypoints: [{ type: "file", extensions: [".txt", ".md"] }]` (ChatGPT Desktop 전용). 호스트가 `{ file: { name, resourceUri } }` 로 부르고,
화면이 `resourceUri` (host-resource://) 를 호스트에 resources/read 한 뒤 줄마다 `todos.add` (목록 기호 · 빈 줄 · `#` 제목 제외). 서버는 파일을 읽지 않는다.

```text
권한        사이드바 · 탭에서 직접 연 호출 = 모델 · visibility 경로를 거치지 않지만 서버에는 같은 tools/call (입력 {}).
            scopes · authorize · 감사가 그대로 적용된다 (토큰 없음 + TODO_DEMO_ANON 없음 = anonymous 목록만)
ChatGPT     커넥터가 도구 목록을 다시 읽어야 entrypoint 가 보인다 (재연결 · 새로고침 또는 재등록)
[ ] E1 global   사이드바 (전역 탐색) 에 Todos 항목 → 열면 전체 화면 목록. 기록: tools/call todos.list argumentKeys [] · _meta 키
[ ] E2 thread   대화 안 탭 추가 메뉴에 todos.list → 열면 대화 탭에 목록. 대화마다 다른 인스턴스
[ ] E3 화면 동작 entrypoint 로 연 화면에서 체크 · 추가 → todos.toggle · todos.add 가 서버에 오는지 (S2 와 같은 확인)
[ ] E4 file     Desktop 에서 .md 파일을 Todo 로 열기 → tools/call todos.import argumentKeys [file] → 줄 수만큼 todos.add. host-resource:// 가 서버에 오지 않는지 (requests.ndjson)
```

mext inspector 로 같은 흐름 (브라우저, 공개 터널 불필요):

```text
npm run dev · npm run inspect -- ui (다른 터미널, TODO_HOST_TOKEN=demo-host-token)
Apps 탭 todos.list     Host 탭 openai/deepLink 입력 (예: /done) → ui/initialize hostContext (메시지 기록. 이 화면은 값을 쓰지 않는다). Fullscreen 버튼 = 표시 방식 요청
Apps 탭 todos.import   "Open a file (.txt, .md)" → FileInput 호출 + tool-input → 화면이 read (inspector 가 응답) → todos.add 줄 수만큼
                       서버로 간 host-resource 요청 = fail 칩
```

### L5 plugin 묶음 (`mext build --target openai · claude`)

`mext.config.ts` 의 `plugin` + `skills/` (todo-triage · todo-setup) → `.mext/targets/openai/`. 사양: [specs/extensions.md §5](../../specs/extensions.md).

```sh
npx mext build --target openai   # Plugin (openai): .mext/targets/openai/ (todo@0.1.0, 2 skills, mcp.json)
npm run dev                      # 다른 터미널
export TODO_HOST_TOKEN=demo-host-token
npx mext test --target openai    # 산출물 · 서버 점검 · todos.import file · todos.list global · thread 모의 열기 (감사 success) · codex · 체크리스트
npx mext test --target openai --json --no-codex > baseline.json      # 기준 저장
npx mext test --target openai --no-codex --baseline baseline.json    # 기준과 다르면 exit 1
```

```text
plugin.json   $schema · name · version · description · extensions["com.openai"] interface · onboardingSkill ./skills/todo-setup/SKILL.md (.codex-plugin 없음)
mcp.json      todo = streamable-http http://127.0.0.1:3310/mcp (공개 시험 = L4 터널 주소로 바꾼다)
skills/       todo-triage · todo-setup (본문의 todos.* = Registry 명령어. 이름이 바뀌면 빌드 경고 SKILL_COMMAND_REF)
assets/       todo.svg (interface logo · composerIcon)
```

ChatGPT 에 넣는 묶음 2종 (`--bundle`). 같은 서버를 등록 연결 (.app.json) 과 묶은 서버 (mcp.json) 로 함께 넣지 않는다 (연결 2개).

```sh
# 업로드: ChatGPT Plugins > + > Add custom MCP server (공개 URL, 인증 없음) > Create as a plugin → 브라우저 URL 의 plugin_asdk_app… 복사
TODO_APP_ID=plugin_asdk_app_… npx mext build --target openai --bundle upload --archive
#   → .mext/targets/openai-upload.zip (.app.json id = asdk_app_…, mext 가 plugin_ 접두를 뗀다 · mcp.json 없음)
#   ChatGPT Plugins > Upload plugin. 다시 올릴 때 plugin.version 을 올린다

# 로컬 (ChatGPT Desktop, 등록 없이 묶은 서버로 직접 연결): 이름 todo-local · 표시 "Todo (local)"
TODO_MCP_URL=https://<터널 호스트>/mcp npx mext build --target openai --bundle local
#   → .mext/targets/openai-local/ (mcp.json = type · url 만) + openai-local.marketplace.json. 출력의 설치 명령을 직접 실행 (mext 는 홈에 쓰지 않는다)
#   Desktop 재시작 → Plugins 개인 탭 "Todo (local)" 설치. 바꾼 뒤 = plugin 폴더 다시 복사 · 재시작
```

2026-12-01 실측 (로컬 묶음, codex-mcp-client 0.171): OAuth 메타데이터 탐색 404 → initialize · tools/list · tools/call 200. 사이드바 "Todos" + 타일 아이콘.
mcp.json 에 OpenAI 문서의 인증 표기 (extensions["com.openai"].auth) 를 넣으면 Codex 가 "unknown field `extensions`" 로 서버를 붙이지 않는다.

표시 방식: 화면 안 Fullscreen 버튼 없음 (호스트가 전환 버튼을 준다. OpenAI UI 지침 "Do not add dedicated buttons for changing display modes").
preferredDisplayMode = inline 유지: 대화 중 호출은 목록이 흐름 안에 보이고, entrypoint (사이드바 · 탭) 로 열면 ChatGPT 가 전체 화면으로 연다.

Claude plugin (`mext build --target claude`, 사양 §5.2). 같은 `plugin` 설정 + `extensions["com.anthropic"]` (displayName · marketplace) → `.mext/targets/claude/`.

```sh
npx mext build --target claude   # Plugin (claude): .mext/targets/claude/ (todo@0.1.0, 2 skills, .mcp.json, marketplace.json)
npx mext build --target all      # openai · claude 둘 다
claude plugin validate .mext/targets/claude/.claude-plugin/plugin.json   # Validation passed
claude --plugin-dir .mext/targets/claude plugin details todo           # Todo (todo) 0.1.0 · Skills (2) · MCP servers (1) todo
claude --plugin-dir .mext/targets/claude mcp list                      # plugin:todo:todo: http://127.0.0.1:3310/mcp (HTTP) - ✔ Connected (npm run dev 중)
npx mext test --target claude    # 산출물 · 서버 점검 (디렉터리 도구 요건) · claude plugin validate · 체크리스트 (npm run dev 중)
npx mext test --target all --no-codex   # openai 단계 + claude 단계 한 보고서
```

--plugin-dir = 그 실행만 로드 (설치 · 설정 변경 없음). 설치 = `claude plugin marketplace add ./.mext/targets/claude` → `claude plugin install todo@mext-todo` (사용자 설정에 기록).
2026-12-01 실측 (claude 2.1.333): 위 세 명령 결과 그대로.
mext test --target claude = 0 fail, 1 warn (loopback URL). 모든 도구 title · hint 있음 (Claude 디렉터리 제출 요건: todos.add "Add todo" · clear-done ·
remove · toggle 에도 title).
validate = provides mcp todo http · todo:todo-setup · todo:todo-triage, directory info ICON_MISSING · PRIVACY_URL_MISSING (사용자 설정 변경 없음).
2026-12-02 Chat 실측 (L4 터널 주소로 빌드한 zip, Customize > Plugins > Upload plugin): Skill 로드 · 실행. 서버 = plugin 의 Connectors 탭에서 연결해야 호출
(연결 전 = 요청 0건, Claude 가 "no Todo connector" 응답). 연결 후 Claude-User 요청 = server/discover · tools/list · resources/read ui://todo/todos.list ·
tools/call todos.list 모두 200, 2026-07-28 판 · io.modelcontextprotocol/ui 선언, OAuth 탐색 없음. Cowork = Chat 과 합쳐져 별도 시험 없음.

```text
.claude-plugin/plugin.json        name · displayName "Todo" · version · description · author · license
.claude-plugin/marketplace.json   mext-todo (owner = author) · plugins [{ name: todo, source: "./" }] = 이 폴더가 곧 marketplace
.mcp.json                         todo = { type: http, url: http://127.0.0.1:3310/mcp } (loopback = Claude Code 만. Chat · Cowork = L4 공개 https 주소)
skills/                           todo-triage · todo-setup (openai 묶음과 같은 파일)
```

### L6 설정 (ChatGPT plugin 상세 화면, structured settings)

`mext.config.ts` 의 `mcp.extensions["com.openai"].settings` → capability `openai/settings` + `settings.read` · `settings.update` 도구 (mext 가 만든다).
값 = 주체별 `state` 저장 (memoryState = 재시작에 사라진다). 명령어 = `ctx.settings()` (data.ts `listFor`). 사양: [specs/extensions.md §3.3](../../specs/extensions.md).

```text
hideCompleted   boolean (기본 false). true = 목록 결과 items 에서 끝난 항목을 뺀다 (total · done = 전체)
order           "added" (기본) · "open-first" (열린 항목 먼저)
List 그룹 버튼   todos.list (MCP App 도구 = ChatGPT 가 설정 위 modal 로 화면을 연다)
```

```text
mext test --target openai   단계 3 = read · update { set: { hideCompleted: true } } · read · 복원 왕복, 단계 5 = 상세 화면 · 버튼 체크리스트
mext inspect ui             오른쪽 Settings 탭 = 상세 화면 모의 (컨트롤 · Save = 바뀐 값만 · Todos 버튼). 프로필마다 다른 값
[ ] G1 ChatGPT              plugin 상세 화면에 List 그룹 (Hide completed todos · Order · Todos 버튼) → 바꾸고 다시 열어도 유지 → 대화에서 todos.list 결과에 반영
```


### L7 MCP Events (webhook, specs/mext.md §11.3)

`todos.add` 가 성공하면 `todo.created` (`events.ts` 의 defineEvent, 밖으로는 `{ id, text }`) 를 낸다. `TODO_EVENTS=1` 이면 MCP 클라이언트가
`events/list` 로 발견하고 `events/subscribe` 로 webhook 을 등록한다 (`mext.config.ts` 의 `events.mcp`). 저장 = 메모리 (store 미설정: 서버 재시작 =
구독 · 미전달 이벤트 사라짐, 클라이언트 재구독으로 구독만 복구).

```text
켜기                TODO_EVENTS=1 · TODO_EVENT_CALLBACK_HOSTS=<callback 호스트,…> (필수. 사람이 확인한 호스트만)
구독 인자           keyword (선택) = 텍스트에 포함된 할 일만 (대소문자 무관)
수신 권한           구독자가 그 할 일을 볼 수 있을 때만 (할 일 = 추가한 주체의 목록). 다른 토큰이 추가한 할 일은 안 간다
인증                webhook 구독 = 인증 필요. 토큰 없음 (anonymous) = -32024. TODO_DEMO_ANON=1 이면 토큰 없는 요청도 host 주체
callback            https · allowlist 호스트 · 공인 IP (구독 · 전달 때마다 확인) · 리디렉션 금지 · 처음 1회 challenge 응답 필요
전달                성공한 todos.add 1건 = 구독마다 Delivery 1건 (worker, 5xx · 429 · 네트워크 = 재시도 최대 10회 · 24h). 실패 = stderr "mext: mcp events: …" (secret · payload 없음)
기록                요청 기록 프록시 (L4) = events/subscribe · unsubscribe 의 event · argumentKeys · delivery.callbackHost · ttlMs.
                    secret 은 모양 (string(n)) 만, callback 경로 · 질의 · 인자 값은 남기지 않는다
구독 유지시간      TODO_EVENT_TTL_MS=<ms> (선택, 최소 60000) = 기본 · 최대 유지시간. 갱신 실측용 (짧게 두고 재구독 여부를 본다).
                    없음 = 기본 15분 · 최대 24h. 갱신 = 같은 키 (주체 · url · 이름 · 인자) 로 events/subscribe 재호출
처음 호스트 찾기    callback 호스트를 모르면 TODO_EVENT_CALLBACK_HOSTS=pending.invalid 로 띄운다. 첫 구독은 -32602 (allowlist 밖) 로
                    거절되고 requests.ndjson 에 callbackHost 가 남는다. 사람이 그 호스트를 확인한 뒤 넣고 다시 띄운다 (구독은 재시도)
```

보장 범위 (§11.3 '전달 보장'): mext 가 아는 마지막 단계 = 호스트의 2xx 수신이다. 2xx 는 "호스트가 받았다"이지 agent 가 실행 · 완료했다는 뜻이
아니다 (agent 실행 = 호스트 동작, mext 관측 밖). 메모리 store 는 durable 이 아니라 재시작에 미전달 이벤트가 사라진다. 같은 이벤트가 두 번 갈 수
있으므로 (2xx 뒤 기록 전 장애) 수신 측은 webhook-id 로 거른다. 운영 = 공유 durable store 를 `events.store` 로 넘긴다 (`eventStoreConformance`
로 검사, DB · ORM 은 프로젝트가 고른다).

```bash
TODO_EVENTS=1 TODO_EVENT_CALLBACK_HOSTS=<호스트> TODO_ALLOWED_HOSTS=<터널 호스트> TODO_LOG_DIR=./logs npm run dev
```

> 경고: 공개 주소로 띄울 때는 위 L4 의 조건을 그대로 지킨다. 데모 토큰은 공개 주소용이 아니고, `TODO_DEMO_ANON=1` 은 주소를 아는 누구나
> 구독할 수 있게 한다. 데이터는 이 예제의 메모리 목록뿐이며 다른 서비스 비밀값 · 데이터에 연결하지 않는다. 실험이 끝나면 터널 · 서버를 닫는다.

#### OAuth 실측 (사용자 2명 · 토큰 갱신 · 권한 철회)

주체가 둘인 구독을 보려면 `oauth-dev.ts` (실측 전용 인가 서버, 사용자 alice · bob + 접속 암호) 를 같은 공개 호스트에 붙인다. `TODO_OAUTH_ISSUER` ·
`TODO_OAUTH_SECRET` 이 있으면 `mext.config.ts` 가 OAuth 메타데이터 (PRM) 를 내고 그 서버가 발급한 토큰만 받는다 (주체 = `sub`). 이때 데모 토큰은
거절한다.

```text
인가 서버           node oauth-dev.ts (4100). 공개 호스트의 /.well-known/oauth-authorization-server · openid-configuration · /authorize · /token ·
                    /register 를 4100 으로, 나머지를 프록시 (3311) 로 보낸다 (터널 ingress path 규칙)
서버                TODO_OAUTH_ISSUER=https://<공개 호스트> TODO_OAUTH_SECRET=<32자 이상, 두 프로세스 같은 값> (+ 위 TODO_EVENTS 설정)
접속 암호           TODO_OAUTH_PASSPHRASE=<12자 이상> (인가 서버만). 로그인 화면에서 사용자를 고르고 암호를 넣는다
토큰                access 300초 (TODO_OAUTH_TOKEN_TTL) · refresh 회전. 기록 = 발급 · 갱신 · 거부 사건만 (토큰 · 암호 없음)
권한 철회           curl -X POST 'http://127.0.0.1:4101/revoke?user=bob' (loopback 관리 포트, 터널에 연결하지 않는다) · /restore · /state
ChatGPT             사용자마다 커넥터 하나 (같은 URL, 인증 = OAuth) → 로그인 화면에서 alice · bob 각각 승인 → Work 에서 구독 요청
```

비밀값 (`TODO_OAUTH_SECRET` · 암호) 은 저장소 밖 파일 (권한 600) 에 두고 실측 뒤 지운다. 결과는 specs/mext.md §11.3 'ChatGPT 실측 (T9 OAuth …)'.
