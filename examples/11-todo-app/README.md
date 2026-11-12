# 11-todo-app

MCP Apps 호스트 실측용 예제. 할 일 목록 화면 하나 · 명령 5개로 호스트 (mext inspector · 공식 Inspector · ChatGPT 등) 의 동작을 같은 절차로 기록한다.
사양: [specs/apps.md](../../specs/apps.md) (§10.8 실측 예제 · §11 P8). 화면 · visibility 기본은 [10-apps](../10-apps/README.md) 와 같다.

```text
commands/todos/list.ts         T1 화면 진입. ui "./_views/todos.html" → ui://todo/todos.list (모델 · 화면)
commands/todos/add.ts          T2 추가. 같은 화면 (에이전트가 추가한 결과도 목록 화면으로 그려진다)
commands/todos/toggle.ts       T3 체크. 화면 전용 (visibility ["app"]) + scopes + authorize (자기 항목만)
commands/todos/remove.ts       T4 삭제. 화면 전용 + scopes + authorize
commands/todos/clear-done.ts   T5 완료 항목 일괄 삭제. needsApproval (승인 경로 실측) · 같은 화면
commands/todos/_views/         화면 (HTML · TS · CSS). ext-apps App, tool-result 로 목록 수신, host context (테마 · 변수 · 표시 방식) 추종
data.ts                        메모리 저장소. 주체 (principal.id) 별 목록, 처음 보는 주체 = 예시 2개
mext.config.ts                 데모 토큰 auth · allowedHosts · allowedOrigins · 승인 방식 · 감사 sink (NDJSON)
request-log.ts                 요청 기록 프록시 (clientInfo · capabilities · _meta, NDJSON)
inspect/profiles.json          mext inspect 프로필 (host · viewer · other · anonymous)
```

모든 결과 = 목록 전체 `{ items, total, done }` (+ `added` · `toggled` · `removed` · `cleared`). 화면은 어느 명령어 결과든 같은 함수로 그린다.
화면 HTML 에 데이터 없음 (§4 내용 규칙): 목록은 tool-result · 화면발 tools/call 결과로만 간다.

## 실행

```bash
npm install                    # 저장소 루트 1회
npm run dev                    # http://127.0.0.1:3310/mcp (mext dev, 화면 = 첫 resources/read 에서 번들)
npm run build                  # .mext/ui/todos/{list,add,clear-done}.html (같은 HTML 3개)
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
