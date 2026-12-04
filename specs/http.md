# http — 버전 있는 HTTP API 표면 (`api`)

사람이 쓰는 클라이언트 (웹 앱 · 타입 client) 용 HTTP API. 명령어 파일 하나가 원본이고 (mext.md §3 · §4), HTTP 경로 · OpenAPI 문서 · 버전별 타입 · 클라이언트 검사용 스키마가 모두 여기서 생성된다.
`/mcp` · stdio (mext.md §6) 와 CLI (mext.md §5) 는 그대로다: 버전 없음 · 항상 최신 명령어 · agent 와 고객 CLI 용. 대신 깨지는 변경을 막는 규칙을 둔다 (§8.4).
이 문서의 기능은 전부 opt-in 이다. `api` · `meta` 설정이 없으면 응답 · 경로 · 생성 파일 · 빌드 산출물이 지금과 같다 (§14).

구현: §2 ~ §13.

```text
commands/**/*.ts ─┬─► CLI · /mcp · stdio            항상 최신 (mext.md). 이름 · 입력 규칙 (§8.4)
                  └─► HTTP API  {basePath}/<ver>/…   current 버전 = commands/ 그대로
versions/<ver>/** ───►          이전 버전           변환 파일 (§7) 로 current 를 거쳐 실행
                      ├─ {basePath}/openapi.json · /docs   (§5)
                      └─ 타입 (Commands<"v1">) · JSON Schema 생성 (§10)

웹 앱 ──── createClient({ version: "v1" }) ─► POST /api/v1/actions/<id> ─► api.auth ─► invoke ─► 핸들러
에이전트 ── MCP 클라이언트 ─────────────────► POST /mcp ─────────────────► auth ─────► invoke ─► 핸들러
```

## 1. 용어

```text
HTTP API        이 문서의 어댑터. 명령어를 버전 접두가 붙은 HTTP 경로로 노출 (§3)
API 버전        HTTP API 계약의 판. v1 · v2 … (§6). 앱 버전 (package.json version) · mext 버전과 별개
current         지금 commands/ 가 구현하는 버전. 정확히 1개
이전 버전       current 보다 작은 활성 버전 (deprecated). 변환 파일로 current 를 거쳐 실행 (§7)
변환 파일       versions/<ver>/<명령어 경로>.ts. 그 버전 모양 ↔ 바로 다음 버전 모양 (요청 up · 응답 down)
계약            버전 하나의 명령어 · 경로 · 입력 · 출력 · 안전성 메타데이터. OpenAPI 문서로 표현 (§5)
스냅샷          비교 기준으로 커밋한 계약 파일 (§8.1)
```

## 2. 켜기

```ts
// mext.config.ts
export default defineConfig({
  api: {
    versions: {
      v1: { status: "deprecated", deprecatedAt: "2026-11-01", sunset: "2027-06-30" },
      v2: { status: "current" },
    },
    basePath: "/api",                                   // 선택. 기본 "" (/v2/…)
    auth: ({ headers }) => sessionPrincipal(headers),   // 선택. 없으면 최상위 auth (§4.2)
    openapi: { title: "Studio API", surfaces: ["http", "web"], cookie: "session" },   // 선택 (§5)
    docs: "/docs",                                      // 선택. Scalar 화면 경로. false = 없음 (§5)
    versionsDir: "versions",                            // 선택. 변환 파일 · 스냅샷 폴더 (§7 · §8.1)
  },
  meta: "public",                                       // 선택. 루트 메타 · /health (§9). 기본 false
})
```

```text
api 없음        HTTP API 없음 (지금과 같다). 기본 = 꺼짐
api: true       = { versions: { v1: { status: "current" } } }
적용            HTTP (mext dev · mext serve · mext start · server.js · handler.js). stdio · mext run · 고객 CLI · 로컬 bin 에는 없다
설정 검증       모르는 키 · 형식 오류 = 설정 로드 오류 (지금 설정 검증과 같은 방식)
```

## 3. 경로

### 3.1 명령어 경로 (`http`)

```ts
// commands/users/get.ts
export default defineCommand({
  description: "Get a user by ID",
  input: z.object({ id: z.string(), expand: z.array(z.enum(["teams"])).optional() }),
  readOnly: true,
  http: {
    method: "GET",                       // 선택. 기본 POST
    path: "/users/{id}",                 // 선택. 버전 접두 뒤 경로. 기본 /actions/<id>
    errors: { USER_NOT_FOUND: 404 },     // 선택. CommandError code → HTTP 상태
    since: "v2",                         // 선택. 이 버전부터 (§6.2)
  },
  async execute({ id, expand }, ctx) { /* … */ },
})
```

```text
http 없음       POST {basePath}/<ver>/actions/<id>. 모든 명령어가 HTTP API 에 있다 (api 를 켰을 때)
http: false     HTTP API 에 없다 (모든 버전). /mcp · CLI 는 그대로. 표면 판정 (expose) 과 별개로 경로 자체가 없다
method          GET · POST · PUT · PATCH · DELETE. HEAD = GET 의 본문 제거
                GET = readOnly 명령어만 (빌드 오류). 상태를 바꾸는 GET 은 만들 수 없다
path            "/" 로 시작. 세그먼트 = kebab-case 또는 {name}. {name} = input 의 키 (string · number · integer · 문자열 enum 만, 빌드 오류)
                최종 경로 = {basePath}/<ver>{path}. 예: basePath "/api" · path "/users/{id}" → /api/v2/users/{id}
예약            /actions/** · /tasks/** · /openapi.json = 빌드 오류 (mext 가 쓴다)
충돌            같은 버전 안 같은 메서드 + 같은 경로 모양 ({name} 이름만 다른 것 포함) = 빌드 오류
                매칭 우선순위 = routes/ 와 같다 (앞 세그먼트부터 고정이 {name} 보다 우선, mext.md §12.4)
기본 경로       POST <ver>/actions/<id> = http.path 가 있는 명령어도 항상 열려 있다 (끌 수 없다). 타입 client 가 경로 표 없이 부르는 경로 (§11)
                입력 = JSON 본문 전체 (path 변수 없음). 판정 · 응답 · 감사 = http.path 경로와 같다
                GET 명령어도 POST 로 받는다 (readOnly 라 CSRF 규칙 §4.3 만 추가로 적용)
                OpenAPI 에는 http.path 경로 하나만 싣고 기본 경로는 x-mext-action-path 로 표시 (§5)
errors          CommandError code → 400 ~ 599. mext 예약 code 는 적을 수 없다 (빌드 오류). 적지 않은 code = §3.3 기본값
버전별 경로     이전 버전의 경로가 다르면 변환 파일의 http 로 적는다 (§7). 없으면 다음 버전 경로
```

### 3.2 요청 → 입력

```text
GET · DELETE        입력 = path 변수 + query. 본문이 있으면 400 REQUEST_REJECTED (body_not_allowed)
POST · PUT · PATCH  입력 = JSON 본문 (객체) + path 변수. 본문 없음 = {}. 객체가 아닌 JSON = 400 INVALID_ARGUMENT
query 변환          입력 JSON Schema 의 필드 타입으로 문자열을 바꾼다 (CLI 플래그 변환과 같은 규칙, mext.md §4)
                    string · enum = 그대로 · number · integer = 숫자 (아니면 문자열 그대로 두어 검증 실패) · boolean = true · false ·
                    원시 타입 배열 = 같은 키 반복 (?tag=a&tag=b)
                    객체 · union · record 필드 = GET · DELETE 명령어에서 빌드 오류 (POST 로 둔다)
path 변수           디코딩 후 query 와 같은 변환
겹침                path 변수와 본문 · query 의 같은 키 = 값이 같으면 하나, 다르면 400 INVALID_ARGUMENT (issues 의 code "path_conflict")
모르는 키           입력에 그대로 넣는다. 판정 = 명령어 input 스키마 (Zod 기본 = 버린다). 본문과 같은 규칙
검증                invoke 의 Zod safeParse 1회 (mext.md §4). 어댑터는 모양만 맞춘다
본문 상한           server.maxBodyBytes (기본 4 MiB, /mcp 와 같은 값, mext.md §6). 넘으면 413 REQUEST_REJECTED (too_large, limit)
                    Content-Length 초과 = 본문을 읽지 않고 413, 스트림 초과 = 읽기 중단 후 413 (routes/ 의 maxBodyBytes 와 같은 본문, mext.md §12.4)
```

### 3.3 응답 · 오류

```text
성공            200 · application/json · 본문 = 핸들러 반환값 (output 스키마가 있으면 파싱한 값, mext.md §12.2). undefined = null
                이전 버전 = down 체인 뒤의 값 (§7)
공통 헤더       Mext-Api-Version: <ver> · Mext-Contract: <그 버전 계약 해시> (§11) · Cache-Control: no-store
                deprecated 버전 · 명령어 = Deprecation · Sunset · Link (§6)
오류 본문       { "error": { code, message, ...details } }. 내용 = MCP structuredContent.error 와 같다 (mext.md §4 구조화 오류)
                감싸는 이유 = 성공 값에 code 키가 있어도 구분된다 (상태 코드가 1차 판정)
결과 콘텐츠     withContent · image · audio · resourceLink (mext.md §4 결과 콘텐츠) 를 돌려준 명령어
                기본 = 본문은 값만 (콘텐츠만 = null). 콘텐츠는 버린다 (응답 헤더 Mext-Content: omitted 로 있었음을 알린다)
                요청 헤더 Mext-Content: blocks = 본문 { "value": 값, "content": [MCP 블록 그대로 (image · audio · resource_link, 반환 순서)] }
                (콘텐츠가 없는 결과도 같은 봉투, content = []). 응답 Mext-Content: blocks
                이진 응답 (image/png 본문 그대로) 은 두지 않는다: 명령어 결과 = JSON 하나라는 규칙 유지. 파일 다운로드 = routes/
                output 검증 · 감사 = 값만 (mext.md §4 와 같다). 이전 버전 down = 값만 변환, 콘텐츠는 그대로
```

```text
code                 상태   비고
INVALID_ARGUMENT     400    JSON 파싱 실패 = details.reason "invalid_json"
UNAUTHENTICATED      401    WWW-Authenticate (mext.md §6 의 /mcp 와 같은 값)
PERMISSION_DENIED    403
APPROVAL_REQUIRED    428    reason unconfirmed (확인 표시를 실어 다시 보내면 된다, §4.4)
                     403    reason human_required (다시 보내도 같다)
REQUEST_REJECTED     403    host (server.allowedHosts) · origin · csrf (§4.3)
                     405    method (경로는 있고 메서드 없음. Allow 헤더)
                     413    too_large · 415 content_type · 400 body_not_allowed
UNKNOWN_COMMAND      404    없는 경로 · 숨긴 명령어 (expose) · since · until 밖 = 같은 본문 { code, message, path }
INPUT_DECLINED       409    확인 · 입력 요청 거절
INPUT_UNAVAILABLE    422
RATE_LIMITED         429    Retry-After (초). details.retry_after_ms (specs/feedback.md §7)
API_VERSION_RETIRED  410    retired 버전의 모든 경로 (§6.1)
EXECUTION_ERROR      500    message 만 (mext.md §4)
CommandError code    http.errors[code] > 422
```

```text
새 예약 code     API_VERSION_RETIRED · REQUEST_REJECTED (mext.md §4 의 예약 목록에 추가. 이 이름의 CommandError = 생성 시 TypeError, §14)
                REQUEST_REJECTED 본문은 0.7 부터 routes/ (origin · too_large) · Host 검사 (host) 가 이미 쓴다. 같은 모양 { error: { code, message, reason, … } }
405 판정        그 주체에게 보이는 명령어 기준. 경로의 명령어가 전부 숨겨졌으면 405 가 아니라 404 (숨긴 명령어의 존재가 드러나지 않는다)
CommandError    기본 상태 422 (요청 형식은 맞고 도메인 규칙이 거부). 다른 상태 = http.errors 로 명령어마다
428             입력 요청 (§4.4) · 미확인 승인 = 같은 요청에 헤더 (Mext-Approval · Mext-Input-Responses) 를 더해 다시 보내라는 뜻. 본문 키로 구분
```

### 3.4 처리기 · 장착

```text
처리기          HTTP API = /mcp · routes/ 와 같은 처리기 (포트 하나). mext dev · mext serve · mext start · server.js · handler.js 모두
                mext serve = 시작 시 OpenAPI 를 메모리에 생성 (파일을 쓰지 않는다), mext start = .mext/openapi/ 파일
                handler.js = export default { fetch(request, ...rest) } 그대로 (mext.md §10). (Request) => Response
경로 순서       Host (server.allowedHosts, 모든 경로 · 맨 먼저, mext.md §6) → OAuth well-known → /.well-known/mext (§9) → {basePath}/<설정된 버전>/** → {basePath}/openapi.json · docs (§5) →
                routes/ → GET / · /health (사용자 route 가 없을 때, §9) → /mcp → 404
                설정에 없는 버전 접두 (/v9/…) = HTTP API 아님 (routes/ · 404 로 내려간다)
routes 충돌     api 를 켜면 {basePath}/<ver>/** · {basePath}/openapi.json · docs 경로를 만드는 route = 빌드 오류
                routes/index.ts · routes/health.ts 는 오류가 아니다 (사용자 route 우선, §9)
명령어 밖 경로  명령어 형태가 아닌 경로 (웹훅 · 파일 다운로드 · OAuth callback · 연결 페이지) = routes/ (mext.md §12.4) 그대로. 버전 · OpenAPI 대상 아님
                route 의 인증 · Origin · 본문 상한 = route export · routes 설정 (mext.md §12.4). route auth 는 최상위 auth (surface "mcp") 를 쓴다
                (api.auth 를 쓰지 않는다). 쿠키 세션 route = 최상위 auth 가 쿠키도 읽거나 핸들러가 직접 판정
stdio · CLI     HTTP API 없음
```

```ts
// 단독 실행: mext start (또는 node .mext/server.js) · mext serve (빌드 없이). /api/v2/… · /mcp · routes/ 를 함께

// Bun.serve 에 장착 (basePath "/api")
import mext from "./.mext/handler.js"
Bun.serve({ fetch: (request) => mext.fetch(request) })

// Hono 에 장착: 접두를 다시 쓰지 않는다 (basePath = 장착 경로)
app.all("/api/*", (c) => mext.fetch(c.req.raw))

// Next.js route handler: app/api/[...mext]/route.ts
export const GET = (request: Request) => mext.fetch(request)
export const POST = GET, PUT = GET, PATCH = GET, DELETE = GET
```

```text
basePath        장착 접두와 같게 둔다. mext 는 요청 경로를 다시 쓰지 않는다
waitUntil       handler.js 의 rest 중 waitUntil = task 분리 실행 (mext.md §10 · §12.6) 그대로
```

## 4. 경계 · 인증 · 보안

### 4.1 invoke

HTTP API 는 새 실행 경로를 만들지 않는다. 모든 호출이 `invoke` (mext.md §4) 하나를 지난다.

```text
순서    Host → 경로 일치 (버전 · 메서드 · 경로) → Origin · CSRF · Content-Type (§4.3) → 본문 (server.maxBodyBytes) → auth (§4.2) →
        invoke: ID 해석 (expose) → scopes · anonymous → 모듈 import →
                [이전 버전: 버전 입력 검증 → up 체인 (§7)] → 입력 검증 → authorize → 승인 (§4.4) → task (§4.5) → execute → output 검증 →
                [이전 버전: down 체인 → 버전 출력 검증] → 감사 (§13)
같은 것  expose · scopes · authorize · needsApproval · approval.surfaces · audit · onCommandError · span = 다른 어댑터와 같은 규칙 · 같은 코드
다른 것  요청 → 입력 매핑 (§3.2) · 결과 → 응답 (§3.3) · 버전 변환 (§7) 만
```

### 4.2 표면 · 인증

```text
기본 표면       "http" (HTTP API 어댑터 기본. mext.md §4 의 cli · mcp · stdio 에 추가). principal.surface 가 있으면 그 값
                expose 키 · approval.surfaces 키로 그대로 쓴다: expose: { "*": false, http: true, web: true }
transport       "http" (/mcp 와 같은 값. 새 값을 만들지 않는다). HTTP API 호출 구분 = 감사 이벤트의 apiVersion (§13)
auth            api.auth 가 있으면 그 함수, 없으면 최상위 auth. 인자 = mext.md §4 의 req 와 같은 모양
                  surface  "http"
                  client   요청 헤더 Mext-Client: <name>/<version> (자가 신고. 판정 근거 아님)
                반환 · 401 · 예외 처리 = /mcp 와 같다 (잘못된 자격 증명 = 401, anonymous 로 낮추지 않는다)
                auth 둘 다 없음 = anonymous (readOnly 명령어만)
```

```ts
// 쿠키 세션 (HTTP API) 과 Bearer (/mcp) 를 나눈다. 로그인 자체는 Better Auth 등 (mext 범위 밖)
export default defineConfig({
  auth: ({ authorization }) => verifyAgentToken(authorization),           // /mcp: Bearer 만
  api: {
    versions: { v1: { status: "current" } },
    async auth({ headers }) {                                              // HTTP API: 쿠키 세션
      const session = await betterAuth.api.getSession({ headers })
      if (!session) return ANONYMOUS
      return { id: session.user.id, kind: "token", scopes: session.user.scopes, surface: "web", actor: { kind: "human", id: session.user.id } }
    },
  },
})
```

```text
권장            /mcp = Bearer 만 읽는 최상위 auth. HTTP API = 쿠키 세션 (필요하면 Bearer 도) 을 읽는 api.auth
                쿠키를 읽는 auth 를 /mcp 에 두지 않는다: /mcp 는 agent 용이고 CSRF 검사 (§4.3) 가 HTTP API 에만 있다
                (지금 /mcp 에서 쿠키를 읽는 auth 는 그대로 동작한다. mext 는 /mcp 요청의 Cookie 를 지우지 않는다)
로그인          세션 발급 · 갱신 · 로그아웃 = 도입 프로젝트 (Better Auth 등, routes/ 또는 같은 서버의 다른 처리기). api.auth 는 세션을 Principal 로 바꾸기만 한다
OAuth           mext.md §5 의 oauth 설정 = /mcp 용 그대로. HTTP API 의 401 도 같은 WWW-Authenticate (resource_metadata) 를 싣는다
```

### 4.3 Origin · CSRF

```text
Host            server.allowedHosts (mext.md §6) 그대로. 밖 = 403 REQUEST_REJECTED (host). 미지정 = 검사 없음
                쿠키 세션을 쓰는 배포 = allowedHosts 지정 권장 (같은 출처 GET 은 Origin 이 없어 DNS rebinding 을 Origin 검사로 막지 못한다)
Origin          요청에 있고 server.allowedOrigins (mext.md §6. "loopback" 항목 · 확장 출처 정확히 일치 포함) 밖 = 403 REQUEST_REJECTED (origin)
                모든 메서드. /mcp · routes/ (export origin) 와 같은 설정 · 같은 판정
Sec-Fetch-Site  cross-site 이고 Origin 이 allowedOrigins 에 없음 = 403 (origin)
CSRF            비안전 메서드 (POST · PUT · PATCH · DELETE) 이고 Authorization 헤더가 없음 = 요청 헤더 Mext-Request: 1 필수. 없음 = 403 (csrf)
                근거: 다른 출처의 페이지는 CORS preflight 없이 사용자 정의 헤더를 보낼 수 없고, mext 는 CORS 응답을 보내지 않는다 (client.md §5)
                Authorization 이 있는 요청 = 브라우저가 자동으로 붙이는 자격 증명이 아니라 검사하지 않는다
                타입 client (§11) 는 항상 싣는다. curl · 서버 호출 = Bearer 를 쓰거나 헤더를 싣는다
Content-Type    본문이 있는 메서드 = application/json (매개변수 허용) 만. 그 외 = 415 (content_type). HTML form · text/plain 단순 요청 차단
GET             readOnly 명령어만 (§3.1) → 다른 사이트가 GET 을 유도해도 상태가 바뀌지 않는다
CORS            응답하지 않는다 (client.md §5 결정 유지). 다른 출처의 브라우저 = 프록시 · 장착
```

### 4.4 승인 · 입력 요청

```text
확인 표시       요청 헤더 Mext-Approval: confirmed. mext.md §4 의 _meta["dev.mext/approval"] = { confirmed: true } 와 같은 의미 · 같은 조건
                (그 표면의 확인 방식이 client + 서버가 정한 행위자 human). 다른 값 = 표시 없음. 본문 · query (입력) 에 싣지 않는다
확인 방식       approval.surfaces (mext.md §4) 그대로. 사람 화면 표면 (http · web) 은 "client" 를 권장 (확인 창은 웹 앱이 띄운다)
                client 방식 · 표시 없음 = 428 APPROVAL_REQUIRED (unconfirmed, meta_key 대신 header: "Mext-Approval")
                ask 방식 = 아래 입력 요청 (확인 = kind confirm)
agent           행위자 agent = 확인 방식과 무관하게 403 APPROVAL_REQUIRED (human_required). mext.md §4 와 같다
```

입력 요청 (`ctx.ask` · ask 방식 확인). MRTR (mext.md §12.4) 을 HTTP 로 옮긴 것.

```http
HTTP/1.1 428 Precondition Required
Content-Type: application/json
Mext-Input-Required: 1

{ "inputRequired": {
    "requests": { "ask-0": { "kind": "confirm", "message": "Run posts.publish with {\"id\":\"p1\"}?" } },
    "state": "eyJ…" } }
```

```text
요청 모양       InputRequestInfo = { kind: "confirm" | "form" | "url", message, schema? (form), url? (url) } (client.md §2.2 와 같은 모양, command 제외)
                키 = ask-<호출 순서> (MRTR 과 같다). state = 있을 때만 (2번째 이후 라운드)
재시도          같은 메서드 · 경로 · 입력 + 헤더
                  Mext-Input-Responses: base64url(JSON { "<키>": 답 })
                  Mext-Input-State: <state>   (받았으면)
                답 = { action: "accept", content? } · { action: "decline" } · { action: "cancel" } (MCP ElicitResult)
                confirm 승인 = accept + content { confirm: true } · url 동의 = accept
라운드          MRTR 과 같은 구현 (mcp/mrtr.ts): 라운드마다 핸들러를 처음부터 다시 실행 (ask 앞 코드는 부작용 없이),
                state = secret 서명 · 10분 · 주체 · 명령어 · 입력 다이제스트에 묶임. 서명 · 바인딩 · 만료 실패 = 400 INVALID_ARGUMENT (reason input_state)
                Mext-Input-Responses 가 base64url JSON 객체가 아님 = 400 INVALID_ARGUMENT (reason input_responses)
                서명 키 = /mcp 의 MRTR 과 같은 secret. 바인딩의 도구 자리 = "http" (MCP 요청의 state 는 HTTP API 에서 통과하지 못한다)
같은 상태 코드   428 = "같은 요청에 무엇을 더 실어 다시 보내라" (확인 표시 또는 답). 본문 키로 구분: error (APPROVAL_REQUIRED) · inputRequired
감사            입력 대기 라운드 = 이벤트 없음 (mext.md §11.1 과 같다)
헤더 크기       답은 헤더로 보낸다 (GET 명령어도 같은 방식). 큰 form 답 = 서버 · 프록시 헤더 상한 (Node 16KB) 에 걸릴 수 있다
```

### 4.5 진행률 · 취소 · task

```text
진행률          요청 Accept 에 text/event-stream = SSE 응답 (200 · X-Accel-Buffering: no · 15초마다 keepalive 주석)
                  event: progress   data: { progress, total?, message? }        ctx.progress 마다
                  event: result     data: { status, body }                      마지막 1건. JSON 응답이었다면의 상태 · 본문 (성공 · 오류 · 428)
                Accept 에 없음 = JSON 응답 (진행률은 버린다)
취소            요청 연결 종료 (JSON · SSE 모두) = ctx.signal abort (mext.md §6 과 같다)
```

```text
task            HTTP API 의 task 명령어 (mext.md §12.6) = 항상 동기 실행. 오래 걸리면 SSE 진행률 (keepalive) 로 연결을 유지한다
                Prefer: respond-async 는 무시한다 (Preference-Applied 없음). 분리 실행 (202 · /<ver>/tasks/*) = 보류 (§15 후속)
                /<ver>/tasks/** 경로는 예약으로 남긴다 (§3.1. 나중에 추가해도 기존 경로와 충돌하지 않게)
MCP task        변경 없음. 같은 명령어를 /mcp 로 부르면 지금처럼 tasks 확장 조건에 따라 task 로 실행
```

## 5. OpenAPI · 문서

```text
생성            Registry + api 설정 + 변환 파일 → 활성 버전마다 OpenAPI 3.1.1 문서 1개. 새 의존성 없음
                스키마 = z.toJSONSchema (draft 2020-12, mext.md §4 의 inputSchema · outputSchema 와 같은 값. OpenAPI 3.1 이 그대로 받는다)
경로            GET {basePath}/<ver>/openapi.json (버전별) · GET {basePath}/openapi.json = current
                retired 버전 = 410 (스냅샷은 저장소에 남는다, §8.1)
operation       operationId = 명령어 ID · summary = description · tags = 네임스페이스 · deprecated (§6.2)
                parameters = path 변수 · query (GET · DELETE) · requestBody = application/json (POST · PUT · PATCH)
응답            200 = outputSchema (output 없음 = {} : 아무 JSON). task 명령어도 200 (동기 실행, §4.5)
                오류 = components 의 Error · InputRequired 참조. 공통 400 · 401 · 403 · 404 · 500,
                428 = 승인 대상 · ctx.ask 를 쓸 수 있는 명령어 (판정 불가 = 전부), http.errors 의 상태 (code enum)
보안            securitySchemes = bearer (http · bearer, auth 설정이 있을 때) · cookie (api.openapi.cookie = 쿠키 이름)
                oauth 설정 (mext.md) 이 있으면 bearer 의 description · x-mext-authorization-servers 에 인가 서버.
                oauth2 flows 는 만들지 않는다 (인가 · 토큰 엔드포인트는 인가 서버 메타데이터에 있고 정적 문서에 없다)
                operation security = readOnly · scopes 없는 명령어 = 인증 선택 ([{}] 포함), 그 외 = 필수
확장            x-mext-command (ID) · x-mext-safety { readOnly, destructive } · x-mext-scopes · x-mext-approval ("required" | "conditional", 승인 대상만) ·
                x-mext-task { ttlMs } · x-mext-since · x-mext-until · x-mext-action-path (§3.1 기본 경로) · 문서 루트 x-mext { mext, contract }
범위            정적 문서 (요청자와 무관). 포함 = api.openapi.surfaces (기본 ["http"]) 중 하나에서라도 보이는 명령어 (expose)
                authorize · needsApproval 조건식 = 함수라 문서에 없다 (x-mext-approval "conditional" 만)
결정성          같은 입력 = 같은 바이트 (키 · 경로 순서 고정). mext build = .mext/openapi/<ver>.json, mext start 는 그 파일을 그대로 제공
                계약 해시 = 루트 x-mext 를 뺀 문서의 압축 JSON sha256 hex (mext 버전만 바뀐 문서 = 같은 계약). Mext-Contract 헤더 · 생성 스키마 (§11)
                서식 = 2칸 들여쓰기 + 끝 줄바꿈. 응답 Cache-Control: no-cache · Mext-Api-Version · Mext-Contract
공개 범위       api.openapi.access = "public" (기본) | "auth". auth = anonymous 거부 (401). openapi.json · docs 같은 판정
                기본 public 근거 = 문서는 이미 expose 로 거른 명령어만 싣고, authorize · 조건식은 문서에 없다
```

```text
docs            GET {basePath}{api.docs} (기본 "/docs") = Scalar API Reference 화면 1장 (HTML)
                스크립트 = CDN @scalar/api-reference (mext 가 고정한 버전 + integrity, jsdelivr dist/browser/standalone.js). 패키지 의존성 · 빌드 단계 없음
                문서 출처 = 활성 버전의 openapi.json 들 (버전 선택). retired 제외
                외부 요청을 원하지 않음 = docs: false (openapi.json 은 그대로). Content-Security-Policy = 그 CDN · 설정 인라인 스크립트 (sha256) · 같은 출처만.
                기본 외부 글꼴 끔. GET · HEAD 외 = 405 (openapi.json 도 같다)
mext openapi    mext openapi [--version <ver>] [--out <dir>] [--check]
                --out 없음 = stdout (current 또는 --version). --out = <dir>/<ver>.json (활성 버전 전부)
                --check = 쓰지 않고 비교 (--out 필요). 다르거나 없으면 exit 1 (커밋한 문서가 최신인지, CI)
                입력 = 소스 (commands/ · routes/ · mext.config.ts). info.title 기본 = api.openapi.title > mcp.name > package.json name
                api 없음 = 오류 (HTTP API 가 꺼져 있다)
```

## 6. 버전

### 6.1 버전 상태

```ts
api: {
  versions: {
    v1: { status: "retired", sunset: "2026-06-30" },
    v2: { status: "deprecated", deprecatedAt: "2026-11-01", sunset: "2027-06-30" },
    v3: { status: "current" },
  },
}
```

```text
이름            v<N> (N = 1 이상 정수) 만. 순서 = N. 날짜형 (2026-11-01) · 그 외 이름 = 설정 오류
current         정확히 1개 = 가장 큰 N. current 보다 큰 버전 없음 (설정 오류)
deprecated      동작 그대로 + 모든 응답에 헤더. deprecatedAt (YYYY-MM-DD) 필수, sunset 선택
                  Deprecation: @<deprecatedAt epoch 초>   (RFC 9745)
                  Sunset: <sunset HTTP-date>              (RFC 8594, 있을 때)
                  Link: <{basePath}{docs}>; rel="deprecation"   (docs 가 켜져 있을 때)
retired         그 버전의 모든 경로 (openapi.json 포함) = 410 API_VERSION_RETIRED { version, current, sunset? } + Sunset 헤더
                변환 파일 · 명령어 실행 없음. 변환 파일은 지워도 된다 (§8.3 check 경고)
설정에서 삭제   버전 키를 지우면 그 접두는 HTTP API 가 아니다 (§3.4: routes/ · 404). 클라이언트에 이유를 주려면 retired 로 남긴다
sunset 지남     mext 는 상태를 바꾸지 않는다 (설정이 원본). mext api check = 경고 (§8.3)
```

### 6.2 명령어별 since · until · deprecated

```ts
export default defineCommand({
  description: "Get a user by e-mail",
  input: z.object({ email: z.string() }),
  http: { since: "v2" },                  // v2 부터. v1 에는 없다
  // http: { until: "v1" },               // v1 까지. v2 부터 HTTP API 에 없다 (MCP · CLI 는 그대로)
  deprecated: { replacement: "users.find", at: "2026-11-01", message: "Use users.find" },   // 또는 true
  async execute({ email }, ctx) { /* … */ },
})
```

```text
since · until   http 의 선택 필드. 설정된 버전 이름. since ≤ until. 범위 밖 버전 = 경로 없음 (404 UNKNOWN_COMMAND) · 문서에 없음
                until = 이전 버전에만 남기는 수단 (새 버전에서 빼기). commands/ 파일은 current 내부 구현으로 남는다
deprecated      명령어 수준 (모든 표면). true 또는 { replacement?: 명령어 ID, at?: YYYY-MM-DD, message? }
  HTTP          OpenAPI deprecated: true · 응답 헤더 Deprecation (at 이 있을 때) · Link: <…>; rel="successor-version" (replacement 가 그 버전 HTTP API 에 있을 때)
                deprecated 버전의 명령어 = Deprecation 은 버전 값, Link 는 이어 붙인다 (rel="deprecation", rel="successor-version")
  MCP           도구 설명 앞에 "Deprecated: use <replacement>." (+ message, replacement 없음 = "Deprecated.") · _meta["dev.mext/command"].deprecated ·
                dispatcher 도구 설명의 명령어 목록 · help (structured deprecated · 텍스트 앞 표시)
  CLI           help 표시 (설명 앞, 원격 CLI 포함) · 실행 시 stderr 경고 1줄 "warning: <id> is deprecated; use <replacement>." (--json 출력 · exit code 불변)
  manifest      명령어 필드 deprecated (선택. schemaVersion 1 유지). manifestHash = 이 필드가 있는 명령어만 바뀐다 (needsApproval "conditional" 과 같은 방식)
  replacement   없는 ID = 빌드 오류
```

## 7. 이전 버전 호환 (변환 파일)

`commands/` 는 current 만 구현한다. 이전 버전은 바뀐 명령어마다 변환 파일 하나로 current 를 거쳐 실행한다 (요청 up · 응답 down).

```ts
// versions/v1/users/get.ts — users.get 의 v1 모양 ↔ 다음 버전 (v2) 모양
import { z } from "zod"
import { defineVersion } from "@obov/mext"

export default defineVersion({
  input: z.object({ id: z.string() }),                                  // v1 입력 (검증 · OpenAPI · 타입)
  output: z.object({ id: z.string(), name: z.string() }),               // v1 출력
  up: (input) => ({ userId: input.id }),                                // v1 입력 → v2 입력
  down: (output) => ({ id: output.userId, name: output.displayName }),  // v2 출력 → v1 출력
  // http: { method: "GET", path: "/users/{id}", errors: { USER_NOT_FOUND: 404 } },   // v1 경로가 다음 버전과 다를 때만 (키마다 덮어쓴다)
  // downError: (error) => ({ ...error, details: { id: error.details.userId } }),     // 다음 버전 오류 본문 → v1 (선택)
})
```

```text
위치            {versionsDir}/<ver>/<명령어 경로>.ts (기본 versions/). 경로 규칙 = commands/ 와 같다 (users/get.ts = users.get, mext.md §3)
                `_` 접두 = 버전 폴더 아님 (_snapshot, §8.1)
의미            <ver> 모양 ↔ 바로 다음 활성 버전 모양. current 의 다음 = commands/
통과            변환 파일 없는 명령어 = 그 버전 모양 = 다음 버전 모양. 바뀐 명령어만 파일을 둔다
체인            v1 요청 (current v3):
                  v1 input 검증 → v1 up → v2 input 검증 (v2 파일이 있으면) → v2 up → invoke (v3 입력 검증 · authorize · 승인 · execute · output 검증)
                  → v2 down → v2 output 검증 → v1 down → v1 output 검증 → 응답
                파일이 없는 버전은 검증 · 변환 없이 넘긴다
input · up      둘 다 있거나 둘 다 없다 (입력 모양이 같음). output · down 도 같다. 아무 필드 없음 = 빌드 오류 (파일이 필요 없다)
                형식 오류 = defineVersion 의 TypeError (모듈 로드 시. mext build = LOAD_FAILED, mext dev · serve = 로드 오류)
http            method · path · errors 키마다 다음 버전 값을 덮어쓴다 (since · until 은 명령어에만). 바뀐 경로 · 입력 = 그 버전 모양으로
                경로 변수 · GET · query 규칙 (§3.1 · §3.2) 을 다시 검사 (INVALID_HTTP, 변환 파일 위치)
up · down       순수 함수 (값 → 값, Promise 가능). ctx 없음 (데이터 조회가 필요한 변환 = 아래 의미 변경)
변환 버그       up · down 예외 · 변환 결과가 다음 단계 검증에 실패 = 500 EXECUTION_ERROR + onCommandError 보고
버전 입력 검증   실패 = 400 INVALID_ARGUMENT (expected_schema = 그 버전 스키마). 위치 = scopes 검사 뒤 (숨긴 · 권한 없는 명령어는 검증 전에 거부, §4.1)
오류 본문       CommandError 만: downError 가 있으면 다음 버전 → 이 버전 순으로 적용, 없으면 그대로. 상태 = 그 버전 경로의 http.errors
                mext 오류 (§3.3 표) = 버전과 무관하게 그대로
입력 요청 · 진행률  변환 없이 그대로
감사            input = current 입력 (up 체인 뒤. 가림 = current 명령어의 audit). apiVersion = 요청 버전 (§13)
                버전 입력 검증 실패 · up 버그 = 이벤트 없음 (입력 검증 전). down 버그 = 실행은 끝났으므로 success 이벤트 + 응답 500
의미 변경       변환으로 표현할 수 없는 변경 (같은 입력에 다른 효과 · 데이터가 필요한 변환 · 명령어 이름 변경) =
                새 명령어 ID 로 추가 + 이전 명령어 deprecated: { replacement } + http.until 로 이전 버전에만 남긴다.
                MCP · CLI 에는 이전 명령어가 deprecated 로 남는다 (§8.4)
빌드 오류       없는 명령어의 변환 파일 · http: false 명령어의 파일 · current 버전 폴더의 파일 · since 이전 · until 이후 버전의 파일 · 설정에 없는 버전 폴더
                (INVALID_VERSION_FILE). mext dev · serve · openapi = 같은 검사의 로드 오류
                retired 버전 폴더 = 경고 RETIRED_VERSION_FILES (import 하지 않는다, 지워도 된다)
번들            mext build = .mext/versions/**/*.js (명령어 모듈과 같은 방식: 그 버전 · 명령어를 처음 부를 때 import).
                manifest.versions = 변환 파일마다 { version, command, file, module, http?, inputSchema?, outputSchema? } (경로 표는 시작 시 다시 계산)
mext dev        versions/ 를 감시한다 (변경 = 재시작)
```

## 8. 호환 검사 (`mext api`)

### 8.1 스냅샷

```text
위치            {versionsDir}/_snapshot/<ver>.json   그 버전의 OpenAPI 문서 그대로 (§5)
                {versionsDir}/_snapshot/mcp.json     MCP · CLI 계약: 명령어마다 { id, aliases, inputSchema, outputSchema?, readOnly, destructive,
                                                     requiresConfirmation, needsApproval?, scopes, deprecated? } (manifest 명령어 계약, expose 무관 전체)
                커밋한다 (CI 의 비교 기준)
current         마지막으로 받아들인 current 계약. mext api snapshot 이 갱신 (깨지는 변경이 있으면 거부, --force 로만)
이전 버전       bump 시점에 굳힌 계약. bump 만 만든다. 이후 그 버전 문서 (변환 파일 + current 로 생성) 는 이 스냅샷 대비 깨지면 안 된다
mcp.json        api 설정과 무관하게 쓸 수 있다 (MCP 규칙만 검사하는 프로젝트). api 없음 = versions/_snapshot/mcp.json
서식            <ver>.json = 서버가 주는 문서와 바이트 동일 (§5). mcp.json = ID 순 · aliases · scopes 정렬 · 2칸 들여쓰기 + 줄바꿈
비교            경로 = 버전 접두를 뺀 값 (bump 전후 문서끼리 비교). 입력 = path · query · 본문을 합친 객체 (필드별 위치 함께 비교)
외부 도구       스냅샷 = 표준 OpenAPI 라 oasdiff (oasdiff breaking a b) 같은 도구로도 비교할 수 있다. 선택. mext 는 의존하지 않는다
```

### 8.2 깨지는 변경 판정

```text
깨짐 (error)    명령어 · 경로 · 메서드 없어짐 (since · until 범위 축소 포함)
                입력: 필수 필드 추가 · 선택 → 필수 · 타입 변경 · enum 값 제거 · 제약 강화 (min · max · pattern · format) · path · query 위치 변경
                출력: 필드 제거 · 필수 → 선택 · 타입 변경 · null 허용 추가
                안전성: readOnly 해제 · scopes 추가 · 승인 새로 필요 (requiresConfirmation · needsApproval) · http.errors 상태 변경
경고 (warn)     입력 필드 제거 (기존 클라이언트가 보내는 값이 조용히 버려진다) · 출력 enum 값 추가 · deprecated 추가 ·
                판정할 수 없는 스키마 키워드 차이 · output 스키마 없는 명령어 (출력 깨짐을 판정할 수 없다, 명령어마다 1회)
안전 (info)     명령어 · 선택 입력 필드 · 출력 필드 추가 · 제약 완화 · 설명 · examples · 태그 변경
판정 대상       z.toJSONSchema 가 만드는 키워드 (type · properties · required · additionalProperties · items · prefixItems · enum · const ·
                anyOf · oneOf · allOf · 수치 · 문자열 · 배열 제약 · format · default). $ref 는 펼쳐서 비교
```

### 8.3 명령

```text
mext api diff [--from <ver|file>] [--to <ver|file>] [--json]
                기본 = current 스냅샷 ↔ 지금 계약. 명령어별 깨짐 · 경고 · 안전 목록. exit 0 (보기용)

mext api check [--json] [--strict]
                CI 용. 하나라도 있으면 exit 1
                1. current: 스냅샷 대비 깨짐 → "mext api bump v<N+1>" 안내 (또는 의미 변경 절차, §7)
                2. 이전 버전 (deprecated): 지금 생성한 계약이 굳힌 스냅샷 대비 깨짐 (변환 파일 누락 · 잘못된 변환 스키마)
                3. MCP · CLI: mcp.json 대비 §8.4 규칙 위반
                4. 시나리오: inspect/scenarios/*.json (inspector.md §4) 의 call 단계 명령어가 current 에 없음 · input 이 current 입력 스키마에 맞지 않음
                   ({{변수}} 자리는 타입 검사 생략). 서버 없이 정적으로
                5. 설정: 스냅샷 없는 활성 버전 (오류) · sunset 지난 deprecated 버전 (경고) · 변환 파일 규칙 (§7 빌드 오류와 같은 검사)
                --strict = 경고도 exit 1. api 설정 없음 = 3 · 4 만

mext api bump <ver> [--dry-run]
                <ver> = current 다음 번호만 (v2 → v3)
                1. current 스냅샷 대비 깨진 명령어 목록 출력
                2. 깨진 명령어마다 {versionsDir}/<current>/<명령어 경로>.ts 뼈대: 스냅샷 스키마를 Zod 코드로 옮긴 input · output +
                   up · down = throw new Error("TODO"). 옮길 수 없는 스키마 부분 = z.unknown() + 주석. 이미 있는 파일은 건드리지 않는다
                3. 지금 current 스냅샷 = 그 버전의 굳힌 스냅샷으로 남기고, _snapshot/<ver>.json = 지금 계약
                4. mext.config.ts 에 넣을 api.versions 변경을 출력 (설정 파일은 고치지 않는다)
                --dry-run = 1 · 4 만

mext api snapshot [--force]
                current · mcp 스냅샷을 지금 계약으로. 깨짐이 있으면 거부 (--force = 사람의 결정으로 기준을 바꾼다)
                굳힌 스냅샷이 없는 deprecated 버전 (스냅샷 도입 전 버전) = 지금 문서로 처음 1회. 있으면 건드리지 않는다
```

```text
출력            범위 (v<N> · mcp · scenario · config) 별 표: 수준 · 명령어 · 필드 경로 · 내용. 끝 줄 = 개수.
                --json = { ok? (check), counts: { error, warn, info }, findings: [{ level, scope, command?, path?, message }] }
안내            check 에 current 깨짐 = "mext api bump v<N+1>" 안내 1줄, mcp 깨짐 = 새 ID + deprecated 안내 1줄
판정 보강       타입 교체 (string → number) = 방향 무관 error 1건. 한쪽만 anyOf = 선택지 비교만
bump 뼈대       깨진 부분만: input + up (입력 · 필드 위치) · output + down (출력) · http (method · path · errors 상태).
                안전성만 깨짐 · current 에서 없어진 명령어 = 뼈대 없음 (안내 1줄). 머리 주석 = 깨진 항목 목록
Zod 변환        type · properties · required (optional · default) · additionalProperties (input false = z.strictObject, {} = z.looseObject,
                스키마 = catchall · z.record) · items · prefixItems (z.tuple) · enum · const · anyOf · oneOf (null 1개 = .nullable()) ·
                타입 배열 · 수치 · 문자열 · 배열 제약 · format (email · uri · uuid · date-time · date · time · duration · ipv4 · ipv6 = 그 함수,
                pattern 생략) · description (.describe) · $ref (재귀 = z.unknown()). 그 외 (allOf · not · 모르는 키워드 · format) = z.unknown() + TODO 주석
                뼈대 → 설정 변경 → 그 버전 문서 = 굳힌 스냅샷 (check 통과, z.toJSONSchema 왕복)
bump 재실행     설정 변경 전 다시 실행 = 앞선 bump 가 만든 current 폴더를 오류로 보지 않는다 (있는 파일 유지)
```

### 8.4 MCP · CLI 규칙

`/mcp` · stdio · CLI 는 버전 없이 항상 current 명령어를 노출한다 (mext.md). 대신 다음을 지킨다. `mext api check` 가 `mcp.json` 대비 검사한다.

```text
이름            도구 · 명령어 ID · 별칭의 제거 · 변경 금지 (tools: "command" 의 도구 이름 = 명령어 ID)
입력            추가는 선택 필드만. 필수 추가 · 선택 → 필수 · 타입 변경 · 제약 강화 · enum 값 제거 = 금지
출력            output 스키마가 있는 명령어: 필드 제거 · 필수 → 선택 · 타입 변경 금지
안전성          scopes 추가 · readOnly 해제 · 승인 새로 필요 = 금지 (agent 호출이 거부된다)
깨는 변경       새 ID 로 추가 + 이전 명령어 deprecated: { replacement } 로 유지 (§6.2)
삭제            deprecated 명령어 삭제 = mext api snapshot --force 로 기준을 바꾼 뒤 (사람의 결정). check 는 막는다
고객 CLI        번들 manifest 의 스키마 drift 처리 (mext.md §5) 는 그대로. 위 규칙은 오래된 고객 CLI · MCP 클라이언트 캐시가 깨지지 않게 하는 것
```

## 9. 루트 메타 · health

```http
GET /.well-known/mext
Content-Type: application/json
Cache-Control: no-store

{
  "name": "studio",
  "version": "1.4.2",
  "releaseId": "788ae3f2c1d0",
  "mext": "0.6.0",
  "builtAt": "2026-11-12T08:00:00Z",
  "environment": "production",
  "manifestHash": "3f2a…",
  "api": {
    "current": "v2",
    "versions": [
      { "version": "v1", "status": "deprecated", "deprecatedAt": "2026-11-01", "sunset": "2027-06-30" },
      { "version": "v2", "status": "current" }
    ]
  },
  "links": { "openapi": "/api/v2/openapi.json", "docs": "/api/docs", "mcp": "/mcp", "health": "/health" }
}
```

```text
name            mcp.name (mext.md §6) > 도입 프로젝트 package.json name
version         앱 버전 = 도입 프로젝트 package.json version. API 버전 · mext 버전과 별개
releaseId       배포된 코드 식별자. MEXT_RELEASE_ID 환경변수 > git rev-parse --short=12 HEAD (작업 트리가 깨끗하지 않으면 "-dirty") > 없음
mext            서버의 @obov/mext 버전
builtAt         mext build 시각 (SOURCE_DATE_EPOCH 가 있으면 그 값). mext dev = 시작 시각
                releaseId · builtAt 은 buildId (mext.md §10) 계산에 넣지 않는다 (같은 코드 = 같은 buildId 유지)
environment     MEXT_ENV > NODE_ENV > mext dev = "development", 그 외 = "production"
manifestHash    요청 주체에게 보이는 명령어 기준 (mext.md §5 와 같은 값)
api             api 설정이 있을 때. retired 포함
links           켜진 것만. basePath 반영
형식            draft-inadarei-api-health-check 의 version (공개 버전) · releaseId (배포 식별) 구분을 따른다. 여기서 version = 앱 버전, API 버전 = api
주입            mext build = manifest.json 의 release { id?, builtAt, name?, version? } (meta 가 있을 때만, 선택 필드, schemaVersion 1 유지).
                mext start · handler.js 는 그 값을 쓴다 (package.json 을 읽지 않는다). release 없는 빌드 = builtAt 시작 시각
                mext dev · serve = 시작 시 1회 (git · package.json). builtAt 형식 = 초 단위 ISO (2026-11-12T08:00:00Z)
dirty           git status --porcelain --untracked-files=no 가 비어 있지 않으면 (추적 파일 변경만)
```

```text
meta            "public" = 누구나 · "auth" = anonymous 아닌 주체만 (anonymous = 401) · false (기본) = 없음
                auth 판정 = api.auth > 최상위 auth (surface "http"). auth 미설정 + "auth" = 항상 401 (설정 경고 1줄)
경로            GET /.well-known/mext = meta 가 켜져 있으면 항상
                GET / = 같은 본문. routes/index.ts 가 있으면 사용자 route (메타는 /.well-known/mext 로만)
                HEAD = GET 의 본문 제거. 그 외 메서드 = 405
/health         meta 가 켜져 있으면. routes/health.ts 가 있으면 사용자 route
                항상 공개. application/health+json. 본문 = { status: "pass", version, releaseId } (meta "public"), { status: "pass" } (meta "auth")
                판정 = 프로세스가 응답함. 의존성 검사 (DB 등) = 도입 프로젝트 route
사용자 route    routes/ 경로가 정확히 "/" · "/health" 일 때만 양보 (동적 경로 /[x] 는 메타가 먼저)
public 토큰     public 에서 auth 가 UNAUTHENTICATED 를 던짐 = anonymous 보기로 200 (공개 문서). auth = 401 + WWW-Authenticate
응답            Cache-Control: no-store. 405 = { error: { code: REQUEST_REJECTED, reason: "method" } } + Allow: GET, HEAD
경고            auth 미설정 + "auth" = mext dev · serve · start 시작 시 stderr 1줄
routes 설정     mext.config.ts routes: { auth · origin · maxBodyBytes } (mext.md §12.4) = routes/ 파일에만. 메타 · /health · HTTP API 에는 적용하지 않는다
                (메타 공개 범위 = meta, HTTP API = §4). server.allowedHosts 는 모든 경로 (맨 먼저)
```

## 10. 타입 · 스키마 생성

client.md §4 의 `types` 를 그대로 두고, `api` 가 있을 때 버전별 타입과 클라이언트 검사용 스키마를 더한다.

```ts
// mext.gen.ts — api 가 있을 때 (없으면 지금 내용 그대로, 바이트 동일)
import type { CommandTypes, VersionTypes } from "@obov/mext/client"

export interface CommandsByVersion {
  v2: {
    "users.get": CommandTypes<typeof import("./commands/users/get.ts").default>
    "users.find": CommandTypes<typeof import("./commands/users/find.ts").default>
  }
  v1: {
    "users.get": VersionTypes<typeof import("./versions/v1/users/get.ts").default, CommandsByVersion["v2"]["users.get"]>
  }
}
export type Commands<V extends keyof CommandsByVersion = "v2"> = CommandsByVersion[V]
```

```text
버전별 표       버전마다 그 버전에 있는 명령어 (since · until · http: false 반영). 정식 ID 만, ID 순
                VersionTypes<변환 파일, 다음 버전> = 변환 파일 input · output 이 있으면 그 타입, 없으면 다음 버전 타입
Commands        current 기본. createClient<Commands>() 는 지금처럼 동작 (type 별칭이 interface 를 대신한다)
                createClient<Commands<"v1">>({ version: "v1" }) = v1 타입 (§11)
생성 시점       지금과 같다 (mext dev 시작 · 재시작 · mext build · mext types)
                api 가 있으면 생성이 명령어 모듈을 import 한다 (since · until · http: false 판정). 모듈 최상위 부수효과 금지 = 지금 규칙 (mext.md §3)
활성 버전만     retired 버전 없음. 순서 = current 부터 내림차순. 변환 파일 없는 명령어 = 다음 버전 항목, 다음 버전에 없음 (until) = CommandTypes<명령어>
VersionTypes    defineVersion 결과 = VersionDefinition<I, O> (input · output 스키마 타입). 생략한 쪽 = 다음 버전 타입. output = Jsonify<z.output<O>>
```

```ts
// mext.config.ts
types: { file: "./mext.gen.ts", schemas: "./mext.schemas.gen.ts" },   // 객체형. true · 문자열은 지금 그대로 (schemas 없음)
```

```ts
// mext.schemas.gen.ts — 데이터만 (import 없음). 브라우저 번들에 넣어도 서버 코드가 따라오지 않는다
export const schemas = {
  manifestHash: "3f2a…",
  commands: { "users.get": { input: { /* JSON Schema */ }, output: { /* … */ } } },     // current (MCP 모드)
  versions: { v1: { contract: "9c1e…", commands: { "users.get": { input: {}, output: {} } } }, v2: { contract: "…", commands: {} } },   // api 가 있을 때
} as const
```

```text
schemas         클라이언트 런타임 검사용 JSON Schema (§11). 명령어 · 변환 파일의 input · output 을 z.toJSONSchema (io input · output) 로 뽑는다
                output 스키마가 없는 명령어 = output 없음 (검사하지 않는다)
갱신            스키마가 바뀌면 내용이 바뀐다 (타입 파일과 달리 재생성 필요). mext dev 가 재시작마다 쓰고, mext types --check 가 CI 에서 비교
범위            commands = 전체 명령어 (ID 순), versions = 활성 버전의 경로 표 명령어 (버전 모양 스키마).  는 뺀다
                manifestHash = 서버 _meta 값 (자원 · 프롬프트 포함), contract = 그 버전 OpenAPI 문서의 x-mext.contract
                api 없이 schemas 만 = commands · manifestHash 만 (MCP 모드 검사)
zod 를 쓰지 않는 이유   클라이언트가 명령어 모듈의 Zod 스키마를 직접 import 하지 않는다:
                1. 명령어 모듈 = 핸들러 · 서버 의존성 (DB client · 설정) 을 최상위에서 import. 웹 번들에 서버 코드가 들어가고 tree-shaking 으로 막을 수 없다
                2. @obov/mext/client 번들 규칙 (zod 없음, client.md §1) · 번들 크기
                3. refine · transform · 비동기 검사는 서버 코드 (DB 조회) 를 부를 수 있다. JSON Schema = 선언 부분만, 브라우저에서 안전하게 실행
                4. 서버와 클라이언트의 Zod 버전 · 인스턴스가 달라도 된다
                대가: refine · transform · superRefine 은 클라이언트 검사에 없다 (서버가 최종 판정)
```

모노레포 (명령어 패키지 ≠ 웹 앱 패키지):

```text
명령어 패키지   package.json exports 에 생성 파일 두 개
                  "exports": { "./mext.gen.ts": "./mext.gen.ts", "./mext.schemas.gen.ts": "./mext.schemas.gen.ts" }
웹 앱           devDependency "@studio/actions": "workspace:*"
                  import type { Commands } from "@studio/actions/mext.gen.ts"          타입만 (번들에 없음)
                  import { schemas } from "@studio/actions/mext.schemas.gen.ts"        데이터 (번들에 있음)
                tsconfig: allowImportingTsExtensions · moduleResolution "bundler" · 명령어 패키지 의존성의 타입이 해석 가능 (client.md §4)
                번들러가 .ts 를 처리하면 된다 (Vite · Next.js 기본)
커밋            생성 파일 커밋 권장 (client.md §4). CI = mext types --check
```

## 11. 타입 client — HTTP 모드 · 런타임 검사

```ts
import { createClient } from "@obov/mext/client"
import type { Commands } from "@studio/actions/mext.gen.ts"
import { schemas } from "@studio/actions/mext.schemas.gen.ts"

const client = createClient<Commands<"v1">>({
  url: "/api",               // HTTP API 기준 (basePath 까지)
  version: "v1",             // 있으면 HTTP 모드. 이 버전에 고정
  schemas,                   // 선택. 런타임 검사 (§10)
  validate: "both",          // 선택. "input" | "output" | "both" | false. 기본 = 개발 both · 운영 input
})
const user = await client.call("users.get", { id: "usr_1" })   // v1 입력 · v1 출력
```

```text
모드            version 있음 = HTTP 모드. 없음 = 지금 그대로 MCP 모드 (url = /mcp, client.md)
호출            POST {url}/<version>/actions/<id> (경로 표 불필요, §3.1). 헤더 Mext-Request: 1 · Mext-Client (clientInfo) · Content-Type
                onProgress 있음 = Accept: text/event-stream (§4.5). task 명령어도 동기 응답 (onTask 는 호출되지 않는다)
                confirmed: true = Mext-Approval: confirmed + kind confirm 입력 요청 자동 승인 (client.md §2.2 와 같은 의미)
결과 · 오류     성공 본문 = 반환값. 오류 본문 error → CallError (code · details · body · status). 410 = CallError API_VERSION_RETIRED
                오류 본문 없는 응답 = REMOTE_ERROR (status). 입력 요청 상한 초과 = REMOTE_ERROR
입력 요청       428 inputRequired → onInput (client.md §2.2 와 같은 InputRequestInfo · InputAnswer) → 재시도 (상한 8 라운드)
deprecated      응답의 Deprecation · Sunset 헤더 = 개발 모드 console.warn 1회 (버전 · 명령어별)
목록 · 스키마   commands() · describe() = {url}/<version>/openapi.json 1회 조회로 만든다 (MCP 모드와 같은 반환 모양). help() = MCP 모드 전용
                inputSchema = 경로 변수 · query · 본문 합침. 별칭 · positional · examples = 빈 목록 (OpenAPI 에 없음). refresh() = 문서 캐시 비움
MCP 모드 전용   help · server · task · subscribe = HTTP 모드에서 TypeError
쿠키            same-origin fetch 기본값 (credentials "same-origin") 그대로. token · headers 옵션도 지금처럼 쓸 수 있다
콘텐츠          onContent 가 있으면 Mext-Content: blocks 를 싣고 content 를 onContent 로 (MCP 모드와 같은 블록, §3.3). 반환 = 값
subscribe       MCP 모드 전용 (client.md §2.4 = subscriptions/listen). HTTP 모드 client.subscribe = TypeError (호출 코드 버그)
                자원 갱신 구독은 같은 서버의 MCP 모드 client 를 따로 만들어 쓴다. HTTP 이벤트 스트림 = client.md §6 후보 2 (미채택)
```

런타임 검사 (C1 ~ C5).

```text
validate        "input" | "output" | "both" | false. MCP · HTTP 모드 공통
기본값          개발 = "both", 운영 = "input". 개발 판정 = process.env.NODE_ENV !== "production" (번들러가 치환하는 리터럴 그대로, try 안).
                process 없음 = 운영. 개발 모드 경고도 같은 판정
schemas 없음    검사 없음 (validate 무시). 스키마를 서버에서 받아 오지 않는다 (왕복 · 지연 없음) → 지금 동작과 같다
입력 검사       보내기 전. 실패 = CallError INVALID_ARGUMENT (서버와 같은 details 모양 + details.source "client"). 요청을 보내지 않는다
                details = missing_fields · issues [{ path, code, message }] · expected_schema · examples [] · source. 필수 누락 = code invalid_type · message "Required"
                스키마 = HTTP 모드 schemas.versions[version].commands[id], MCP 모드 schemas.commands[id] (별칭 ID = 검사 없음)
                통과해도 서버가 다시 검사한다 (최종 판정 = 서버). 목적 = 왕복 줄이기 · 폼 오류 표시
출력 검사       받은 뒤. 서버는 output 스키마를 선언한 명령어만 검사한다 (mext.md §12.2). 클라이언트는 생성 스키마로 다시 검사
                실패 = CallError RESPONSE_MISMATCH (client code, details.issues). 원인 = 서버 · 생성 파일 불일치 (재생성 누락 · 배포 순서)
                output 스키마 없는 명령어 = 검사 없음
검사기          @obov/mext/client 내장 JSON Schema 부분 검사기 (의존성 없음). 지원 = §8.2 판정 대상 키워드 + format (email · uuid · date-time · uri)
                문자열 길이 = UTF-16 (Zod 와 같은 판정). 추가 키 = 그 키 경로의 unrecognized_keys
                모르는 키워드 = 통과 (서버가 최종). eval · new Function 없음 (CSP)
불일치 경고     HTTP 모드 = 응답 Mext-Contract ≠ schemas.versions[version].contract, MCP 모드 = 응답 manifestHash ≠ schemas.manifestHash
                → 개발 모드 console.warn 1회 ("mext types 재생성 · 배포 확인"). 호출 결과는 바꾸지 않는다
                MCP 모드 + expose 를 쓰는 서버 = 호출자별 manifestHash 라 경고가 날 수 있다 (경고 문구에 포함)
```

## 12. UI 코어 (`@obov/mext/action` · `@obov/mext/react`)

```ts
import { createAction } from "@obov/mext/action"

const publish = createAction(client, "posts.publish")
const unsubscribe = publish.subscribe(() => render(publish.getSnapshot()))
publish.run({ id: "p1" })         // 거부하지 않는다. 결과 · 오류 = 상태로
publish.confirm()                 // needsApproval: 확인 표시를 실어 다시 호출 · 확인 요청 승인
publish.answer({ action: "accept", content: { reason: "typo" } })   // needsInput
publish.cancel()                  // running · needsApproval · needsInput → idle (요청 취소. 서버 실행 없음 또는 signal abort)
publish.reset()                   // done · error → idle
```

```ts
interface ActionSnapshot<I, O> {
  status: "idle" | "running" | "needsApproval" | "needsInput" | "error" | "done"
  input?: I                                        // 마지막 run 입력
  progress?: ProgressUpdate                        // running
  approval?: { via: "client" | "ask"; message?: string }   // needsApproval. client = APPROVAL_REQUIRED unconfirmed, ask = kind confirm 입력 요청
  request?: InputRequestInfo                       // needsInput (form · url)
  value?: O                                        // done
  error?: CallError                                // error. human_required 포함 (확인으로 풀 수 없다)
  task?: TaskStatus                                // task 실행 중
}
```

```text
@obov/mext/action   프레임워크 무의존. 입력 = 어떤 MextClient 든 (MCP · HTTP 모드). import 그래프 제약 = @obov/mext/client 와 같다
상태 전이           idle → running → done | error | needsApproval | needsInput. needsApproval · needsInput → (confirm · answer) running | (cancel) idle
                    running 중 run = 이전 호출 취소 후 새 호출 (마지막 호출만 반영)
스냅샷              불변 객체 (Object.freeze). 바뀔 때만 새 객체 (useSyncExternalStore 호환). idle = 같은 객체. subscribe 반환 = 해제 함수
메서드              분리해서 넘겨도 되는 함수 (onClick={publish.confirm}). 상태에 맞지 않는 confirm · answer · cancel · reset = 무시
run                 반환 = 이 호출이 끝나거나 멈출 때 resolve (거부 없음). 옵션 = confirmed · onContent
                    CallError 아닌 예외 = error 상태 CallError UNEXPECTED_ERROR (cause = 원래 예외)
client 방식 확인    confirm = 같은 입력 · 옵션 + confirmed: true 로 새 호출. 늦게 온 취소된 호출의 결과 · 진행률 = 무시
미리 확인           manifest 의 requiresConfirmation 으로 확인 창을 먼저 띄우려면 run(input, { confirmed: true }) (사람이 "예" 를 누른 뒤만)
표시용              상태 = 화면 표시용. 권한 · 승인 판정은 서버 (expose · authorize · approval). needsApproval 은 서버 응답으로만 들어간다
needsInput          form · url 입력 요청 (ctx.ask input · url). confirm 입력 요청 = needsApproval (via "ask")
```

```tsx
import { useAction } from "@obov/mext/react"

function PublishButton({ id }: { id: string }) {
  const [state, publish] = useAction(client, "posts.publish")
  return (
    <>
      <button disabled={state.status === "running"} onClick={() => publish.run({ id })}>Publish</button>
      {state.status === "needsApproval" && <Confirm message={state.approval?.message} onYes={publish.confirm} onNo={publish.cancel} />}
      {state.status === "error" && <ErrorText error={state.error} />}
    </>
  )
}
```

```text
@obov/mext/react    useAction(client, id) = [snapshot, action]. useSyncExternalStore 로 createAction 을 감싼 얇은 어댑터
                    react = 선택 peerDependency (>= 18). @obov/mext 의 다른 entry 는 react 를 import 하지 않는다
                    unmount = running 호출 취소 (task 는 계속, client.md §2.2 와 같다). client · id 가 바뀌면 새 action
```

## 13. 감사 · 관측

```text
AuditEvent      apiVersion?: string. HTTP API 호출만 (요청 경로의 버전. task = 생성 버전). /mcp · stdio · CLI = 없음
                transport = "http" · surface = 주체 표면 (기본 "http")
                input = current 입력 (up 체인 뒤, §7). 숨긴 명령어 호출 시도 (includeHidden) 도 apiVersion 포함
span            mext.command span 에 속성 mext.api.version. span 이름 · 다른 속성은 그대로
onCommandError  변환 파일 예외 · 변환 결과 검증 실패 = 보고 (EXECUTION_ERROR). info.transport = "http"
dev 감사 tap    변경 없음 (mext.md §10). 이벤트에 apiVersion 이 실린다
```

## 14. 기존 도입 프로젝트 호환

```text
api · meta 없음        HTTP 응답 · 경로 · 생성 파일 · manifest · 감사 이벤트 = 지금과 같다
새 선택 필드           defineCommand http · deprecated · AuditEvent.apiVersion · manifest api · release · deprecated (schemaVersion 1 유지)
manifestHash           deprecated 를 단 명령어가 있을 때만 바뀐다. 그 외 = 같은 값
타입 client            version · schemas · validate 를 주지 않으면 지금 동작 (MCP 모드 · 검사 없음)
고객 CLI · 로컬 bin     변경 없음. deprecated 명령어 실행 = stderr 경고 1줄 (deprecated 를 새로 단 명령어만)
mext types             api 없음 = 생성 파일 바이트 동일 · 모듈 import 없음
```

깨질 수 있는 지점 (업그레이드 시 확인).

```text
예약 code       API_VERSION_RETIRED · REQUEST_REJECTED 추가 → 이 이름의 CommandError = 생성 시 TypeError (mext.md §4)
                빌드 · 시작이 아니라 그 오류를 만드는 실행 경로에서 처음 드러난다. 업그레이드 전에 코드 검색으로 확인
                RESPONSE_MISMATCH = client code 라 서버 예약 아님
표면 이름       BuiltinSurface 에 "http" 추가 (union 확장). 이 union 을 망라 검사 (never) 하는 도입 프로젝트 코드 = 컴파일 오류
                auth 가 principal.surface "http" 를 이미 쓰는 프로젝트 = expose · approval 판정은 그대로 (이름 충돌일 뿐 동작 변화 없음)
routes/         api 를 켤 때만: {basePath}/v<N>/** · {basePath}/openapi.json · docs 경로 route = 빌드 오류
```

## 15. 후속

예약 실행 · 웹훅 트리거 (O3). 명령어를 시간 (cron) 이나 외부 이벤트 (웹훅) 로 부르는 어댑터. 새 실행 경로 없이 invoke 를 지나고, 주체 = 설정의 서비스 주체 (actor service), 표면 = `schedule` · `webhook`. 웹훅은 routes/ 의 서명 검증을 mext 가 대신하지 않고 `verify(request)` 함수를 설정으로 받는다. 승인 (needsApproval) 이 필요한 명령어는 사람 행위자가 없어 실행할 수 없다 (human_required). 이 문서 범위 밖.

다른 SDK 의 tool 로 내보내기 (O4). 명령어를 Vercel AI SDK · OpenAI Agents SDK 등의 tool 정의 (이름 · 설명 · JSON Schema · execute) 로 바꾸는 얇은 함수 (`toTools(client)`). execute 는 타입 client 호출 (MCP 또는 HTTP 모드) 이라 권한 · 승인 · 감사는 서버 그대로이고, 이름 · 입력 규칙은 §8.4 를 따른다. 이 문서 범위 밖.

HTTP task 분리 실행. 보류된 최소안: `Prefer: respond-async` + task 명령어 + state.store = 202 Accepted (Location `{basePath}/<ver>/tasks/<taskId>`, 본문 `{ taskId, status, pollIntervalMs, ttlMs }`), `GET /<ver>/tasks/<taskId>` 조회 · `POST …/input` 답 · `DELETE` 취소. 저장 · 주체 묶임 · 생성 시점은 MCP task (mext.md §12.6) 그대로, 버전 변환은 생성 버전 기준 down 체인. 채택 전까지 HTTP API 의 task 명령어는 동기 실행이고 `/<ver>/tasks/**` 경로는 예약만 한다 (§4.5).
