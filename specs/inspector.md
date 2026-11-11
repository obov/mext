# inspector — mext 서버 검증 도구 (`mext inspect`)

mext 서버를 명령어 단위로 확인하는 도구. JSON-RPC 메시지가 아니라 "누가 (호출자 프로필) 어떤 명령어를 불러 무엇이 나왔나" 를 다룬다.
`ctx.caller` · `expose` · `authorize` · `scopes` · 감사 (mext.md §4 · §11.1) 의 결과를 호출자를 바꿔 가며 눈으로 · 파일로 검증한다.
CLI · 웹 UI · 에이전트가 같은 프로필 · 시나리오 파일을 쓴다.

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
mext inspect run [<시나리오...>]        시나리오 실행 (§4). 경로 생략 = inspect/scenarios
mext inspect profiles                   프로필 목록 (이름 · 설명 · 토큰 환경변수 이름과 설정 여부 · 헤더 이름). 값은 출력하지 않는다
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
              commands  = 그 프로필에게 보이는 목록 확인. visible (전부 보여야 한다) · hidden (전부 없어야 한다)
expect        ok        true = 성공해야 한다 · false = 오류여야 한다
              value     성공 값의 일부. 객체 = 적은 키만 비교 (재귀) · 배열 = 길이와 각 요소 (요소는 같은 규칙) · 그 외 = 같은 값
              error     오류 code 문자열, 또는 오류 본문의 일부 { "code": …, "reason": … } (적은 키만 비교)
              expect 없음 = 실행만 하고 통과 (결과는 기록)
              미구현: audit = 이 호출의 감사 이벤트 일부 (§6)
answers       입력 요청의 답 (client.md §2.2): confirm (true · false) · form (값 객체 · false = 거절) · url (true · false). 종류별로 한 번 적으면 그 종류의 요청마다 쓴다
              적지 않은 종류의 요청 = INPUT_UNAVAILABLE. decline: true = 입력 · 확인 요청을 모두 거절 (INPUT_DECLINED)
save          { "<변수>": "<값 경로>" }. 성공 값에서 점 구분 경로 (items.0.id) 로 꺼내 이후 단계의 input 에서 {{변수}} 로 쓴다
              "{{변수}}" 가 문자열 전체 = 꺼낸 값 그대로 (타입 유지), 문자열 일부 = 문자열로 끼워 넣는다. 없는 변수 = 그 단계 실패
실행          단계 순서대로. 실패한 단계가 있어도 끝까지 실행한다 (--bail = 첫 실패에서 멈춤)
결과          단계마다 { step, name, as, pass, durationMs, outcome (ok · 값 또는 오류 본문 · commands 단계 = 보인 ID), failures: [{ path, expected, actual }],
              record (호출 기록 ID) }. name 을 적지 않으면 "<명령어> as <프로필>"
              시나리오 pass = 모든 단계 pass. 사람용 출력 = 단계별 ✓ · ✗ 한 줄 + 실패 항목, --json = 결과 객체
형식 오류      모르는 키 · call 과 commands 를 같이 씀 · 없는 프로필 = 실행 전에 파일 경로 · 단계 번호와 함께 오류 (exit 2)
```

## 5. 웹 UI

미구현: 이 절 전체. 범위 = 다음 계획

## 6. 감사 이벤트

미구현: 이 절 전체. 범위 = 다음 계획

## 7. 에이전트 plugin

미구현: 이 절 전체. 범위 = 다음 계획
