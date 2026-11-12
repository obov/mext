# 09-http-api

웹 앱이 쓰는 버전 있는 HTTP API (specs/http.md). 같은 명령어 파일이 `/mcp` (에이전트, Bearer) 와 `/api/v2/…` (웹 앱, 쿠키 세션) 로 함께 노출된다.
v1 은 이전 계약 (본문 필드 `body`, tags · author 없음) 그대로 남고, `versions/v1/` 변환 파일로 v2 를 거쳐 실행된다.

```text
09-http-api/
├── commands/
│   ├── whoami.ts              # GET /api/v2/me
│   └── notes/
│       ├── list.ts · get.ts   # GET /api/v2/notes · /notes/{id} (readOnly, http.path)
│       ├── create.ts          # POST /api/v2/notes (scopes)
│       └── publish.ts         # POST /api/v2/notes/{id}/publish (needsApproval)
├── versions/
│   ├── v1/notes/              # defineVersion: v1 모양 ↔ v2 (create = up · down, 나머지 = down)
│   └── _snapshot/             # mext api snapshot (v1 · v2 · mcp 계약)
├── routes/
│   ├── login.ts · logout.ts   # 데모 쿠키 세션 발급 · 삭제 (실제 = Better Auth 등)
│   ├── index.ts               # GET / = web/index.html
│   └── app.ts                 # GET /app = web/main.ts 번들 (rolldown, 데모용)
├── web/                       # 웹 앱 한 장: 타입 client HTTP 모드 + @obov/mext/action
├── scripts/client.ts          # Node 에서 v1 · v2 호출 (npm run client)
├── mext.gen.ts                # Commands<"v1"> · Commands<"v2"> (types.file)
├── mext.schemas.gen.ts        # 런타임 검사용 JSON Schema (types.schemas)
├── app.ts                     # ctx.app: 노트 (메모리) · 세션 (메모리)
└── mext.config.ts             # auth (/mcp Bearer) · api (버전 · basePath · api.auth 쿠키 · openapi · docs) · approval · meta · types
```

## 실행

```bash
npm run dev            # http://127.0.0.1:3290 (웹 앱 · /api/docs · /mcp)
npm run client         # 다른 터미널: 로그인 → v2 · v1 호출 · 입력 검사 · 승인
```

브라우저에서 `http://127.0.0.1:3290/` → `ada (editor)` 로그인 → 노트 만들기 (빈 제목 = 요청 전 `INVALID_ARGUMENT`) → Publish (확인 창 = `needsApproval`).
`rin (reader)` = 읽기만 (`PERMISSION_DENIED`). 로그인 없음 = anonymous (readOnly 명령어만).

## curl

```bash
curl -s http://127.0.0.1:3290/api/v2/notes/n1                       # v2 모양 (content · tags · author)
curl -si http://127.0.0.1:3290/api/v1/notes/n1                      # v1 모양 (body) + Deprecation · Sunset 헤더
curl -s -c jar -H 'Content-Type: application/json' -d '{"user":"ada"}' http://127.0.0.1:3290/login
curl -s -b jar -H 'Content-Type: application/json' -H 'Mext-Request: 1' \
  -d '{"title":"Hi","content":"from curl"}' http://127.0.0.1:3290/api/v2/notes      # 쿠키 요청 = Mext-Request: 1 필수 (CSRF)
curl -s -b jar -H 'Content-Type: application/json' -H 'Mext-Request: 1' -H 'Mext-Approval: confirmed' \
  -d '{}' http://127.0.0.1:3290/api/v2/notes/n2/publish                             # 승인 표시 없음 = 428 APPROVAL_REQUIRED
curl -s http://127.0.0.1:3290/api/v2/openapi.json | head -c 300
curl -s http://127.0.0.1:3290/.well-known/mext
```

## 에이전트 (/mcp)

`/mcp` 는 쿠키를 읽지 않는다 (최상위 `auth` = Bearer `demo-agent-token`). 같은 명령어 · 같은 결과 (`structuredContent` = HTTP API v2 본문).
에이전트의 `notes.publish` = `APPROVAL_REQUIRED (human_required)`.

## 계약 검사

```bash
npm run api -- check                 # versions/_snapshot/ (커밋한 계약) 과 비교. 깨지는 변경 = exit 1
npm run api -- snapshot              # 의도한 변경을 기준으로 다시 기록
npm run openapi -- --out openapi     # 버전별 OpenAPI 파일 (서버는 /api/<ver>/openapi.json 으로 제공)
npm run types -- --check             # mext.gen.ts · mext.schemas.gen.ts 가 최신인지
```
