# MYA-321 Cloudflare Workers (workerd) 호환성 분석

기준: main 3cbb299. 제품 코드 변경 없음 (읽기 + scratch 실험만). 실험 = `raw/` (workerd 1.20261208.1, 로컬 macOS arm64, compat date 2026-12-01).
handler.js 로딩 문제 (manifest readFileSync · 동적 import · `@obov/mext/start` 외부 import) 는 다른 작업이 맡는다. 여기서는 "로드되는 handler.js" 를 가정한다.

## 0. 실측 사실 (scratch 실험, `raw/*.mjs`)

| # | 실험 | 결과 |
|---|---|---|
| E1 | 전역 스코프 `randomBytes(32)` · `randomUUID()` (`raw/globalrandom.mjs`) | **시작 실패**: `Disallowed operation called within global scope ... generating random values are not allowed within global scope` |
| E2 | 요청 A 의 SSE 스트림에 요청 B 가 write (`raw/cross.mjs` /listen + /push, TransformStream · ReadableStream 둘 다) | B 는 "ok" 를 받지만 **A 클라이언트에 데이터 도착 안 함**, workerd 로그 "code had hung" 로 취소 |
| E3 | 요청 A 가 만든 Promise 를 요청 B 가 resolve (/wait + /resolve) | 로컬 workerd 에서는 resolve 됨 (운영 Cloudflare 동작은 미검증) |
| E4 | `ctx.waitUntil` 안의 `setInterval` (/bg) | 응답 뒤에도 waitUntil 기간 동안 tick 계속 (5 → 14) |
| E5 | `node:https.request({ lookup })` (`raw/pin.mjs`) | **`The options.lookup option is not implemented`** 예외 |
| E6 | `node:dns/promises lookup` | 동작 (DoH) |
| E7 | `process.env` | text binding 이 `process.env` 에 들어온다 (compat date 2026-12-01, 요청 안에서 읽음) |
| E8 | `request.url` · `X-Forwarded-Host` | `request.url` origin = `http://{Host}`. X-Forwarded-* 는 URL 에 반영 안 됨 |
| E9 | workerd 시작 시간 (raw binary, 사소한 worker) | 준비 + 첫 응답 20~30ms (첫 실행 155ms), 20 요청 10ms, 종료 3ms |
| E10 | `--socket-addr http=127.0.0.1:0 --control-fd 3` | control fd 로 `{"event":"listen","port":N}` 수신 → 고정 포트 없이 띄울 수 있다 (1회 확인, 이때만 임시 포트 사용) |

E1 의 결과로 현재 소스에는 **로드 차단 2곳**이 있다 (handler.js 로딩 작업이 놓치면 안 됨):
- `packages/mext/src/feedback.ts:493` `const PROCESS_KEY = randomBytes(32)` (start.ts 가 feedback.ts 를 import → 번들에 항상 포함)
- `packages/mext/src/mcp/server.ts:337` `` const STORE_ERROR_SENTINEL = `mext.state-store-error.${randomUUID()}` ``
최소 수정 = 처음 쓸 때 lazy 생성 (`let key; key ??= randomBytes(32)`), sentinel 은 고정 문자열 + Symbol/클래스 판별로 대체.

## 1. 기능 호환 매트릭스

Workers 실행 모델: 요청마다 다른 isolate 일 수 있다 · 메모리 공유 없음 · 로컬 fs 영속 없음 · 응답 뒤 타이머 = `ctx.waitUntil` 안에서만 (응답 후 최대 약 30초) · 요청 간 I/O 객체 (스트림) 공유 불가 (E2) · CPU 시간 상한.

| 기능 | 런타임 API | 상태 가정 | 판정 | 최소 변경 |
|---|---|---|---|---|
| MCP (Streamable HTTP) tools/list · tools/call · initialize · server/discover | Web Request/Response, node:crypto (요청 안) | stateless (spec `specs/mext.md:1716-1718`) | **지원** | E1 의 2곳 lazy 화 |
| MRTR (ctx.ask, form · url) | HMAC 서명 requestState `mcp/mrtr.ts:80` | secret 공유만 필요 (`specs/mext.md:1744`) | **지원 (secret 필수)**. secret 없으면 isolate 별 임의 키 → 2번째 이후 재시도 실패 | 문서: `MEXT_SECRET` secret binding 필수. 가능하면 handler.js 에서 secret 없음 경고 1회 (start.ts:121 의 server.js 경고와 같게) |
| progress SSE (같은 요청 안) | setTimeout `mcp/server.ts:554` | 요청 안 | **지원** | 없음 |
| HTTP API (api) · routes/ | `http/adapter.ts`, `route.ts` (keepalive `http/adapter.ts:665` = 같은 요청) | stateless | **지원** | 없음 (route.ts 의 node:fs 는 dev 스캔용, 런타임 경로 확인 필요) |
| state (`MextStore` · `MextBus`) | 없음 (인터페이스) `state.ts:9-31` | `memoryState()` = isolate 별 메모리 (`state.ts:44`) | **외부 store 필요**. memoryState 는 Workers 에서 사실상 무의미 (isolate 마다 다름) | 문서: Workers 에서 memoryState 금지 · 어댑터 예시. 어댑터 = Durable Object (강한 일관성 · take 원자성 · TTL 은 alarm 또는 읽기 시 판정) 권장, D1 (`DELETE … RETURNING` 으로 take) 가능, **KV 부적합** (최종 일관성 · 원자적 take 없음 · 최소 TTL 60초). bus 는 Workers 에 대응물 없음 (아래 구독 참고) |
| auth (config.auth 토큰 검증) | 앱 함수. mext 는 JWKS 를 직접 받지 않음 (`specs/mext.md:836-` oauth 는 메타데이터만) | 앱이 정함 | **지원**. JWKS 캐시는 앱 몫 (isolate 메모리 캐시 = isolate 별, 문제 없음. Cache API 선택) | 문서: jose 등 Web Crypto 기반 검증 사용 |
| OAuth PRM · 401 WWW-Authenticate · authorizationServerMetadata | 순수 계산 `oauth-metadata.ts`, `mcp/http.ts:317,368` | stateless | **지원** | 없음 |
| server.publicUrl · ctx.publicUrl | `public-url.ts:56-81` (헤더 안 봄) | stateless | **지원**. 로컬 workerd = `http://{Host}` (E8), 운영 = 요청 URL (https). 커스텀 도메인 · 프록시 뒤면 publicUrl 지정 | 없음 (spec `specs/mext.md:842` 에 이미 workerd 명시) |
| Feedback (`feedback.send`) | HMAC 영수증 `feedback.ts:497-499`, 전역 `randomBytes` `feedback.ts:493`, rate limit `feedback.ts:700-716` | 영수증 키 = secret > 프로세스 임의 키. rate limit = store 있으면 공유, 없으면 isolate 메모리 | **지원 (secret 권장)**. randomBytes 용도 = secret 없을 때의 영수증 (feedback.ref) 서명 키. isolate 마다 다르면 다른 isolate 의 ref 는 무효 → 보고는 기록되나 `context.failure` 없음 (`specs/feedback.md:140,170-171`). store 없으면 rate limit 이 isolate 별로 느슨해짐. dev sink (`feedback.ts:683-694` fs) 는 dev 전용 | `feedback.ts:493` lazy 화 (필수, E1) |
| approvals (ask · client) | 요청 안 판정 | stateless (ask = MRTR) | **지원** | 없음 |
| approvals (url, 실험적) | store get/set/delete/**take** `approval.ts:179-274`, TTL 요청 10분 · grant 5분 `approval.ts:122-124` | 공유 store + 원자적 take 필수 (`specs/mext.md:469-520,1748`) | **외부 store 필요 (DO 또는 D1)**. 승인 페이지 route 자체는 지원 | 없음 (문서만). 초기 지원 범위에서는 제외 권장 (실험적 기능) |
| Tasks (`io.modelcontextprotocol/tasks`) | waitUntil `mcp/tasks.ts:409`, heartbeat setInterval 10초 · 폴링 1초 `mcp/tasks.ts:400-407`, lost 30초 (`specs/mext.md:2001`) | store 공유 필수 + 실행은 받은 isolate 의 waitUntil | **초기 미지원 (조건부 동작)**. waitUntil 은 응답 후 약 30초만 유지 → 그보다 긴 task 는 조용히 끊기고 heartbeat 중단 30초 뒤 TASK_LOST. cancel · tasks/update 는 store 폴링 (DO 면 동작, KV 는 일관성 문제). 같은 isolate 로 온 cancel 은 cross-request 로 waiter 를 깨움 (E3: 로컬 OK, 운영 미검증) | 선언 조건 (state.store + task 명령어 + waitUntil) 이 모두 맞으면 자동 선언된다. 문서로 "Workers = 30초 이내 task 만" 명시, 또는 handler.js 옵션으로 tasks 끄기. 긴 작업은 Queues/Workflows 로 넘기는 패턴 안내 |
| subscriptions/listen (ack · keepalive) | SDK 15초 keepalive (같은 요청) `specs/mext.md:1967` | 같은 요청 | **지원** (스트림 유지 = 요청 1개) | 없음 |
| resourceSubscriptions · ctx.resourceUpdated · bus `mext:resource-updated` | `mcp/subscriptions.ts:108-134` (bus 구독을 handler 전역에서 1번), `mcp/http.ts:286-291` InMemoryServerEventBus | 다른 요청의 listen 스트림에 쓰기 | **초기 미지원**. 같은 isolate 라도 요청 B → 요청 A 스트림 write 가 전달되지 않음 (E2). isolate 간 bus 는 Workers 에 없음 (DO WebSocket 으로 만들 수는 있으나 mext 가 구독을 handler 전역 1개로 묶어 요청 컨텍스트가 어긋남) | 지원하려면: listen 요청마다 자기 컨텍스트에서 bus 구독 (DO WebSocket 등) → 그 요청 스트림에만 write 하는 구조 변경. 초기엔 state 가 있어도 Workers 에서는 ack 에서 제외하는 것이 안전 |
| 감사 (audit sink) | sink await (응답 전), hidden = setTimeout 0 + waitUntil `audit.ts:231`, `mcp/http.ts:404` | 앱 sink | **지원** (sink 가 fetch/D1 등 사용) | 없음 |
| 이벤트 §11.2 (ctx.emit → sink, webhookSink) | sink await `events.ts:249-262`, webhookSink = fetch `events.ts:336` | 앱 sink | **지원** | 없음 |
| MCP Events §11.3 (events/subscribe · 전달 worker) | `node:dns/promises` · `node:http(s)` 의 `lookup` 고정 연결 `events/callback.ts:2-5,118-163`, worker setInterval 1초 · lease 60초 · purge 1시간 `events/worker.ts:20-28,310-316`, 기본 store = 프로세스 메모리 `events.ts:167` | 상시 실행 프로세스 (`specs/mext.md:1503`) | **초기 미지원**. (1) `lookup` 옵션 미구현으로 구독 검증 · 전달 POST 가 예외 (E5). (2) worker 는 init 요청에서 setInterval 을 시작 → 응답 뒤 실행 보장 없음 · 다른 요청 컨텍스트 I/O 문제. (3) 메모리 store = isolate 별 | 지원하려면: callback 을 fetch 기반으로 (DNS 고정 대신 플랫폼 egress 의 사설망 차단에 의존 → 보안 판단 필요), 전달을 Cron Trigger · Queue consumer 의 `tick()` 1회 호출로 구동 (worker.tick 은 이미 있음 `events/worker.ts:62`), store = D1/DO. 별도 이슈 |
| app · onStart / onClose | `config.ts` startApp, onClose 상한 setTimeout `config.ts:490` | ctx.app = isolate 별 1회 | **지원 (onStart = isolate 별, onClose 없음)** (`specs/mext.md:1169` 이미 명시) | 없음 |
| instrumentation register · onCommandError | `instrumentation.ts` | isolate 별 1회 | **지원** (로딩 작업이 instrumentation.js 를 포함한다는 가정) | 없음 |
| OTel span | `@opentelemetry/api` 를 변수 specifier 로 동적 import `instrumentation.ts:147-153` | - | **초기 미지원 (no-op)**. 번들러가 해석 못 해 import 실패 → no-op | 지원하려면 config/instrumentation 에서 api 객체 주입 경로 |
| ctx.settings (extensions §3.3) | store | 공유 store | **외부 store 필요** | 없음 |
| MCP Apps (ui 자원) | `start.ts:375-385` readFile 로 `.mext/ui` 읽음 | 빌드 산출물 | **로딩 작업 의존** (fs 읽기 → 번들 포함 방식 필요) | 로딩 작업에서 ui HTML 을 모듈/asset 으로 |
| OpenAPI 문서 · /docs | `start.ts:282` readFileSync | 빌드 산출물 | **로딩 작업 의존** | 위와 같음 |
| stdio · mext start · server.js · 로컬 bin · 고객 CLI | node:http · net · child_process · process 신호 | 프로세스 | **대상 아님** (Workers 는 handler.js 만) | 없음 |
| mext dev · inspector · dev audit/event tap | node:http 서버 · fs · child_process (`cli/*`, `inspect/*`) | 로컬 개발 | **대상 아님 (Node 전용 개발 도구)**. 배포된 Worker 를 원격 MCP URL 로 붙이는 것은 일반 HTTP 클라이언트 경로 (미검증) | 없음 |

### 제안: 초기 지원 문구 (README · spec §10 handler.js 항목)

> Cloudflare Workers (workerd) 는 공식 대상이다. `.mext/handler.js` 를 Worker 의 `fetch` 로 내보낸다 (`compatibility_date` ≥ 2026-08-04, nodejs_compat 기본).
> 지원: MCP Streamable HTTP (initialize · server/discover · tools/list · tools/call · MRTR · progress SSE · subscriptions/listen ack) · HTTP API (`api`) · `routes/` · auth · OAuth 보호 자원 메타데이터 · `server.publicUrl` · 감사 sink · 이벤트 sink · feedback.
> 필수: `MEXT_SECRET` (secret binding, 32바이트 이상). 없으면 ctx.ask 재시도와 feedback.ref 가 isolate 사이에서 무효가 된다.
> state 가 필요한 기능 (URL 승인 · ctx.settings · feedback rate limit 공유) = 도입 프로젝트가 Durable Object 또는 D1 로 `MextStore` (take 포함) 를 구현해 주입한다. `memoryState()` 와 KV 는 쓰지 않는다.
> 아직 지원하지 않음: Tasks 확장 (응답 후 약 30초 제한), resourceSubscriptions (`ctx.resourceUpdated`), MCP Events (`events.mcp`), OpenTelemetry span, stdio · `mext start` · 개발 도구.

## 2. Test · CI 설계 ("공식 제품 호환" 시험)

MYA-263 의 손 패치 번들과 달리: 매 PR 에서 **실제 `mext build` 산출물**을 **실제 workerd** 에서 돌린다. Cloudflare 계정 · 네트워크 불필요.

### 2.1 하네스 비교

| 선택지 | 장점 | 단점 | 판정 |
|---|---|---|---|
| `wrangler dev --local` 자식 프로세스 | 사용자 배포 경로와 같은 번들 (esbuild) | 의존성 큼 (esbuild · miniflare · workerd · sharp 계열), engines `node >=22.19.0` → CI 최소 Node 22.18.0 job 과 충돌, 시작 수 초 · 출력 파싱 · 로그인 프롬프트 · telemetry 등 flake 요인 | 주 경로 아님 |
| Miniflare API | node 안에서 `dispatchFetch` | engines `>=22.19.0`, 이번 v5 에서 옵션 형식이 `workers[].config` 로 바뀌어 README 예제도 검증 오류 (실측) = API 변동 큼, 202MB 설치 (sharp 포함) | 비추천 |
| `@cloudflare/vitest-pool-workers` | Workers 테스트 표준 | vitest 4 필요 → 저장소는 node --test. 테스트 러너 이원화 | 비추천 |
| **raw `workerd` 바이너리 (npm `workerd`)** | engines `>=16`, 의존성 = 바이너리 1개 (플랫폼 optional dep), capnp 설정이 안정적, 시작 20~30ms (E9), `--socket-addr …:0 --control-fd` 로 포트 충돌 없음 (E10), node --test 에서 spawn 만 하면 됨, Bun 에서도 동일 | 번들 (모듈 목록) 을 직접 넘겨야 함 · capnp 설정 생성 코드 필요 | **채택** |

보조 (선택, full=main 만): `wrangler deploy --dry-run --outdir` 로 "사용자가 wrangler 로 배포할 때의 번들" 을 만들어 같은 raw workerd 하네스로 실행. wrangler 경로 회귀를 잡지만 Node 24 job 에서만, `npx -y wrangler@<고정>` (devDependency 에 넣지 않음).

### 2.2 산출물 → workerd 입력

전제 (로딩 작업 결과에 맞춘다):
- (a) handler.js 가 자기완결 번들 (예: `mext build` 의 workers 출력) 이면 그 파일을 `esModule = embed` 로 1개 모듈 등록.
- (b) 아니면 시험이 rolldown (저장소에 이미 devDependency, `packages/mext/package.json`) 으로 `.mext/handler.js` 를 `platform: "neutral"`, conditions `["workerd","worker","import"]`, external `node:*` 로 번들해 1개 모듈 생성. 이 경우 "mext 가 문서화한 번들 방법" 과 같은 설정이어야 의미가 있다 (문서와 시험이 같은 함수를 쓰게).
- capnp 설정은 시험 코드에서 문자열 생성 (`raw/gen.mjs` 형태): `compatibilityDate` 고정 (예: "2026-12-01"), bindings = `MEXT_SECRET` (+ 변형별 `PUBLIC_URL`).

### 2.3 위치 · 고정 예제

- 시험: `tests/workerd.test.ts` (기존 `tests/**/*.test.ts` 글롭 = `npm test` · `test:bun` 에 자동 포함)
- 보조 모듈: `tests/support/workerd.ts` (capnp 생성 · spawn · control-fd 로 포트 수신 · 종료 · stderr 수집)
- 고정 예제: `tests/fixtures/workerd/` (전용, 작게). examples/ 는 기능이 많아 (09-http-api = 쿠키 · 버전 · web) 실패 원인 분리가 어렵다.
  - `commands/ping.ts` (readOnly, 입력 없음), `commands/echo.ts` (입력 z.object, scopes 없음), `commands/notes/add.ts` (scopes `notes:write`)
  - `routes/hello.ts` (GET → JSON, `ctx.publicUrl` 을 응답에 포함)
  - `mext.config.ts`: `auth` (Bearer writer = scopes, 없음 = ANONYMOUS, 그 외 = `unauthenticated("invalid_token")`), `oauth: { authorizationServers: ["https://auth.example.com"] }`, `server: { publicUrl: process.env.PUBLIC_URL }` (undefined 면 미설정), `api: { basePath: "/api" }` (명령어 1개 노출), `feedback` (sink = 메모리) — feedback 은 E1 회귀를 잡는 용도
  - 같은 빌드 1번 → workerd 프로세스 1개에 서비스 2개 (bindings 만 다름: PUBLIC_URL 없음 / `https://mcp.example.com`), 소켓 2개 (둘 다 포트 0)

### 2.4 단정 (assertions)

1. `initialize` (2025-11-25 레거시) 와 `server/discover` (2026-07-28) 성공, serverInfo · capabilities 가 Node `createFetchHandler` 결과와 같다 (같은 빌드를 node 에서 import 해 비교: start.test.ts:360 패턴)
2. `tools/list` = 고정 예제 명령어 목록 (Node 결과와 deepEqual)
3. `tools/call ping` · `echo` 결과 = Node 결과와 같다, progress 요청은 SSE 응답
4. HTTP route `GET /hello` 200 + 본문, HTTP API `POST /api/...` 200
5. 인증: `notes.add` 를 토큰 없이 → 401, `WWW-Authenticate: Bearer … resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`
   - PUBLIC_URL 없음: origin = `http://127.0.0.1:<port>` (요청 Host)
   - PUBLIC_URL 있음: origin = `https://mcp.example.com`
   - 두 경우 모두 `X-Forwarded-Host: evil.example` · `X-Forwarded-Proto: https` · `Forwarded: host=evil.example` 를 붙여도 결과 불변 (`/hello` 의 publicUrl 도 불변)
   - `GET /.well-known/oauth-protected-resource/mcp` 의 `resource` 값도 같은 규칙
6. `Authorization: Bearer writer` → `notes.add` 성공
7. MRTR: ask 명령어 1개로 1라운드 응답의 requestState 를 받아 2라운드 성공 (secret binding 이 process.env 로 들어오는지 = E7 회귀)
8. workerd stderr 에 `Uncaught` · `Disallowed operation` · `hung` 이 없다 (E1 · E2 회귀 감시)
9. (선택) 서비스 재시작 (workerd 재기동) 뒤 1라운드 requestState 로 2라운드 성공 = isolate 간 secret 공유 확인

### 2.5 CI

- 별도 job 을 만들지 않고 기존 `npm run check` (= `npm test`) 에 포함: PR 의 node 22.18.0 job · main 의 24 · 26 · bun job 모두에서 돈다. 추가 시간 = 빌드 1회 (rolldown, 수백 ms~1초) + workerd 시작 20~150ms + 요청 수십 개 → 약 2~3초.
- 의존성: 루트 `package.json` devDependencies 에 `"workerd": "1.20261208.1"` (정확히 고정, ^ 없음 → 갱신은 의도적으로). `@obov/mext` 의 dependencies · peerDependencies 는 불변. 패키지 tarball 영향 없음 (`files: ["dist"]`).
- 설치 비용: 플랫폼 바이너리 1개 (linux-64 압축 해제 약 159MB). 캐시 없는 현재 방침 (verify.yml 주석) 이라 job 마다 내려받는다. 부담되면 대안 = 루트 devDependency 대신 시험이 `node_modules/workerd` 가 없으면 skip 하고, 전용 job 1개 (`workerd`, Node 22, `npm ci && npm i --no-save workerd@<고정>`) 에서만 실행. 기본안은 단순함 우선 (루트 devDependency).
- npm 의 install-scripts 차단 환경에서도 바이너리는 optional dep 로 설치되어 `node_modules/.bin/workerd` 가 동작함 (로컬 확인, postinstall 불필요).
- `verify:release` 는 `npm run check` 를 부르므로 자동 포함.
- 플랫폼: GitHub ubuntu-latest (linux-64) 지원. Windows 는 CI 대상 아님.

### 2.6 flake 방지

- 포트: `--socket-addr <name>=127.0.0.1:0` + `--control-fd 3` 의 listen 이벤트로 포트 수신 (고정 포트 · 폴링 없음, E10)
- 시작 대기 상한 10초, 넘으면 stderr 전체를 실패 메시지에 포함
- `after()` 에서 SIGTERM → 2초 뒤 SIGKILL, 프로세스 그룹 정리
- `compatibilityDate` 고정 (workerd 버전 올려도 동작 기준 불변). workerd 버전 고정 (자동 갱신 없음)
- 시간 의존 단정 없음 (keepalive · heartbeat 같은 타이머 시험은 이 파일에 넣지 않는다)
- 외부 네트워크 없음 (callback · JWKS 등 fetch 하는 경로 제외)
- `--experimental` 플래그는 쓰지 않아도 되는지 로딩 작업 결과로 확인 (실험에서는 붙였음)

## 3. 미검증 · 열린 항목

- 운영 Cloudflare 에서의 cross-request Promise resolve (E3 는 로컬만) → Tasks 의 같은 isolate cancel/update 경로
- SDK `InMemoryServerEventBus` 경로로 실제 listen 스트림에 다른 요청이 notifications/resources/updated 를 쓰는 경우 (E2 는 원시 스트림으로만 확인. 같은 메커니즘이라 실패 예상)
- waitUntil 의 정확한 상한 (문서상 응답 후 약 30초) 과 CPU 시간 상한에 대한 tasks 실측
- `process.stderr.write` (feedback.ts:668, events.ts:298, subscriptions.ts:114 등) 의 workerd 동작 (nodejs process v2 가정)
- config.js 가 모듈 최상위에서 `process.env.X` 를 읽을 때의 값 (E7 은 요청 안에서 읽음. handler 초기화는 첫 요청 안이라 문제 없을 것으로 예상)
- route.ts 등 런타임 경로의 node:fs 사용 여부 (로딩 작업과 겹침)
- Durable Object store 어댑터 실측 (take · TTL · 성능) — 예제 · 문서 작업 필요
- wrangler 번들 (esbuild) 과 시험 번들 (rolldown) 의 차이
- MCP Events 를 Workers 에서 fetch 기반 callback 으로 할 때의 SSRF 방어 수준 (보안 판단 필요)
