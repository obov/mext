# 10-apps

MCP Apps (`io.modelcontextprotocol/ui`): 명령어 파일의 `ui` 필드 하나로 도구에 화면을 붙인다. 사양: [specs/apps.md](../../specs/apps.md).

```text
commands/sales/report.ts       화면 명령어. ui: "./_views/report.html" → ui://shop/sales.report (모델 · 화면 모두 부른다)
commands/sales/_views/         화면 소스 (HTML · TS · CSS). @modelcontextprotocol/ext-apps App 으로 호스트와 통신. mext 가 단일 HTML 로 번들
commands/refunds/request.ts    화면 전용 명령어 (visibility ["app"]) + authorize. 환불 요청을 pending 으로 남긴다
commands/refunds/approve.ts    사람만 (expose: mcp · stdio 숨김, actor human, 확인). pending 일 때만 환불 실행
```

## 화면 소스 → 단일 HTML

```bash
npm install                    # 저장소 루트 1회. @modelcontextprotocol/ext-apps · rolldown (devDependencies)
npm run build                  # .mext/ui/sales/report.html (스크립트 · CSS 인라인, 결정적 출력)
```

build 표의 UI 열: `view · model · app` = 화면 있음, `app` = 화면 전용 (화면 없는 도구).
`mext dev` 는 첫 `resources/read` 에서 번들하고 화면 소스를 감시한다 (수정 = 재시작 후 새 HTML). `mext start` 는 `.mext/ui/` 만 읽는다.

## 호스트에서 보기

stdio 호스트 (Claude Desktop · VS Code 등) 설정:

```json
{ "command": "npm", "args": ["run", "--silent", "stdio", "--prefix", "/abs/path/examples/10-apps"] }
```

HTTP 호스트 (MCPJam · MCP Inspector 웹): `npm run dev` → `http://127.0.0.1:3300/mcp`, 헤더 `Authorization: Bearer demo-host-token`.

"kr 매출 보여줘" → `sales.report` 결과가 표로 그려진다. 행의 `Request refund` = 화면이 `refunds.request` 를 부른다 (pending).

## 개선 보고 · 화면 오류 (specs/feedback.md)

`mext.config.ts` 의 `feedback` = 내장 명령어 `feedback.send` (에이전트가 겪은 문제) · `feedback.view` (화면 전용, 화면 오류).
`view: {}` = 빌드한 화면 `<head>` 맨 앞에 조기 포착기, 소스맵은 `.mext/ui/<명령어>.html.map` (서버만, 화면에 싣지 않는다).
화면은 `installFeedback(app)` (`@obov/mext/ui`) 을 `connect()` 뒤 1번 부른다. 오류는 호스트를 거쳐 서버로 가고, 서버가 원본 위치 (`frames`) 로 풀어 sink 에 넘긴다.

```text
.mext/feedback/view.jsonl     화면 오류 (source view): kind error · rejection · tool (도구 결과의 feedback.ref) · csp
.mext/feedback/agent.jsonl    에이전트 보고 (source agent). 실패한 도구 결과의 feedback.ref 를 넣으면 서버가 실패 맥락을 붙인다
```

이미 Sentry 를 쓴다면: 화면에서 `transport: (o) => createTransport(o, viewTransport(app))`, 서버 sink 에 `relay("<DSN envelope URL>", { tags: true })`.

## 도메인 상태 승인 (specs/apps.md §8)

승인은 호출의 메타데이터 (확인 표시 · 확인 응답) 가 아니라 저장소의 상태다. 호스트가 화면 호출의 `_meta` 를 어떻게 다루든 같다.

```text
요청   화면 → refunds.request          상태 pending. authorize = 주문 금액 이하 · 같은 주문에 열린 요청 없음
승인   사람 → refunds.approve <id>     web 표면 (admin 토큰) 또는 로컬 CLI. MCP (호스트 · 화면 · 모델) 에서는 없는 명령어
실행   승인 명령어가 pending 일 때만     refunded → 매출 합계에서 빠진다. 화면의 Refresh = sales.report 다시 호출
```

```bash
# 터미널 1
npm run dev

# 터미널 2: 호스트 대신 curl 로 요청 (화면이 보내는 것과 같은 tools/call)
curl -s http://127.0.0.1:3300/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' -H 'Mcp-Method: tools/call' -H 'Mcp-Name: refunds.request' \
  -H 'Authorization: Bearer demo-host-token' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"refunds.request","arguments":{"orderId":"o-102","amount":30,"reason":"damaged"},
       "_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{"extensions":{"io.modelcontextprotocol/ui":{"mimeTypes":["text/html;profile=mcp-app"]}}}}}}'

# 사람이 승인 (원격 CLI = web 표면의 admin, --yes = 확인 표시)
MEXT_TOKEN=demo-admin-token npm run mext -- run --url http://127.0.0.1:3300/mcp refunds approve r-1 --yes
# 호스트 토큰 = UNKNOWN_COMMAND (mcp 표면에서 숨김)
MEXT_TOKEN=demo-host-token npm run mext -- run --url http://127.0.0.1:3300/mcp refunds approve r-1 --yes
```

저장소는 프로세스 메모리 (data.ts). 로컬 `mext run refunds approve` 는 자기 프로세스의 저장소를 본다 (서버의 요청은 원격 CLI 로 승인).

## mext inspect app 로 확인

```bash
MEXT_TOKEN=demo-host-token npm run mext -- inspect app --url http://127.0.0.1:3300/mcp --strict
# sales.report = resourceUri · visibility · resource (mimeType · 크기) · _meta.ui. App-only: refunds.request
```

브라우저 없이 화면 명령어마다 UI 자원을 read 해서 mimeType · URI · csp 를 본다. 오류 = exit 1, `--strict` = 경고도 exit 1.

## 공식 MCP Inspector 로 확인

```bash
npx @modelcontextprotocol/inspector --cli --advertise-apps --method tools/list --app-info -- npm run --silent stdio
# {"hasApp":true,"toolName":"sales.report","resourceUri":"ui://shop/sales.report",…}
```

`--advertise-apps` 없음 = MCP Apps 를 선언하지 않은 클라이언트: 화면 도구 · `_meta.ui` 가 목록에 없다 (`execute` 로는 그대로 부른다). CI 가 같은 확인을 한다 (`.github/workflows/verify.yml` apps).
