# 07-stateful

`state` 를 주입하면 켜지는 기능: tasks 확장 (`task: true`) · 자원 구독 (`subscriptions/listen` + `ctx.resourceUpdated`).
URL 모드 `ctx.ask` 와 그 연결 페이지 (`routes/`) 도 함께. `state` 없이는 지금처럼 stateless (task 명령어 = 동기 실행, 구독 ack 에서 제외).

```text
07-stateful/
├── commands/
│   ├── deploy.ts               # task: true · ctx.progress · ctx.ask (prod 확인) · ctx.resourceUpdated · ctx.signal
│   ├── rollback.ts             # needsApproval · destructive → /mcp = URL 승인 (실험적), CLI = ask
│   └── github/repos.ts         # URL 모드 ctx.ask → /connect/github
├── resources/deploys/status.ts # deploys://{env}/status · subscribe: true
├── routes/connect/github.ts    # GET /connect/github?state=… (URL 모드 연결 페이지, 데모 = 바로 연결)
├── routes/approve/[id].ts      # GET · POST /approve/<id> (URL 승인 페이지: ctx.approvals read · grant · deny)
├── app.ts                      # ctx.app: 배포 상태 · GitHub 연결 (메모리)
└── mext.config.ts              # state: memoryState() · secret · approval (mcp = url) · auth (데모 토큰 Bearer demo-<name>)
```

```text
기능                    조건                                   이 예제
tasks 확장               state.store + task 명령어 + 클라이언트 선언   deploy
resourceSubscriptions   state + subscribe: true 자원              deploys://{env}/status
URL 모드 ctx.ask         클라이언트 elicitation.url 선언            github.repos
routes                  routes/ 파일 (HTTP 전용)                  /connect/github · /approve/[id]
URL 승인 (실험적)        approval.surfaces "url" + state.store.take   rollback (/mcp)
```

```ts
// mext.config.ts
state: memoryState(),              // 단일 프로세스 (dev · stdio · 인스턴스 1개). 다중 인스턴스 = 도입 프로젝트가 구현한 { store, bus }
secret: process.env.APP_SECRET,    // 32바이트 이상. 인스턴스 · 재시작을 넘는 ctx.ask 재시도 (MRTR requestState 서명)
```

`memoryState()` 는 프로세스 메모리다. `mext dev` 가 서버 자식을 교체하면 task · 구독이 사라진다 (클라이언트는 새로 listen).
`mext start` 에 secret 이 없으면 시작 시 경고 1줄.

## CLI

```bash
cd examples/07-stateful                     # npx mext = 루트 npm run build 후. 없이: npm run mext -- …

npx mext run deploy staging --delay-ms 200 --json
# stderr: [1/3] step 1/3 … [3/3] step 3/3
# stdout: { "env": "staging", "steps": 3, "status": "deployed" }
npx mext run deploy prod --yes              # ctx.ask 확인. TTY = 프롬프트, TTY 없음 · --yes 없음 = INPUT_UNAVAILABLE
```

로컬 실행은 task 와 무관 (동기 실행). 원격 (`mext run --url`) 은 서버가 task 로 실행한다:

```bash
npx mext dev                                # 다른 터미널
export MEXT_URL=http://127.0.0.1:3100/mcp MEXT_TOKEN=demo-alice

npx mext run deploy prod
# tasks 확장 선언 → CreateTaskResult → 끝날 때까지 tasks/get 폴링 (pollIntervalMs)
# 진행 = statusMessage, input_required = 동기 실행과 같은 프롬프트 → tasks/update
# Ctrl-C = tasks/cancel 후 exit 130. 출력 · exit code = 동기 실행과 같음

npx mext run github repos                   # URL 모드: URL 출력 → 브라우저 열기 [Y/n] → Enter → 재시도
```

## MCP: tasks

요청 `clientCapabilities.extensions["io.modelcontextprotocol/tasks"]` 를 선언하면 `tools/call` 이 바로 `CreateTaskResult` 로 응답하고 실행은 서버에서 계속된다.
선언하지 않으면 지금과 같은 동기 응답 (progress 알림). task 는 주체 (`Bearer demo-alice`) 에 묶인다.

```bash
mcp() {   # mcp <method> <Mcp-Name 또는 ""> <params JSON>
  curl -sN http://127.0.0.1:3100/mcp \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -H 'MCP-Protocol-Version: 2026-07-28' \
    -H 'Authorization: Bearer demo-alice' \
    -H "Mcp-Method: $1" ${2:+-H "Mcp-Name: $2"} ${CMD:+-H "Mcp-Param-Command: $CMD"} \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":$3}"
}
META='"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{"elicitation":{},"extensions":{"io.modelcontextprotocol/tasks":{}}}}'

CMD=deploy mcp tools/call execute "{\"name\":\"execute\",\"arguments\":{\"command\":\"deploy\",\"args\":{\"env\":\"prod\"}},$META}"
# {"result":{"resultType":"task","taskId":"Xk…","status":"working","ttlMs":3600000,"pollIntervalMs":2000,…}}

mcp tasks/get Xk… "{\"taskId\":\"Xk…\",$META}"
# status input_required + inputRequests { "ask-0": elicitation/create "Deploy to prod?" }

mcp tasks/update Xk… "{\"taskId\":\"Xk…\",\"inputResponses\":{\"ask-0\":{\"action\":\"accept\",\"content\":{\"confirm\":true}}},$META}"
mcp tasks/get Xk… "{\"taskId\":\"Xk…\",$META}"
# working (statusMessage "step 2/3") → completed + result = 동기 tools/call 결과
mcp tasks/cancel Xk… "{\"taskId\":\"Xk…\",$META}"     # 실행 중이면 ctx.signal abort → cancelled
```

```text
ctx.ask      task = 재실행 없이 대기 (input_required → tasks/update). 동기 = MRTR (라운드마다 재실행) → 부수효과는 ask 뒤
heartbeat    실행 프로세스가 사라지면 30초 뒤 failed (TASK_LOST)
ttl          종료 후 ttlMs (기본 1시간) 동안 tasks/get
다른 주체     tasks/get · update · cancel = -32602 (없는 task 와 같음)
```

## MCP: subscriptions/listen

```bash
mcp subscriptions/listen "" "{\"notifications\":{\"resourceSubscriptions\":[\"deploys://staging/status\"]},$META}"   # Ctrl-C = 구독 종료
```

```text
event: message
data: {"method":"notifications/subscriptions/acknowledged","params":{"notifications":{"resourceSubscriptions":["deploys://staging/status"]},…}}
                                                        ← 다른 터미널에서 deploy staging
event: message
data: {"method":"notifications/resources/updated","params":{"uri":"deploys://staging/status",…}}

: keepalive                                             (15초마다)
```

ack = 허용된 부분만 (subscribe 자원 · scopes · listChanged 제외). 알림을 받으면 `resources/read deploys://staging/status` 로 다시 읽는다.
bus 가 있는 state = 모든 인스턴스로 전달, 없으면 같은 프로세스 스트림만.

## URL 모드 ctx.ask · routes

```text
1. github.repos (clientCapabilities.elicitation.url 선언) → input_required, elicitation/create mode url
   url = http://127.0.0.1:3100/connect/github?state=…   (PUBLIC_URL 로 변경)
2. 사용자가 브라우저로 URL 을 연다 → routes/connect/github.ts GET → 연결 완료
3. 클라이언트 재시도 (inputResponses ask-0 accept) → 핸들러가 저장소를 다시 조회 → { user, repos }
```

`url` 미선언 클라이언트 = `INPUT_UNAVAILABLE` + `url`. 열지 않고 재시도 = `NOT_CONNECTED`.
routes = MCP 엔드포인트 밖 HTTP 경로 (`routes/connect/github.ts` → `/connect/github`, export 없는 메서드 = 405). mext 는 인증하지 않는다. 사용자 일치 확인은 도입 프로젝트 몫 (이 예제 = 사용자에게 발급한 1회용 state).

## URL 승인 (실험적)

`approval: { surfaces: { mcp: "url" }, url: { page } }` = `/mcp` 의 승인 필요 명령어 (`rollback`) 는 승인 페이지에서 그 사용자가 승인해야 실행된다.
MRTR accept · 확인 표시 (`_meta`) 로는 통과하지 않는다. 로컬 CLI (`mext run rollback staging --yes`) 는 ask 방식 그대로.

```text
1. rollback (elicitation.url 선언) → input_required, mode url, url = http://127.0.0.1:3100/approve/<id>
2. GET  /approve/<id>  (Bearer demo-dave)              → { id, command: "rollback", input: { env }, principal, expiresAt }
   POST /approve/<id>  {"decision":"approve"}          → { ok: true }   다른 사용자 = 403 principal_mismatch
3. 클라이언트 재시도 (ask-0 accept)                     → { env, status: "rolled_back" }
```

```text
묶기     grant = 명령어 · 검증된 입력 · 주체. 입력을 바꾸면 새 승인
일회성   실행에 쓰면 사라진다. 같은 호출 = 새 승인 요청
만료     요청 10분 · 승인 5분 (approval.url.requestTtlMs · grantTtlMs)
거절     {"decision":"deny"} → 다음 같은 호출 = INPUT_DECLINED
클라이언트 url 미선언 = INPUT_UNAVAILABLE + url (승인 후 같은 호출을 다시 보내면 실행). MCP 2025-11-25 = -32042 (URL 모드 표준 오류)
agent    기본 = APPROVAL_REQUIRED human_required. allowAgent: true = 허용
```

실제 승인 페이지는 세션 로그인 + CSRF 방어 + **passkey 재확인** (WebAuthn `userVerification: "required"`) 을 둔다.
`allowAgent: true` 면 필수: 브라우저를 조작하는 에이전트가 사용자 세션으로 승인 버튼을 누를 수 있고, 사용자 확인 (지문 · PIN) 만은 대신할 수 없다.

## dev → build → start

```bash
npx mext dev               # npm run dev. commands/ · resources/ · routes/ 감시
npx mext build             # npm run build. 요약에 Route · Methods 표
npx mext start             # npm run start. tasks · 구독 · route = mext dev (tests/examples.test.ts)
```

`handler.js` (다른 런타임) 는 요청에 `waitUntil` 이 있을 때만 tasks 확장을 선언한다.

## MCP 클라이언트 등록

```bash
npx mext mcp install --name deploys
# claude mcp add --transport http deploys http://127.0.0.1:3100/mcp
# claude mcp add deploys -- npx mext dev --stdio      (stdio = routes 없음. URL 모드 연결 페이지는 HTTP 서버가 필요)
```
