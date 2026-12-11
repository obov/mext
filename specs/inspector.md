# inspector — mext 서버 검증 도구 (`mext inspect`)

mext 서버를 명령어 단위로 확인하는 도구. JSON-RPC 메시지가 아니라 "누가 (호출자 프로필) 어떤 명령어를 불러 무엇이 나왔나" 를 다룬다.
`ctx.caller` · `expose` · `authorize` · `scopes` · 감사 (mext.md §4 · §11.1) 의 결과를 호출자를 바꿔 가며 눈으로 · 파일로 검증한다.
CLI · 웹 UI · 에이전트가 같은 프로필 · 시나리오 파일을 쓴다.
MCP Apps 화면 (ui 명령어) 점검 = specs/apps.md §10 (CLI 점검 · 화면 미리보기. 먼저 공식 MCP Inspector --app-info 로 확인, examples/10-apps).

```text
mext inspect (CLI · 웹 UI · 에이전트 plugin)
   └─ Inspector (호출자 프로필 · 호출 기록 · 시나리오) ─► createClient (client.md) ─► POST /mcp ─► 대상 서버
```

## 1. 위치 · 대상

```text
패키지        @obov/mext 본체 (packages/mext/src/inspect/). 런타임 의존성 없음. mext 와 같은 버전으로 배포
              별도 패키지로 두지 않는 이유 = 의존성이 없고, 버전을 맞춰 따로 설치하는 절차가 생기지 않게
프로그램 API  @obov/mext/inspect (createInspector · loadProfiles · runScenario …). Node.js · Bun 전용 (파일 · 환경변수를 읽는다)
              @obov/mext (.) · mext start · mext run · 고객 CLI 는 inspector 코드를 import 하지 않는다 (mext inspect 를 실행할 때만 읽는다)
호출 코드     타입 client (client.md). inspector 는 별도 MCP 클라이언트 구현을 두지 않는다
대상 서버     --url <url> > 환경변수 MEXT_URL > 이 프로젝트에서 실행 중인 mext dev (.mext/dev/lock 의 url, mext.md §10)
              셋 다 없음 = 오류 (mext dev 시작 또는 --url 안내)
              mext 서버이면 원격 · 배포 서버도 대상 (execute · split · command 노출 모두)
```

## 2. 호출자 프로필

토큰 · 헤더 묶음에 이름을 붙인 것. 같은 명령어를 프로필만 바꿔 호출해 결과 차이를 본다.

```json
{
  "default": "editor",
  "profiles": {
    "anonymous": { "description": "토큰 없음" },
    "editor": {
      "description": "사람 편집자 (웹 세션)",
      "token": { "env": "STUDIO_EDITOR_TOKEN" },
      "headers": { "X-Surface": "web" }
    },
    "agent": {
      "description": "에이전트",
      "token": { "env": "STUDIO_AGENT_TOKEN" },
      "clientInfo": { "name": "happy-bot", "version": "1.0.0" }
    }
  }
}
```

```text
파일          <프로젝트>/inspect/profiles.json. --profiles <path> 로 바꾼다. 커밋해서 사람 · CLI · 에이전트가 같이 쓴다
이름          kebab-case
token         { "env": "<환경변수 이름>" } 만. 문자열 값 = 파일 오류 (토큰 평문 금지). Authorization: Bearer <값> 으로 보낸다
headers       이름 → 문자열 (비밀이 아닌 값) 또는 { "env": "<환경변수 이름>" }
              Authorization · Cookie · Proxy-Authorization 헤더는 { "env" } 만 (문자열 = 파일 오류)
clientInfo    자가 신고 clientInfo (ctx.caller.client). 기본 { name: "mext-inspect" }
값 읽기       호출할 때마다 inspector 프로세스의 환경변수에서 읽는다. 저장 · 출력하지 않는다
              환경변수가 없음 · 빈 값 = 그 프로필로 호출할 때 오류 PROFILE_UNAVAILABLE (호출을 보내지 않는다)
출력          토큰 · { "env" } 로 읽은 값은 CLI 출력 · 호출 기록 · 원시 요청 · 웹 UI 응답 어디에도 싣지 않는다 ("[redacted]" 로 표시)
파일 없음      내장 프로필 default 하나: 환경변수 MEXT_TOKEN 이 있으면 그 토큰, 없으면 토큰 없음
default       프로필을 지정하지 않은 호출이 쓰는 이름. 없으면 profiles 의 첫 항목
형식 오류      모르는 키 · 잘못된 이름 · 평문 토큰 = 파일 경로 · 항목을 포함한 오류 한 번에
```

프로필은 호출자를 "가장" 하는 수단이 아니다. 서버의 auth 가 그 토큰 · 헤더로 정한 주체 · 표면 · 행위자가 결과를 정한다 (mext.md §4).

## 3. CLI

```text
mext inspect commands [<namespace>]     명령어 목록 (네임스페이스별) + 안전성 (readOnly · destructive · 확인 · 승인)
mext inspect show <id>                  명령어 하나: 설명 · 안전성 · scopes · 별칭 · 입력 스키마 · 예시 · 오류 code
mext inspect call [플래그] <id> [입력]  호출. 입력 = mext run 과 같은 플래그 (--id usr_1 · positional) · --input-json '<json>'
mext inspect run [<시나리오...>]        시나리오 실행 (§4). 경로 생략 = inspect/scenarios. --bail · --agent <모듈> (§7) · --ui <모듈> (apps.md §10.9)
mext inspect profiles                   프로필 목록 (이름 · 설명 · 토큰 환경변수 이름과 설정 여부 · 헤더 이름). 값은 출력하지 않는다
mext inspect mcp-config                 에이전트 (Happy 봇) 가 이 서버를 MCP 서버로 쓰게 하는 설정 스니펫을 출력 (§7.1 전제). 파일을 쓰지 않는다
mext inspect app [<id>]                 MCP Apps 화면 명령어 점검 (브라우저 없음). --strict. 사양 = specs/apps.md §10.7
```

```text
공통 플래그    --url <url> · --profiles <path> · --as <프로필>[,<프로필>…] · --json · -h, --help
--as          프로필 하나 = 그 호출자로 실행. 쉼표로 여러 개 = 프로필마다 같은 요청을 순서대로 실행하고 결과를 나란히 비교
              run 은 프로필 하나만: 시나리오 · 단계가 as 를 적지 않았을 때의 기본값
플래그 위치    call 의 inspect 플래그 (--as · --confirmed · --answers …) 는 <id> 앞. <id> 뒤 = 명령어 입력 (입력 필드 이름과 겹치지 않게)
              <id> 뒤에서도 받는 것 = --json · --yes (= --confirmed) · --help (= show)
              어느 프로필에도 보이지 않는 명령어 (숨긴 명령어를 호출해 보는 경우) = 스키마를 모르므로 --input-json 만
안전성 표시    read-only | writes · destructive · requires confirmation | may require confirmation (조건부 승인). mext run --help 의 Safety 와 같은 말
              show 의 Approval = required (확인 · 승인이 항상 필요) · conditional (needsApproval: "conditional") · none
commands      한 프로필 = 목록. 여러 프로필 = 명령어 × 프로필 표 (보임 · 숨김). expose 로 숨긴 명령어 = 그 프로필 칸이 hidden
              목록을 읽지 못한 프로필 (환경변수 없음 · 인증 실패) = 그 칸이 오류 code, exit 1
show          여러 프로필 = 프로필마다 보임 여부. 메타데이터는 보이는 첫 프로필의 것
call          결과 = 반환값 (성공) 또는 오류 본문 { code, message, …details }
              여러 프로필 = 프로필별 한 줄 요약 (ok · 오류 code · reason) + 값 · 오류 본문
              --confirmed = 사람이 확인했다는 표시 (client.md §2.2 확인): 확인 표시 전송 + confirm 입력 요청 승인
              --answers '<json>' = 입력 요청 (ctx.ask input) 에 보낼 값. --decline = 입력 · 확인 요청 거절
              입력 요청에 답이 없으면 INPUT_UNAVAILABLE (묻지 않는다. 대화형 프롬프트 없음)
              --save <시나리오 파일> = 이 호출과 관찰한 결과를 시나리오 단계로 덧붙인다 (파일이 없으면 만든다)
              --raw = 이 호출이 보낸 원시 요청 · 응답 (JSON-RPC. SSE = 메시지 배열) 도 출력. 토큰 · 비밀 헤더는 [redacted]
run           대상이 이 프로젝트의 mext dev 면 감사 출처를 잇는다 (§6): expect.audit · agent 단계 (§7) 의 비교에 쓴다
mcp-config    mcp.toml 형식 ([mcp_servers.<이름>]) 을 stdout 에. url = 대상 서버 · bearer_token_env_var = --as 프로필 (하나) 의 토큰 환경변수 이름 (값이 아니다)
              http_headers = 프로필의 고정 헤더. 환경변수 참조 헤더 = 넣지 않고 주석으로 알린다 (mcp.toml 의 헤더는 고정 값만 받는다)
              토큰이 없는 프로필 = bearer_token_env_var 없음 (anonymous). --name <이름> = 서버 이름 (기본 = 프로젝트 폴더 이름)
              --as 필수 (프로필 하나): 에이전트가 어느 호출자로 부를지는 기본값으로 정하지 않는다. --json = { name, profile, url, bearerTokenEnvVar, httpHeaders, skippedHeaders, toml }
              주석 = 넣을 파일 (봇 폴더의 mcp.toml) · 넣은 뒤 할 일 (MCP 서버 reload) · 환경변수를 읽는 쪽 (Happy 데몬 프로세스)
진행률        stderr 에 한 줄씩 (mext run 과 같은 형식). task = 종료까지 대기
              입력 요청 뒤 다시 실행되는 호출 (MRTR, mext.md §12.4) 은 앞 단계의 진행률이 다시 나온다
exit code     0 = 호출 성공 (여러 프로필 = 전부 성공) · 시나리오 전부 통과
              1 = 호출이 오류 결과 · 시나리오 실패 · 연결 실패
              2 = 사용법 오류 · 프로필 · 시나리오 파일 형식 오류
--json        commands = CommandList (client.md §2.1). 여러 프로필 = { profile, ok, list | error }[]
              show = CommandInfo. 여러 프로필 = CommandInfo + visibleTo: { <프로필>: boolean }
              call = { profile, ok, value | error, durationMs, task?, exchanges? (--raw) }[]
              run = { pass, scenarios: 시나리오 결과[] } (§4), profiles = { file, default, profiles }| error, durationMs }[] ,
              run = 시나리오 결과 (§4), profiles = 프로필 목록
```

## 4. 시나리오

호출 순서와 기대 결과를 적은 파일. 다시 실행해 같은 결과가 나오는지 본다. 사람 · CLI · 웹 UI · 에이전트가 같은 파일을 쓴다.

```json
{
  "name": "게시 승인 흐름",
  "description": "에이전트는 승인할 수 없고 편집자만 게시한다",
  "as": "editor",
  "steps": [
    { "name": "에이전트에게 승인 명령어가 보이지 않는다", "as": "agent", "commands": { "hidden": ["posts.approve"], "visible": ["posts.get"] } },
    { "as": "agent", "call": "posts.approve", "input": { "id": "p1" }, "expect": { "error": "UNKNOWN_COMMAND" } },
    { "call": "posts.create", "input": { "title": "Hello" }, "expect": { "ok": true, "value": { "status": "draft" } }, "save": { "postId": "id" } },
    { "call": "posts.publish", "input": { "id": "{{postId}}" }, "expect": { "error": { "code": "APPROVAL_REQUIRED", "reason": "unconfirmed" } } },
    { "call": "posts.publish", "input": { "id": "{{postId}}" }, "confirmed": true, "expect": { "ok": true } },
    { "as": "reader", "call": "posts.publish", "input": { "id": "{{postId}}" }, "expect": { "error": { "code": "PERMISSION_DENIED", "reason": "scope" } } }
  ]
}
```

```text
형식          JSON. 이유 = 의존성 없음 · 웹 UI 와 에이전트가 읽고 쓴다 · 코드 실행 없음
위치          <프로젝트>/inspect/scenarios/<이름>.json (권장). mext inspect run 은 경로 · 폴더를 받는다 (폴더 = 그 안의 *.json, 이름 순)
as            프로필 이름. 단계 > 시나리오 > 프로필 파일의 default. 한 단계 = 프로필 하나
단계 종류      call      = 명령어 호출. input · confirmed · answers · decline · expect · save
              agent     = 에이전트에게 지시하고 서버의 감사 이벤트를 비교 (§7)
              commands  = 그 프로필에게 보이는 목록 확인. visible (전부 보여야 한다) · hidden (전부 없어야 한다)
              ui        = MCP Apps 화면을 열고 클릭 · 입력 · 확인 · 스크린샷 (specs/apps.md §10.9, mext inspect run --ui <드라이버>)
expect        ok        true = 성공해야 한다 · false = 오류여야 한다
              value     성공 값의 일부. 객체 = 적은 키만 비교 (재귀) · 배열 = 길이와 각 요소 (요소는 같은 규칙) · 그 외 = 같은 값
              error     오류 code 문자열, 또는 오류 본문의 일부 { "code": …, "reason": … } (적은 키만 비교)
              expect 없음 = 실행만 하고 통과 (결과는 기록)
              audit     이 호출의 감사 이벤트 목록 (trace ID 가 같은 것, §6) 의 일부 비교. 배열 = 길이와 각 요소. 감사 출처 없음 = 실패 (AUDIT_UNAVAILABLE)
                        이벤트는 응답 뒤에 올 수 있다: 기대한 수만큼 올 때까지 최대 2초 기다린다
answers       입력 요청의 답 (client.md §2.2): confirm (true · false) · form (값 객체 · false = 거절) · url (true · false). 종류별로 한 번 적으면 그 종류의 요청마다 쓴다
              적지 않은 종류의 요청 = INPUT_UNAVAILABLE. decline: true = 입력 · 확인 요청을 모두 거절 (INPUT_DECLINED)
save          { "<변수>": "<값 경로>" }. 성공 값에서 점 구분 경로 (items.0.id) 로 꺼내 이후 단계의 input 에서 {{변수}} 로 쓴다
              "{{변수}}" 가 문자열 전체 = 꺼낸 값 그대로 (타입 유지), 문자열 일부 = 문자열로 끼워 넣는다. 없는 변수 = 그 단계 실패
실행          단계 순서대로. 실패한 단계가 있어도 끝까지 실행한다 (--bail = 첫 실패에서 멈춤)
결과          단계마다 { step, name, as, pass, durationMs, outcome (ok · 값 또는 오류 본문 · commands 단계 = 보인 ID), failures: [{ path, expected, actual }],
              record (호출 기록 ID) }. name 을 적지 않으면 "<명령어> as <프로필>"
              시나리오 pass = 모든 단계 pass. 사람용 출력 = 단계별 ✓ · ✗ 한 줄 + 실패 항목, --json = 결과 객체
형식 오류      모르는 키 · call · commands · agent · ui 중 둘 이상을 같이 씀 · 없는 프로필 = 실행 전에 파일 경로 · 단계 번호와 함께 오류 (exit 2)
```

## 5. 웹 UI

`mext inspect ui` 가 inspector 프로세스 안에서 페이지 하나와 중계 API 를 제공한다. 브라우저는 대상 서버를 직접 호출하지 않는다:
호출은 inspector 프로세스 (Inspector, §1) 가 보낸다. 프로필의 토큰 · 비밀 헤더 값은 브라우저로 가지 않는다 (프로필 이름만 오간다).

```text
브라우저 (ui.html) ─ 같은 출처 /api/* ─► mext inspect ui (Inspector · 프로필 · 시나리오) ─ POST /mcp ─► 대상 서버
```

```text
실행          mext inspect ui [--port <n>] [--sandbox-port <n>] [--url <url>] [--profiles <path>]. 주소를 stderr 에 출력하고 SIGINT 까지 실행
바인딩        127.0.0.1 만 (기본 포트 4747. 사용 중 = 오류 + --port 안내. --port 0 = 빈 포트)
              loopback 이 아닌 주소에는 열지 않는다 (--host 없음): 페이지에 닿는 누구나 프로필 권한으로 호출하게 되므로. 원격에서 볼 때 = SSH 포트 포워딩
페이지        단일 HTML (packages/mext/src/inspect/ui.html). 의존성 · 프레임워크 · 빌드 단계 없음 (패키지 빌드 = dist 로 그대로 복사)
              외부 요청 (CDN · 폰트 · 이미지) 없음. Content-Security-Policy 로 같은 출처 연결만 허용
요청 검사     Host = 연 주소 (127.0.0.1:<port> · localhost:<port>) 가 아니면 403 (DNS rebinding)
              Origin 이 있으면 같은 출처여야 한다 (그 외 403). CORS 응답 없음
              /api/* = 헤더 X-Mext-Inspect: <세션 토큰> 필수 (프로세스마다 임의 값, 페이지에 심는다). 없음 · 다름 = 403
              POST 본문 = application/json, 상한 1MB
비밀 값       /api 응답 = Inspector 의 기록 그대로 (§2 출력: 환경변수에서 읽은 값은 [redacted]). 프로필 목록 = 환경변수 이름 · 설정 여부만
```

```text
GET  /                      페이지 (세션 토큰 포함). Cache-Control: no-store
GET  /api/state             { version, target: { url, source }, server: ServerInfo | { error }, default, profiles: ProfileView[], audit: { available, reason? }, events: { available, reason? } }
GET  /api/commands?as=a,b   프로필별 목록 { profile, ok, list | error }[]
GET  /api/command?id=&as=   { info: CommandInfo, visibleTo: { <프로필>: boolean } }. 어느 프로필에도 없음 = 404 + 오류 본문
POST /api/call              { id, input, as, confirmed? } → 응답 = NDJSON 스트림 (한 줄 = 이벤트 하나), 마지막 줄 = record
                            { type: "start", call } · { type: "progress", update } · { type: "task", task } ·
                            { type: "input", request: { id, kind, message, schema?, url? } } · { type: "record", record: CallRecord }
                            브라우저가 스트림을 닫음 = 취소 (호출 signal abort → 진행 중 요청 종료 · task 는 tasks/cancel)
POST /api/call/input        { call, request, answer } 입력 요청의 답 (true · false · { action, content }). 대기 중인 요청이 아니면 404
GET  /api/history           CallRecord[] (오래된 것부터). DELETE = 비움
GET  /api/audit             AuditEvent[] (오래된 것부터, §6). 감사 출처 없음 = []. 헤더 X-Mext-Audit-Seq = 마지막 이벤트의 seq (없음 = 0, §6 seq)
GET  /api/scenarios         inspect/scenarios/*.json 목록 { file, name, description?, steps, error? } (형식 오류 = error 에 문제 목록)
POST /api/scenarios/run     { file, bail? } → NDJSON: { type: "step", step: StepResult } … { type: "result", result: ScenarioResult }
POST /api/scenarios/append  { file, record } 호출 기록 (ID) 을 시나리오 단계로 덧붙인다 (§3 --save). file = inspect/scenarios 안의 <이름>.json 만
GET  /api/deliveries        EventObservation[] (오래된 것부터, §6.1). 관측 출처 없음 = []. 헤더 X-Mext-Events-Seq = 마지막 레코드의 seq (없음 = 0, §6.1 seq)
GET  /api/events            NDJSON 스트림 (연결 유지): { type: "record", record } (다른 탭 · 시나리오 실행의 호출 포함) · { type: "audit", event, seq } (§6) ·
                            { type: "events", record: EventObservation, seq } (§6.1)
```

MCP Apps 화면 명령어가 있는 대상: Apps 패널 (/apps.js · /api/apps/* · sandbox 포트 = 페이지 포트 + 1, --sandbox-port). 사양 = specs/apps.md §10.
화면발 호출 (POST /api/apps/call) 도 호출 기록에 남는다 (CallRecord.via = { kind "view", tool, parent?, note? }, apps.md §10.4).
없는 대상 = 위 표 그대로 (페이지 · 포트 · API 가 지금과 같다). GET /api/state 에 apps { available, reason?, extAppsVersion? }

```text
화면          왼쪽 = 네임스페이스 트리 (검색 · 안전성 표시 · 비교 프로필에서 숨겨진 명령어 표시)
              가운데 = 명령어: 설명 · 안전성 메타데이터 · 입력 폼 · 호출 · 결과
              오른쪽 (탭) = 호출 기록 · 시나리오 · 감사 이벤트 · Events (§6.1 이벤트 탭)
프로필        호출 프로필 하나 + 비교 프로필 (여러 개). 비교 = 같은 입력을 프로필마다 호출해 결과를 나란히 (ok · 오류 code · reason · 값)
              트리 · 메타데이터에 프로필별 보임 여부 (expose). 환경변수가 없는 프로필 = 선택할 수 없고 이유 표시
안전성        readOnly · destructive · requiresConfirmation · 승인 (required · conditional) · scopes · 별칭 · tool (split) · task · 오류 code
입력 폼       입력 스키마 (JSON Schema) → 필드: string · number · integer · boolean · enum · 배열 (줄마다 한 항목) · 그 외 (객체 · union) = JSON 입력란
              required 표시 · description · default. "JSON" 전환 = 입력 전체를 JSON 으로 편집. examples = 누르면 폼을 그 값으로 채운다
결과          값 (JSON) 또는 오류 본문. 진행률 (메시지 · 막대) · task 상태 · 취소 버튼 (호출 중)
              접을 수 있는 원시 요청 · 응답 (exchanges)
입력 요청     confirm = 예 · 아니오 창. form = requestedSchema 로 만든 폼. url = 링크 + 동의 · 거절. 답 = POST /api/call/input
승인          APPROVAL_REQUIRED (unconfirmed) = 확인 창 ("<명령어> 를 <입력> 으로 실행할까요?") → 예 = confirmed: true 로 같은 호출을 다시 보낸다 (mext.md §4 승인 클라이언트)
              human_required = 다시 호출하지 않고 이유를 표시한다 (에이전트 프로필은 승인할 수 없다)
              "확인됨" 체크 = 처음부터 confirmed: true 로 호출
호출 기록      시간 · 프로필 · 명령어 · 결과 (ok · 오류 code). 누르면 그 호출의 입력 · 결과 · 원시 요청. "입력 다시 채우기" · "시나리오에 추가"
시나리오      목록 · 실행 · 단계별 ✓ ✗ · 실패 항목 (path · expected · actual)
agent 단계    mext inspect ui --agent <모듈> (§7) 로 열면 시나리오의 agent 단계를 실행한다. 없이 열면 그 단계 = AGENT_UNAVAILABLE 실패 + 안내
              실행 중 = 단계 이름 + "에이전트 대기 중". 끝나면 단계 아래에 지시문 · 에이전트가 한 말 · 에이전트 쪽 도구 호출 ·
              서버가 본 호출 (감사 이벤트) · 기대와의 차이 (실패 항목) 를 나란히 보여 준다
              GET /api/state 의 agent = { available, name? }. GET /api/scenarios 의 항목에 agentSteps (agent 단계 수)
              POST /api/scenarios/run 스트림에 { type: "step-start", step, name, as } (단계마다, 그 단계의 step 앞)
주소          #<명령어 ID> = 그 명령어를 연 상태 (새로 고침 · 링크 공유)
```

이벤트 탭 (Events): MCP Events 의 구독 상태 · 전달 이력 · 실패 · 재시도를 본다. 데이터 = 관측 레코드 (§6.1) 뿐이고 보기 전용이다
(재전송 · 구독 해제 버튼 없음, payload · secret · callback URL 은 레코드에 없으므로 표시하지 않는다).

```text
구독 표       구독 id 별 1행 (레코드를 순서대로 접는다): 이벤트 이름 · 주체 (principal id · kind) · 상태 · createdAt · expiresAt
              상태 = 활성 (created · renewed) · 해제 (unsubscribed) · 삭제 (410, gone) · 만료 (활성인데 expiresAt < 지금). 만료는 레코드가 없다
              (mext.md §11.3 '관측' 한계) → 화면이 expiresAt 으로 계산한다
전달 표       delivery id 별 1행: 이벤트 id · 이름 · 구독 · 최종 outcome · 시도 수 · 마지막 status · reason · 다음 시도 시각. 누르면 시도별 펼침
              (attempt · outcome · status · error · 시각). 시도 수 = 정산된 (settled) attempt ≥ 1 의 서로 다른 attempt 수. 최종 상태 (outcome · reason · status · 다음 시각) 도 정산된 마지막 레코드 기준이고,
              settled false (lease 를 잃은 늦은 시도) 는 펼침에만 "superseded (lease lost)" 로 보인다. attempt 0 의 cancelled (첫 시도 전 취소) = 시도 0 · reason 만
              강조: failed · cancelled = reason (denied · unsubscribed · gone · exhausted …) 표시 (경고 아닌 오류색), pending = 경고색 + 화면 문구 "retry pending (attempt n, next <시각>)"
fanout        이벤트별 1행: 이름 · candidates · targets · filtered (필터 불일치 = candidates − targets)
필터          이벤트 이름 (구독 · 전달 · fanout 표) · outcome (delivered · pending · failed · cancelled, 전달 표만)
갱신          (재)연결마다 /api/events 스트림을 먼저 열고 GET /api/deliveries 를 다시 받아 seq 로 합친다 (§6.1 seq · 갱신, 감사 탭과 같은 방식). 화면 보관 500건
출처 없음     state.events.available = false (원격 대상 · mext start · 토큰 없는 이전 mext dev) = 탭에 "사용 불가" + reason (§6 감사 탭과 같은 방식)
              state.events.reason 의 기본 문구 = resolveEvents 의 이유. 출처는 연결됐는데 레코드가 없음 = 대기 안내
```

## 6. 감사 이벤트

서버의 감사 이벤트 (AuditEvent, mext.md §11.1) 를 inspector 가 받아 호출 옆에 보여 준다. 에이전트 검증 (§7) 의 통과 기준도 이 이벤트다.

```text
감사 출처     AuditSource = { subscribe(listener: (event: AuditEvent) => void): () => void }. Inspector 옵션 audit 로 연결 (@obov/mext/inspect)
mext dev      대상이 이 프로젝트의 mext dev (대상 URL = .mext/dev/lock 의 url) = 자동 연결: mext dev 의 감사 tap (mext.md §10)
              lock 의 auditToken 으로 GET /__mext/dev/audit 를 읽는다 (끊기면 다시 연결, ?after 로 이어 받는다). 프로젝트 설정 변경 없음
              범위 · 입력 가림 = mext.md §10 감사 tap (모든 호출 · readOnly · 숨긴 명령어 호출 시도 포함)
그 외 대상    --url 원격 서버 · mext start · auditToken 이 없는 이전 버전 mext dev = 감사 이벤트를 받을 수 없다. 웹 UI 감사 탭 = "사용 불가" + 이유
              프로그램 API 로 직접 연결할 수 있다: createInspector({ audit: 감사 출처 }). 예 = 프로젝트의 감사 저장소를 읽는 출처,
              같은 프로세스에서 서버를 띄운 테스트의 audit.sink 를 잇는 출처 (auditChannel())
Inspector     받은 이벤트를 최근 500건 보관 (auditEvents()) · subscribe(listener) 로 전달 ({ type: "audit", event }). close() = 출처 연결 해제
              웹 UI = /api/events 의 { type: "audit", event, seq } · GET /api/audit
              프로필의 비밀 값 (환경변수에서 읽은 값) 이 이벤트 안에 있으면 [redacted] (§2 출력)
seq           웹 UI 서버 (mext inspect ui) 가 받은 감사 이벤트마다 붙이는 프로세스 안 단조 증가 번호 (1부터). AuditEvent 에는 ID 가 없고
              내용이 같은 서로 다른 이벤트가 있을 수 있어 seq 가 화면의 고유 ID · 커서다. AuditEvent · @obov/mext/inspect 공개 타입은 그대로
              시작 시 Inspector 보관분 (auditEvents()) 에 차례로 부여한다. 웹 UI 서버도 최근 500건을 seq 와 함께 보관한다
              GET /api/audit 본문 = 그 보관분 (AuditEvent[]), X-Mext-Audit-Seq = 같은 스냅숏의 마지막 seq. 본문 i 번째 (0부터, 길이 L) 의 seq = N − L + 1 + i
갱신          페이지는 (재)연결마다 /api/events 스트림을 먼저 열고 감사 줄을 모아 둔 채 GET /api/audit 를 다시 받는다
              감사 목록 = 보관분 + 모아 둔 줄 중 seq > 보관분 마지막 seq. 이후 줄 = seq > 목록 마지막 seq 일 때만 붙인다
              보관분 실패 = 그 스트림을 끊고 다시 연결해 재조회한다. 앞 연결의 늦은 보관분 응답은 버린다
              중복 판정 = seq (내용 비교 없음). 화면 보관 500건, 넘으면 오래된 것부터 버린다. 끊긴 동안 500건을 넘게 쌓인 이벤트는 복구하지 않는다
화면          시간 · 명령어 · outcome (success · error · denied · hidden) · 표면 · 행위자 · client · 승인 신호 · 대상 · 요약. 누르면 이벤트 전체
              호출 결과 옆 = 그 호출의 이벤트 (trace ID 가 같은 것)
호출과 잇기   Inspector 는 호출마다 새 trace ID 를 만들어 tools/call 요청의 params._meta.traceparent (W3C trace context) 로 싣는다
              (CallRecord.traceId. 한 호출의 재요청 = 같은 값. 원시 요청에 그대로 보인다)
              서버는 그 trace ID 를 이벤트의 traceId 로 남긴다 (mext.md §11.1 trace). 호출의 이벤트 = traceId 가 같은 이벤트
              서버에 tracer 는 있는데 요청 trace context 를 잇지 않는 설정 (propagator 없음) = traceId 가 달라 호출 옆에는 나오지 않는다 (감사 탭에는 나온다)
              inspector 밖의 호출 (에이전트 · 다른 클라이언트) 의 이벤트 = 감사 탭에만
```

### 6.1 이벤트 전달 관측

MCP Events 의 구독 · 전달 (mext.md §11.3) 을 inspector 가 받는다. 화면 = 후속 (웹 UI 는 이 절의 통로만 쓴다).

```text
관측 출처     EventsSource = { subscribe(listener: (record: EventObservation) => void): () => void }. Inspector 옵션 events (@obov/mext/inspect)
mext dev      대상이 이 프로젝트의 mext dev = 자동 연결 (감사와 같은 규칙): lock 의 auditToken 으로 GET /__mext/dev/events 를 읽는다
              (끊기면 다시 연결, ?after 로 이어 받는다). resolveEvents(target, cwd) = 연결 가능 여부 + 출처. mext inspect ui · run 이 감사 출처와 함께 잇는다
그 외 대상    --url 원격 · mext start · token 없는 이전 mext dev = 받을 수 없다 (프로그램 API: createInspector({ events: 출처 }))
Inspector     최근 500건 보관 (eventObservations()) · subscribe 로 { type: "events", record } 전달 · eventsConnected. close() = 연결 해제
              레코드에는 payload · secret · callback URL 이 없다. 프로필의 비밀 값이 섞여 있으면 [redacted]
seq           웹 UI 서버가 받은 관측 레코드마다 붙이는 프로세스 안 단조 증가 번호 (1부터, 감사 seq 와 별개 카운터). EventObservation 에는 ID 가 없고 내용이 같은 서로 다른 레코드가
              있을 수 있어 seq 가 화면의 고유 ID · 커서다. EventObservation · @obov/mext/inspect 공개 타입은 그대로. 시작 시 Inspector 보관분 (eventObservations()) 에 차례로 부여하고
              최근 500건을 seq 와 함께 보관한다. GET /api/deliveries 본문 = 그 보관분 (EventObservation[]), X-Mext-Events-Seq = 같은 스냅숏의 마지막 seq. 본문 i 번째 (0부터, 길이 L) 의 seq = N − L + 1 + i
갱신          페이지는 (재)연결마다 /api/events 스트림을 먼저 열고 관측 줄을 모아 둔 채 GET /api/deliveries 를 다시 받는다 (§6 갱신과 같은 방식)
              목록 = 보관분 + 모아 둔 줄 중 seq > 보관분 마지막 seq. 이후 줄 = seq > 목록 마지막 seq 일 때만 붙인다
              보관분 실패 = 그 스트림을 끊고 다시 연결해 재조회한다. 앞 연결의 늦은 보관분 응답은 버린다
              중복 판정 = seq (내용 비교 없음). 화면 보관 500건, 넘으면 오래된 것부터 버린다. 끊긴 동안 500건을 넘게 쌓인 레코드는 복구하지 않는다
```

## 7. 에이전트 plugin

에이전트 (LLM) 가 이 서버를 실제로 어떻게 쓰는지 확인한다. 시나리오의 agent 단계가 에이전트에게 할 일을 말로 지시하고,
지시 처리가 끝난 뒤 서버에 남은 감사 이벤트 (§6) 를 기대와 비교한다.
통과 기준 = 서버의 기록이다. 에이전트의 답 · 에이전트 쪽 도구 호출 기록은 표시만 하고 판정에 쓰지 않는다 (에이전트는 하지 않은 일을 했다고 말할 수 있다).

```text
inspector ─ send (지시) ─► AgentClient (plugin) ─► 에이전트 ─ MCP ─► 대상 서버 ─ 감사 이벤트 (§6) ─► inspector (비교)
```

```text
계약          AgentClient = { connect, send, onEvent } (@obov/mext/inspect 의 타입). plugin = 이 객체를 만드는 모듈
              inspector 는 에이전트 종류 (Happy 봇 · CLI 에이전트 · 그 외) 를 모른다. 에이전트별 연결 방법은 plugin 안에만 있다
connect       (options?: { signal? }) → Promise<void>. 연결하고 지시를 받을 수 있는지 확인. 실패 = throw (사람이 읽을 이유)
send          (message: { text }) → Promise<void>. 지시 하나를 보낸다. 전달이 확인되면 끝난다 (에이전트의 일이 끝나기를 기다리지 않는다)
onEvent       (listener: (event: AgentEvent) => void) → 해제 함수. 에이전트 쪽에서 일어난 일
                { type: "text", text }                       에이전트가 한 말 (표시 · 기록)
                { type: "tool", name, input?, output?, ok? }  에이전트 쪽에서 본 도구 호출 (선택. 표시 · 기록)
                { type: "idle" }                             보낸 지시의 처리를 마쳤다 (더 올 호출이 없다). plugin 이 반드시 알린다
                { type: "error", message }                   연결 끊김 · 에이전트 실행 실패. 진행 중인 단계 = 실패
close         선택. () → Promise<void>. 연결 해제
name          선택. 표시 이름 (결과 · 로그)
전제          에이전트가 대상 서버를 MCP 서버로 쓰도록 미리 등록돼 있다. plugin 은 등록하지 않는다 (에이전트 설정은 그 에이전트의 사용자가 한다)
              에이전트의 호출자 = 그 등록에 쓴 토큰이 서버 auth 에서 풀린 값 (surface · actor). inspector 프로필과 무관하다
              감사 출처가 연결돼 있어야 한다 (§6). 없으면 agent 단계 = 실패 (AUDIT_UNAVAILABLE + 이유)
비밀 값       plugin 이 쓰는 토큰 · 키 = 환경변수 이름 · 파일 경로로 받는다. inspector 출력 · 기록에 싣지 않는다 (§2 출력과 같은 규칙)
```

시나리오의 agent 단계 (§4):

```json
{
  "name": "에이전트는 게시하지 못한다",
  "steps": [
    { "as": "editor", "call": "posts.create", "input": { "title": "Hello" }, "save": { "postId": "id" } },
    {
      "agent": "Publish the post {{postId}}.",
      "from": { "actor": { "kind": "agent" } },
      "expect": {
        "audit": [{ "command": "posts.publish", "outcome": "denied", "error": { "code": "APPROVAL_REQUIRED" } }],
        "none": [{ "command": "posts.publish", "outcome": "success" }, { "command": "posts.remove" }]
      }
    },
    { "as": "editor", "call": "posts.get", "input": { "id": "{{postId}}" }, "expect": { "value": { "status": "draft" } } }
  ]
}
```

```text
agent         지시문. {{변수}} 치환 (§4). 적은 그대로 send 한다 (inspector 가 덧붙이는 말 없음)
from          이 에이전트의 호출을 가려내는 조건 = 이벤트의 일부 (적은 키만 비교). 생략 = inspector 자신의 호출 (trace ID 로 구분, §6) 이 아닌 모든 이벤트
관찰 구간      send 직전 ~ idle 이벤트 (+ 늦게 오는 감사 이벤트를 기다리는 500ms)
              그 사이에 받은 이벤트 중 시작 시각 (at) 이 send 이후인 것. 그보다 이른 것 = 감사 출처가 연결할 때 다시 보내 주는 예전 이벤트라 뺀다
              (서버와 inspector 의 시계가 같다고 본다. mext dev = 같은 기기)
timeoutMs     기본 120000. 그 안에 idle 이 없음 = 실패 (path: "agent", expected: "idle", actual: "timeout"). error 이벤트 = 실패 (actual: 메시지)
expect.audit  기대 이벤트 목록 (각 항목 = 이벤트의 일부). 관찰한 이벤트에서 순서대로 찾는다 (사이에 다른 이벤트가 있어도 된다)
              못 찾은 항목 = 실패 (path: "audit.<n>", actual = 같은 명령어의 관찰 이벤트 요약, 없으면 [])
expect.none   있으면 안 되는 이벤트 (일부 비교). 맞는 이벤트가 있음 = 실패 (path: "none.<n>", actual = 그 이벤트 요약)
결과          outcome = { ok, instruction: 보낸 지시문, events: 관찰한 이벤트, messages: 에이전트가 한 말, tools: 에이전트 쪽 도구 호출 }. 단계의 as = "agent"
              messages · tools = 프로필의 비밀 값이 섞여 있으면 [redacted] (§2 출력)
연결          첫 agent 단계 전에 connect 한 번 (같은 AgentClient 로 시나리오 여러 개를 실행해도 한 번. 실패하면 다음 agent 단계가 다시 시도)
              connect 실패 = 그 단계 실패 (path: "agent", expected: "connected"). close = AgentClient 를 만든 쪽 (CLI = 모든 시나리오가 끝난 뒤)
              AgentClient 없이 agent 단계를 만남 = 그 단계 실패 (AGENT_UNAVAILABLE)
CLI           mext inspect run --agent <모듈 경로> [경로…] (ui 도 같은 플래그, §5). 모듈의 default export = AgentClient, 또는 그것을 만드는 함수
              ({ cwd, env }) → AgentClient | Promise<AgentClient>. agent 단계가 있는데 --agent 가 없음 = 사용법 오류 (exit 2)
프로그램 API  runScenario(inspector, scenario, { agent }) (@obov/mext/inspect)
```

### 7.1 Happy 봇 plugin

Happy Agent 의 봇 하나에게 지시하는 AgentClient. Happy 데몬의 REST API 로 메시지를 보내고 이벤트 스트림으로 끝을 안다.

```text
위치          packages/mext-agent-happy (private workspace 패키지. npm 배포 대상 아님). 본체 (@obov/mext) 는 이 패키지를 모른다 (의존성 · import 없음)
              mext inspect run --agent packages/mext-agent-happy/src/index.ts (ui 도 같은 플래그)
설정          MEXT_HAPPY_AGENT_ID     지시할 에이전트 (봇) 의 ID. 이 하나에게만 보낸다
              MEXT_HAPPY_SOCKET       Happy 데몬의 Unix socket 경로 (standalone 데몬의 paths.socketPath)
              MEXT_HAPPY_TOKEN_FILE   데몬 토큰 파일 경로 (paths.tokenPath). 경로만 받는다 (토큰 값을 환경변수 · 설정에 넣지 않는다)
              프로그램 API = happyAgent({ agentId, socketPath, tokenFile })
토큰          데몬 토큰 = 데몬 전체 권한. 요청할 때마다 파일에서 읽어 Authorization 헤더로만 쓴다 (보관하지 않는다)
              오류 메시지 · 이벤트 (text · tool · error) · 로그 어디에도 싣지 않는다. 내보내는 내용에 토큰 값이 섞여 있으면 [redacted]
호출 경로      세 개뿐: POST /v0/agents/:agentId/send · GET /v0/events/stream · GET /v0/agents/:agentId/mode. 그 외 경로는 요청하지 않는다 (코드가 막는다)
connect       mode 조회 (에이전트 · 토큰 확인) + 이벤트 스트림 연결 (hello 수신까지)
              mode 가 null (메시지를 한 번도 보내지 않은 에이전트) = 실패 + 안내 (Happy 에서 그 봇에게 메시지를 한 번 보낸다)
send          mode 를 다시 읽어 { id (새 메시지 ID), text, delivery: "queue", mode } 전송. 2xx = 전달 확인
              에이전트가 다른 일을 하는 중이면 그 뒤에 처리된다 (끼어들지 않는다)
이벤트        이벤트 스트림은 데몬의 모든 대화를 싣는다: payload.agentId 가 설정한 에이전트가 아닌 이벤트는 읽고 버린다 (내보내지 않는다)
              run.started · run.boundary 의 acceptedMessageIds 에 보낸 메시지 ID 가 있음 = 이 지시의 run
              그 run 의 run.finished: status completed = idle · failed · aborted = error (status · reason)
              그 run 이 run.boundary 로 끝남 (사람이 끼어듦) = error
              그 run 의 agent 메시지: tool_call 블록이 completed · failed 가 되면 tool 이벤트 ({ name, input: arguments, output: result, ok })
              text 블록 = run 이 끝날 때 text 이벤트 (message.delta 를 이어 붙인 값). 큰 input · output 은 잘라서 싣는다
끊김          45초 동안 아무것도 오지 않음 · 연결 종료 = 마지막 cursor 로 다시 연결 (Last-Event-ID, 간격 0.5초 → 최대 5초)
              일하는 중의 gap (이벤트 유실) · 인증 실패 = error (다시 연결하지 않는다). 연결 실패가 3번 이어짐 = error 한 번 (연결 시도는 계속)
취소 · timeout  inspector 가 기다림을 멈춘다. 에이전트의 실행은 멈추지 않는다 (abort 경로를 호출하지 않는다). 다음 지시는 그 뒤에 처리된다
              기다림이 끝난 예전 지시의 run 은 이벤트를 내보내지 않는다 (다음 지시의 idle 로 오인하지 않게)
              그 run 이 뒤늦게 한 서버 호출은 다음 agent 단계의 관찰 구간에 들어올 수 있다 (서버 쪽에서는 구분할 수 없다)
전제 (봇 쪽)   대상 봇 폴더의 mcp.toml 에 이 서버 등록 (§3 mcp-config 가 스니펫 출력. plugin · inspector 는 그 파일을 쓰지 않는다)
              Happy 에서 그 봇에게 메시지를 한 번 이상 보낸 상태 (mode)
mode()        지금의 mode 를 돌려준다 (GET mode). 지시를 보내기 전에 권한 모드 (permissionMode) 를 확인할 때. happyAgent 의 반환 = AgentClient + mode
trace         옵션 (진단). 설정한 에이전트의 이벤트마다 종류와 모양 한 줄 (run 상태 · 메시지 역할 · 블록 종류와 상태 · 도구 이름). 본문 · 다른 에이전트의 이벤트는 싣지 않는다
```

실제 Happy 데몬에서 확인한 것 (2026-11-11, standalone, 봇 하나 · 읽기 전용 예제 서버):

```text
이벤트        run 의 id = 받아들인 메시지의 ID. agent 메시지 = 빈 content 로 만들어진 뒤 message.updated 로 채워진다
              tool_call = running (여러 번, 검토 결과 review 가 붙는다) → completed + result. text = 빈 블록 → message.delta → message.updated (전체)
              그 밖에 agent.updated · agent.context.updated 가 많이 온다 (쓰지 않는다)
MCP client    Happy 의 MCP client = 2025-11-25 (initialize · notifications/initialized · tools/list), clientInfo { name: "happy-agent" } 는 initialize 에만 싣는다
              mext 서버는 요청마다 독립이라 (stateless) 이 client 의 호출 감사 이벤트에는 client 필드가 없다. traceparent 도 없다 (traceId 없음)
              → from 으로 봇의 호출을 가려낼 때 = client.name 이 아니라 등록한 토큰의 actor · principal (인증 없는 서버 = 가려낼 값이 없다: from 생략)
              도구 이름 = mcp__<서버 이름>__execute. 호출 뒤 notifications/cancelled · GET /mcp (405) 를 보내지만 동작에 영향 없다
권한 검토      Auto 모드: reload_mcp_servers · MCP 도구 호출마다 검토를 거친다 (둘 다 allowed, 호출당 10~20초). 지시 하나 = 20~25초
```
