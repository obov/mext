# Workers: 자원 갱신 구독 · MCP Events 전달 조사 (MYA-353)

조사일 2026-12-12. 기준 mext origin/main `ac6f347` (0.18.0). workerd 1.20261209.1, compat date 2026-12-09 · 2025-04-01.
제품 코드 (packages/) 와 저장소 package.json 은 바꾸지 않았다. 실제 Cloudflare 배포 · 유료 기능은 쓰지 않았다.
근거는 세 가지다. (1) 로컬 workerd PoC: `scripts/subs-events-poc.mjs`, 스크립트 원본 출력 `repro/subs-events-poc.log` (workerd 로그는 일부 발췌). (2) Cloudflare 공식 문서 (링크는 각 절에). (3) mext 소스 위치.
문서에 근거가 없고 PoC 로도 확인하지 못한 것은 "검증 전" 으로 적는다.

## 1. 결론

| 항목 | 판정 |
| -- | -- |
| 자원 갱신 구독, 지금 mext | 다른 isolate 로 전달되지 않는다. bus 가 없으면 같은 isolate 의 listen 에만 전달된다 (M0) |
| MextBus 를 DO 로 주입 (mext 코드 그대로) | **조건부 동작, 지원으로 보기 어렵다.** isolate 의 bus 구독이 완료되면 다른 isolate 발행이 그 isolate 의 동시 listen A · B 모두에 전달된다. 한쪽을 닫은 뒤에도 계속된다 (M4 · M5, mext 직접 관찰). 하지만 PoC 의 한 isolate (s1) 에서는 모든 실행에서 bus 구독이 완료되지 않았다. 원인은 미확인이다. 그 isolate 의 listen 은 모두 0건이었다 (M1 ~ M3). bus 쪽에서 2초 제한 · 재시도를 걸어도 재시도 로그 (`2초 초과`) 가 한 번도 찍히지 않았다 (M6. 타이머 미실행인지 출력 미수집인지는 구분하지 않음). mext 는 HTTP 에서 다시 구독하는 경로가 없어, 그 isolate 는 수명 내내 전달하지 못한다 (§2). 구독 WebSocket 이 그것을 연 요청이 끝난 뒤에도 이벤트를 받는 것 (M4) 은 로컬 workerd 관찰이다. 실제 Workers 에서의 보장은 문서에서 찾지 못했다 (검증 전) |
| 동작하는 구조 | listen 요청마다 **자기 요청 컨텍스트에서** 구독하고, 받은 갱신을 자기 스트림에만 쓴다. DO 허브 WebSocket (R1 ws) 과 폴링 (R1 poll) 둘 다 동작했다: 동시 listen 2개, 다른 isolate 에서 발행, 한쪽을 닫은 뒤에도 계속 전달. 구독이 각 listen 요청 안에서 열리고 닫히므로 요청 간 수명에 기대지 않는다. 이 시험은 mext 없는 재현이다 (mext 에 적용한 시험은 후속 1) |
| 구독 권장 방식 | DO 허브 (WebSocket Hibernation) + listen 요청별 구독. mext 의 허브를 "listen 마다 bus.subscribe" 로 바꾼다. 런타임 분기는 없다. `MextBus` 타입은 그대로다. 지금 구현은 state 당 subscribe 1회로 동작하는데, 이것은 spec 에 적힌 계약이 아니다. 후속 1 이 "listen 당 1회 · 수명 = 그 listen" 을 처음 명시한다 (§3.4 · §7) |
| Events callback 전달, 지금 mext | 불가. `pinnedPost` (`events/callback.ts:121-152`) 는 두 date 모두 예외다. 2026-12-09 = `The options.lookup option is not implemented`, 2025-04-01 = `[unenv] http.request is not implemented yet!`. 주소를 IP 로 줘도 같다 (lookup 을 항상 넘김) (E1) |
| fetch 로 대체 | 전송은 동작한다 (redirect manual = 302 를 따르지 않음). 하지만 **DNS 고정이 사라진다** (검사한 주소와 연결 주소가 다를 수 있음). Workers fetch 의 사설 대역 차단은 공식 문서에 없다. → **보안 정책 변경, 사용자 결정 대상** (§4.2) |
| 주소 고정 유지 후보 | `cloudflare:sockets` 로 검사한 주소에 직접 연결한다. 로컬에서는 평문 HTTP/1.1 이 동작했다 (Host = 이름). TLS 를 IP 연결과 분리해 이름으로 검증할 수 있는지는 공식 문서에 없다 → 검증 전 (§4.3) |
| 상주 전달 worker 대체 | DO alarm 이 요청 없이 주기 실행됐다 (로컬, 5회) (E1). Cron Triggers (최소 1분) · Queues 는 문서 근거만 있다. 어느 쪽이든 mext 에 "tick 1회" 공개 진입점이 필요하다 (계약 확장, §5) |
| Events store | 기본 store 는 isolate 메모리다. 구독 · 이벤트 · fanout 이 isolate 사이에 공유되지 않는다. `EventStore` 는 공개 인터페이스이고 `eventStoreConformance` 가 있다. 그래서 DO 기반 구현은 mext 변경 없이 가능하다. 다만 구현 · conformance 통과는 이번 범위 밖 → 검증 전 (§5.4) |

## 2. 구독: 원인

- mext 허브 (`mcp/subscriptions.ts:84-136`) 는 state 하나에 bus 구독 1개를 둔다. 첫 수신자가 생길 때 `bus.subscribe` 를 부르고 (`:117-127`), 수신자가 0이 되면 해제한다.
- HTTP 에서 허브 수신자는 handler 생성 때 1개만 생긴다. `bridgeResourceUpdates` (`:168-174`) 가 SDK `InMemoryServerEventBus` 로 잇는다 (`mcp/http.ts:286-288`). listen 요청은 이 SDK bus 를 거쳐 받으므로, 허브 수신자를 더하거나 빼지 않는다.
- handler 생성은 첫 요청 안에서 일어난다. `createFetchHandler` 의 init (`start.ts:168-173`) 이다. 그래서 bus 구독은 "isolate 의 첫 요청" (discover · listen · tools/call 무엇이든) 이 연다. 받은 갱신은 공유 SDK bus 를 거쳐 그 isolate 의 모든 listen 스트림에 쓰인다.
- 재구독이 없다:
  - bridge 수신자는 해제되지 않으므로, 구독 promise 가 끝나지 않으면 허브는 `unsubscribe` 가 걸린 채 남는다 (`:117-133`).
  - subscribe 가 reject 되면 `unsubscribe = undefined` 가 된다 (`:122-125`). 하지만 HTTP 에서 다시 `listen` 을 부르는 곳이 없어 재시도하지 않는다.
- Workers 의 요청 간 I/O 제약:
  - compat.md E2: 요청 B 가 요청 A 의 원시 스트림에 쓰면 전달되지 않는다.
  - 공식 문서 TCP sockets: "TCP sockets cannot be created in global scope and shared across requests." (https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/)
  - 그런데 mext 의 listen 응답에서는 다른 요청 컨텍스트에서 온 갱신이 전달됐다 (M5).
    - mext 는 listen 응답 본문을 `trackBody` (`mcp/subscriptions.ts:180-209`, `mcp/http.ts:386`) 의 pull 방식 스트림으로 감싼다. 각 요청이 자기 컨텍스트에서 읽기 때문으로 **추정**한다 (확인 안 함).
    - R1 shared 는 같은 공유 구독 모양이지만 원시 `ReadableStream` controller 에 직접 쓴다. 이 경우는 다른 요청 스트림에 전달되지 않았다.

## 3. 구독: 후보 비교

### 3.1 PoC 결과 (요약, 원본 = `repro/subs-events-poc.log`)

두 date 의 결과가 같다. 아래는 2026-12-09 만 줄여 싣는다. "updates" = 그 listen 이 받은 `notifications/resources/updated` 누적 수다.
"workerd:" 줄 (원본) = 그 단계 동안 PoC 의 doBus · 허브 코드가 찍은 console.log 다.

| # | 구성 | 결과 |
| -- | -- | -- |
| M0 | mext 그대로, bus 없음 | 같은 isolate (s1) touch → A 1건, 동시 B 도 1건. 다른 isolate (s2) touch → 0건 |
| M1 | mext 그대로 + MextBus = DO 허브 WebSocket. s1 첫 요청 = discover | s1: `bus.subscribe 시작` 만 찍히고 완료 · 실패가 없다. s1 발행 시점 허브 소켓 0. s1 의 A · B · C 모두 0건 |
| M2 | M1, s1 첫 요청 = listen | M1 과 같다 (구독을 연 listen 이 열려 있어도 완료되지 않음) |
| M3 | M1, s1 첫 요청 = touch | M1 과 같다 |
| M6 | M2 + doBus 가 구독 연결에 2초 제한 · 최대 3회 재시도 | M2 와 같다. 재시도 로그 (`2초 초과`) 가 한 번도 찍히지 않았다 (타이머 미실행인지 출력 미수집인지는 구분하지 않음) |
| (M1 ~ M3 · M6 의 s2) | s2 첫 요청 = touch | 구독 완료. 이후 발행마다 `bus 메시지 수신`. s2 에는 listen 이 없어 전달 대상이 없다 |
| M4 | M1 구성. s1 touch 로 허브를 먼저 깨운 뒤 s2 첫 요청 = touch (구독을 연 요청은 곧 끝남) → s2 에 listen A · B | s2 구독 완료. s1 발행 → A 1 · B 1. s2 발행 → A 2 · B 2. A 를 닫은 뒤 s1 발행 → B 3. hung 로그 없음 |
| M5 | M4 와 같고 s2 첫 요청 = listen A (구독을 연 요청이 열린 채) | M4 와 같다 (A · B 모두 수신, B 3건) |
| R1 ws | mext 없음. listen 요청마다 허브에 WebSocket (응답 전 accept) | A · B 둘 다 `[ws-1]`. A 를 닫은 뒤 B `[ws-1, ws-2]` |
| R1 poll | mext 없음. listen 요청마다 허브를 200ms 폴링 (seq 커서) | A · B 둘 다 `[poll-1]`. A 를 닫은 뒤 B `[poll-1, poll-2]` |
| R1 shared-await | mext 없음. 공유 WebSocket 1개 (첫 listen 이 열고 완료를 기다림) + 원시 스트림 controller 에 직접 쓰기 | A `[shared-await-1]` · B `[]` (`수신자 2` 인데 B 에 도착 안 함). A 를 닫은 뒤 B `[]`. 로그: `code had hung` · `A promise was resolved or rejected from a different request context`. mext 에는 해당하지 않았다 (M5, §2) |
| R1 shared-nowait | 같고, 완료를 기다리지 않음 | shared-await 와 같다 |

- 구독이 완료되지 않은 isolate 는 모든 실행에서 "state 서비스 (DO) 에 처음 닿은 isolate" 였다 (M1 ~ M6 의 s1). 상관 관찰일 뿐 원인은 미확인이다.
- R1 의 r1 도 state 서비스에 처음 닿은 isolate 였지만, 요청별 구독 · 공유 구독 모두 완료됐다.
- 그래서 멈춤은 mext 의 첫 요청 초기화 경로와 관련된 것으로 보인다. 확인은 하지 않았다.

### 3.2 후보

| 후보 | 방식 | PoC | 제약 | 판단 |
| -- | -- | -- | -- | -- |
| MextBus 를 DO 로 주입, mext 그대로 | `state.bus = doBus(env.HUB)` (mext.config.ts) | M4 · M5 동작, M1 ~ M3 · M6 실패 (같은 실행 안에서 isolate 에 따라 갈림) | 원인 미확인의 구독 멈춤 + HTTP 재구독 없음 (§2). isolate 수명 동안 요청 밖 WebSocket 을 유지하는 것에 기댄다. 그 보장은 실제 Workers 문서에서 찾지 못했다 | 지원으로 내기 어렵다. 멈춤 원인 · 재구독 · 실제 Workers 수명 확인이 먼저 필요하다 |
| DO 허브 WebSocket (Hibernation), listen 별 구독 | listen 요청이 허브에 WebSocket 을 열고 (응답 전 accept), 받은 메시지를 자기 SSE 에 쓴다. 허브 = `ctx.acceptWebSocket(ws, [channel])` · 발행 = `getWebSockets(channel)` 에 send | R1 ws 동작 (mext 없는 재현) | 닫힌 listen 의 허브 소켓이 남는 경우가 있다. 둘 다 닫고 3초 뒤에도 1개 (R1 ws). 원인 미확인. 허브는 send 실패 · webSocketClose 로 정리하고, 발행 결과에 기대지 않아야 한다 | **권장**. 구독 수명이 listen 요청 안에 있다. 구독 실패도 그 listen 에만 보인다 |
| 폴링 (seq 커서) | listen 요청이 허브의 seq 로그를 주기적으로 읽는다 (MYA-308 Inspector events 의 seq 커서와 같은 모양) | R1 poll 동작, 소켓 잔여 없음 | 지연 = 주기. 요청 수 = listen 수 × (1/주기). 로그 보존 · seq 는 DO storage 에 둬야 한다 (PoC 는 메모리) | 보조. 소켓이 없어 단순하지만 비용 · 지연이 크다 |
| DO 허브 SSE | 허브 DO 가 SSE 응답을 들고 있고 Worker 가 중계한다 | 시험 안 함 | 공식 문서의 hibernation 은 WebSocket 만 다룬다. 열린 HTTP 응답은 DO 를 깨어 있게 한다 (아래 비용). | 비권장 (검증 전) |

### 3.3 비용 · 플랜 (공식 문서)

- Durable Objects 요금 (https://developers.cloudflare.com/durable-objects/platform/pricing/)
  - Free 플랜 = SQLite backend 만. 하루 요청 100,000 · 13,000 GB-s.
  - Paid = 월 1M 요청 포함, 이후 $0.15/M. 400k GB-s 포함, 이후 $12.50/M GB-s.
  - 들어오는 WebSocket 메시지 = 20:1 로 요청에 계산한다. hibernation 중에는 duration 을 과금하지 않는다. Hibernation API 없이 `accept()` 하면 연결된 시간 전체가 duration 이다.
- WebSocket hibernation (https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
  - `ctx.acceptWebSocket` · `webSocketMessage` · `webSocketClose` · `getWebSockets`.
  - "Outgoing WebSockets do not hibernate" 는 DO 가 연 WebSocket 이다. 권장안은 Worker 가 열고 DO 가 accept 하므로 해당하지 않는다.
  - alarm · setTimeout · 들어오는 요청은 hibernation 을 막는다.
- Worker 쪽 (https://developers.cloudflare.com/workers/platform/limits/)
  - "There is no hard limit on duration for HTTP-triggered Workers" (클라이언트가 연결된 동안). listen SSE 를 오래 들고 있는 것 자체는 한도에 걸리지 않는다.
  - Worker 요금 기준 (CPU · 요청) 으로 listen 하나의 유지 비용을 계산하는 것은 이번에 확인하지 않았다 (검증 전).
- 대략 (DO 요청 기준만):
  - WebSocket 허브 = listen 1회당 연결 요청 1 + 발행 1회당 요청 1.
  - 폴링 1초 = listen 하나가 하루 86,400 요청이다. Free 플랜 하루 한도 (100,000) 에 거의 닿는다.

### 3.4 mext 쪽 변경 (권장안)

- 허브: listen 요청마다 그 요청 안에서 `bus.subscribe` 를 부른다 (ack 전 완료). 해제는 그 listen 이 끝날 때다. 받은 갱신은 **그 listen 스트림에만** 쓴다.
  - SDK listen router 에 요청별 bus 를 넘기는 방법 (요청별 listen handler 등) 이 필요하다. SDK 2.4.0 이 이를 허용하는지는 검증 전이다.
  - 구독 실패 · 시간 초과는 그 listen 의 오류로 보인다. isolate 전체가 멈춘 구독에 묶이지 않는다.
- 런타임 분기는 없다. Node · Bun 도 같은 경로다 (bus 없음 = 같은 프로세스 전달은 그대로).
- 계약:
  - `MextBus` 타입 · config 모양은 그대로다 (깨는 타입 변경 없음).
  - subscribe 호출 수 · 수명은 지금 spec (§12.1 · §12.5) 에 없다. 현재 구현은 state 당 1회다. 후속 1 이 "listen 당 1회, 수명 = 그 listen" 을 처음 명시한다.
  - 도입 프로젝트의 bus 구현 (예: Redis pub/sub) 은 listen 수만큼 구독 · 연결이 생길 수 있다. 이것도 spec 에 적는다.
- DO 허브 (`Hub` 클래스 · `doBus`) 는 도입 프로젝트 몫이다 (MYA-352 의 DO store 와 같은 배치). mext 는 예시 · 시험 fixture 만 둔다.

## 4. Events callback 전달

### 4.1 지금 코드

- `check()` (`events/callback.ts:79-93`):
  - https · 자격증명 · fragment · 호스트 allowlist (`callbackHosts`) 를 검사한다.
  - `node:dns/promises lookup` 으로 해석하고 (`:163`), 하나라도 비공개 주소면 거부한다. 연결 주소는 첫 주소로 고정한다.
- `pinnedPost` (`:121-152`): `http(s).request` 에 `lookup` 을 넘겨 그 주소에만 연결한다. DNS rebinding 방지다. TLS servername · 인증서 검증 · Host 헤더 = 이름이다.
- workerd:
  - node:http 는 fetch 래퍼다. `lookup` · `createConnection` 옵션은 지원하지 않는다 (https://developers.cloudflare.com/workers/runtime-apis/nodejs/http/).
  - node:dns 는 1.1.1.1 DNS over HTTPS 다. 조회마다 subrequest 로 센다 (https://developers.cloudflare.com/workers/runtime-apis/nodejs/dns/).
- E1: pinnedPost = 두 date 모두 예외다 (§1). events.mcp 는 기동한다 (discover 에 events 확장, events/list = `doc.updated`). events/subscribe 는 `check()` 에서 `delivery.url host does not resolve` (-32602) 로 거부됐다. `check()` 는 해석 중 오류를 모두 같은 메시지로 바꾼다 (`callback.ts:88-90`). 그래서 NXDOMAIN (.invalid 이름이라 기대한 결과) 인지, DoH 조회 자체의 실패인지 구분할 수 없다. 공개 이름의 해석 성공도 확인하지 않았다.

### 4.2 fetch 대체의 보안 동등성 → 사용자 결정

| 성질 | 지금 (Node, pinnedPost) | fetch 대체 (Workers) |
| -- | -- | -- |
| 호스트 allowlist · https · 자격증명 · fragment | 있음 | 같음 (check 그대로) |
| 해석 결과 전부 공개 주소 검사 | 있음 | 검사는 같다 (node:dns = DoH). 하지만 fetch 가 **다시 해석**한다 → 검사한 주소와 연결 주소가 다를 수 있다 (TOCTOU · DNS rebinding) |
| 연결 주소 고정 | 있음 | **없음**. fetch 는 URL 만 받는다. 공식 known issues: "requests can only be made to URLs, not to IP addresses directly" (https://developers.cloudflare.com/workers/platform/known-issues/) |
| 리디렉션 따르지 않음 | 있음 (node:http) | `redirect: "manual"` 로 같다 (E1: 302 를 그대로 받음, 수신기 hit 1건) |
| 사설 · 내부 대역 연결 차단 | 위 검사 + 고정 | 플랫폼 egress 에 기댄다. Workers fetch 의 사설 대역 차단은 **공식 문서에 없다**. 로컬 workerd 의 기본 정책은 public 만 허용한다 (E1: `connecting to 127.0.0.1:… is not allowed`). 이것은 workerd 설정이고, 실제 Workers 동작의 근거가 아니다 |

- 완화 요인: 대상이 운영자가 정한 allowlist 호스트로 한정된다. rebinding 공격에는 allowlist 호스트의 DNS 를 공격자가 제어해야 한다.
- 남는 차이: "검사한 주소에만 연결" 보장이 사라지고, 사설 대역 차단을 플랫폼 (문서화 안 됨) 에 맡긴다.
- 이는 §11.3 보안 정책의 변경이다. **사용자 결정 대상**이다. 선택지:
  1. Workers 에서는 Events callback 을 지원하지 않는다 (지금 상태 유지).
  2. fetch 대체를 받아들인다. 정책 문구 = "allowlist + 해석 검사, 연결 고정은 런타임이 지원할 때만". `CallbackRuntime.fetch` 는 지금 시험 주입 전용이라 공개 선택지로 바꿔야 한다.
  3. 주소 고정을 유지하는 `cloudflare:sockets` 경로를 먼저 검증한다 (§4.3).

### 4.3 cloudflare:sockets (주소 고정 유지 후보)

- E1: `connect({ hostname: "127.0.0.1", port })` + 손으로 쓴 HTTP/1.1 POST (Host: pinned.invalid). 결과 `HTTP/1.1 200 OK`, 수신기 `host=pinned.invalid`. 기본 정책에서는 `proxy request failed, cannot connect to the specified address` 였다.
- 공식 문서 (https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/):
  - "Examples of a disallowed address include Cloudflare IPs, `localhost`, and private network IPs." 사설 대역 차단이 문서화돼 있다. fetch 와 다른 점이다.
  - `secureTransport: "off" | "on" | "starttls"`, `startTls()`. 문서에는 TLS 검증 호스트 이름을 연결 주소와 따로 줄 수 있는 옵션이 없다.
- 검증 전:
  - IP 로 연결하고 인증서를 이름으로 검증하는 TLS.
  - HTTP/1.1 클라이언트 (chunked · 응답 크기 상한 · 10초 상한) 를 mext 가 직접 구현하는 비용.
  - Node 에서도 같은 코드를 쓸지 여부. Node 에는 `cloudflare:sockets` 가 없다. 런타임 분기 없이 하려면 주입 지점이 필요하다.

## 5. 상주 전달 worker 대체

### 5.1 지금 코드

- `createMcpEvents` (`mcp/events.ts:91-106`) 가 `createDeliveryWorker` 를 만든다. `worker.start()` = `setInterval(tick, 1초)` (`events/worker.ts:311-313`).
- `watchAppends` 는 같은 프로세스의 append 로 worker 를 깨운다 (`events/notify.ts`).
- Workers 에서 setInterval 은 첫 요청 (init) 안에서 시작된다. 응답 뒤 실행은 `waitUntil` 의 약 30초까지다 (compat.md E5 행 · limits 문서). isolate 간 깨우기는 없다.
- `DeliveryWorker.tick()` 은 있지만 공개되지 않았다 (`runtime.worker` = 시험 주입).

### 5.2 후보

| 후보 | 근거 | 제약 | 플랜 · 비용 |
| -- | -- | -- | -- |
| DO alarm | E1: `setAlarm` 반복, 요청 없이 2.5초에 5회 (로컬). 문서: 객체당 alarm 1개, at-least-once, 실패 시 2초부터 지수 재시도 최대 6회 (https://developers.cloudflare.com/durable-objects/api/alarms/) | alarm 1회 = 15분 wall clock (limits). alarm 이 있으면 hibernation 이 막힌다. 주기 고정이면 상시 비용 | Free 가능 (SQLite DO). `setAlarm` 1회 = row write 1. 1초 주기 = 하루 86,400 실행 → Free 하루 요청 100,000 에 근접. pending 이 있을 때만 다음 alarm 을 거는 설계가 필요 |
| Cron Triggers | 문서만 (로컬은 자동 실행 안 됨, `/cdn-cgi/local/scheduled` 로 수동) (https://developers.cloudflare.com/workers/configuration/cron-triggers/) | 최소 1분 주기. 반영까지 최대 15분. 지연 = 최대 1분 + 재시도 간격 | 계정당 Free 5 · Paid 1,000 (limits). 실행 = 15분 wall clock |
| Queues | 문서만 (시험 안 함) (https://developers.cloudflare.com/queues/platform/pricing/) | append 시 메시지 → consumer 가 tick. 재시도 · 지연 전송은 Queues 쪽 기능에 기댄다 | Free 하루 10,000 operations · 보존 24시간. Paid 월 1M 포함, 이후 $0.40/M |
| waitUntil 안 tick (append 직후) | 문서: 응답 뒤 최대 30초 (limits) | 같은 요청이 append 한 이벤트만 즉시 처리. 재시도 · 다른 isolate 구독 · 실패 회복은 못 한다 | 추가 비용 없음. 단독으로는 부족, 보조 |

권장: DO alarm 이 구동하고 (pending 이 있을 때만 alarm), append 직후 `waitUntil` tick 으로 지연을 줄인다. Cron 은 1분 지연을 받아들일 때의 단순한 대안이다.

### 5.3 mext 쪽 변경

- 공개 진입점: 예 `runEventDelivery(config) → Promise<void>` = tick 1회. 이름은 미정이다. Worker 의 alarm · scheduled · queue 핸들러에서 부른다. **공개 API 추가 (계약 확장)** 다.
- 상주 타이머를 끄는 설정: 예 `events.mcp.worker: "interval" | "external"`. 런타임 분기 대신 설정으로 둔다. **공개 config 추가** 다.
  - 기본값을 interval 로 두면 Node 동작은 그대로다.

### 5.4 store (isolate 간)

- 기본 store 는 isolate 별이다. `mcpEventStore` (`packages/mext/src/events.ts:167`) 가 config 당 `memoryEventStore` (`events/store.ts:143`, `durable: false`) 를 만든다.
  - 다른 isolate 에서 한 구독 · 이벤트는 보이지 않는다.
  - verification cache 는 `state.store` 를 쓴다 (`mext:events:verified:`). MYA-352 DO store 로 공유된다.
- `EventStore` 는 공개 타입이다 (`index.ts:106`, 13개 메서드 + `durable`). `@obov/mext/testing` 의 `eventStoreConformance` 로 durable 시나리오를 검증할 수 있다. DO (SQLite storage) 기반 EventStore 는 mext 변경 없이 `events.store` 로 넣을 수 있다. 구현 · 통과 여부는 검증 전이다.
- MYA-352 fixture 재사용:
  - `tests/fixtures/workerd/state-object.ts` · `do-store.ts` 는 PoC 에 그대로 복사해 `state.store` 로 썼다 (M0 ~ M3, events 프로젝트).
  - EventStore 는 claim · lease · fanout · purge 가 필요하다. state-object 의 get · set · delete · take 표면으로는 부족하므로 새 DO 클래스가 필요하다.
  - 재사용 가능한 것: 배치 (별도 서비스 + cross-script 바인딩) · `cloudflare:workers` env 로 config 에서 주입하는 방식 · 하네스 (`tests/support/workerd.ts`) 다.

## 6. 재현

```sh
npm install                                          # 저장소 루트 (workerd · esbuild · unenv devDependencies)
node researches/workers/scripts/subs-events-poc.mjs  # 약 5분. ONLY=<M0|M1|M2|M3|M4|M5|M6|R1|E1> · KEEP=1 · DEBUG=1 (workerd 출력 전체)
```

- 하는 일:
  1. packages/mext 를 임시 폴더에서 npm pack 한다.
  2. 임시 프로젝트에 설치한다. 내용 = `subscribe: true` 자원 `docs://{name}` · `ctx.resourceUpdated` 를 부르는 touch 명령어 · `events.mcp` (`doc.updated`, allowlist `hooks.invalid`).
  3. MYA-352 fixture 를 복사하고 `mext build` 를 실행한다.
  4. 서비스별로 번들한다 (`bundleWorker`).
  5. workerd 를 실행한다. s1 · s2 · r1 · r2 = 같은 코드의 다른 isolate, state = DO 클래스 (MextStateObject · Hub · Ticker).
- loopback 허용: workerd 의 기본 외부 연결은 public 만이다. E1 의 "loopback 허용" 실행과 M · R 은 하네스 설정에 `internet` 서비스 (`allow = ["public", "local"]`) 를 더한다. 시험 환경 조정이며 실제 Workers 와 무관하다. E1 은 기본 정책으로도 한 번 더 돈다.
- 고정 범위: zod · rolldown = 저장소와 같은 판. MCP SDK = `overrides` 로 2.4.0. 임시 프로젝트에 lockfile 이 없어 간접 의존은 범위 안에서 바뀔 수 있다.
- 외부 네트워크: E1 의 events/subscribe 1건이 workerd node:dns (DoH, 1.1.1.1) 로 `hooks.invalid` 를 조회한다. 나머지는 127.0.0.1 만 쓴다.
- 출력에는 시각 · 포트 · id 가 없다 (포트 = `<port>`). 2026-12-12 에 전체를 두 번 실행했고 같은 텍스트였다 (M4 ~ M6 추가 뒤 기준).
- `repro/subs-events-poc.log` = 스크립트의 원본 출력이다. workerd 로그는 전부가 아니고, 스크립트가 PoC console.log · 오류 줄만 골라 발췌한 것이다 (전체 = DEBUG=1). §3.1 표와 §1 의 인용은 그 원본을 사람이 줄인 **요약** 이다.

## 7. 후속 구현 제안

Linear 항목은 Planner 가 만든다. 1 ~ 3 은 서로 독립이다. 4 는 사용자 결정이 먼저 필요하다. 2 · 3 을 끝내도 4 가 정해져야 Events 전체를 Workers 에서 쓸 수 있다.

1. 자원 갱신 구독: listen 별 bus 구독
   - 범위:
     - `mcp/subscriptions.ts` 허브를 listen 요청별 구독 · 자기 스트림 전달로 바꾼다. HTTP listen 경로에서 공유 `InMemoryServerEventBus` fan-out 을 없앤다 (요청별 bus 또는 직접 쓰기, SDK 2.4.0 허용 여부 먼저 확인). stdio 는 같은 규칙으로 맞춘다.
     - 시험 fixture 로 DO 허브 (`Hub` + `doBus`) 를 추가한다. tests/workerd.test.ts 에 다른 isolate 발행 · 동시 listen 2개 · 한쪽 닫힘 시나리오를 넣는다. state 서비스에 처음 닿는 isolate 의 listen 도 포함한다 (M1 ~ M3 의 s1 조건).
     - 지금 구조의 구독 멈춤 (M1 ~ M3 · M6) 이 요청별 구독에서 재현되지 않는지 확인한다.
     - 닫힌 listen 의 허브 소켓 정리 (send 실패 · close) 를 시험한다.
   - 공개 API / 계약: 타입 변경은 없다. `MextBus.subscribe` 의 호출 수 · 수명을 spec §12.1 · §12.5 에 처음 명시한다 (listen 당 1회, 수명 = 그 listen). 현재 구현 동작 (state 당 1회) 은 spec 계약이 아니다. §10.1 도 갱신한다. 깨는 변경은 아니지만 도입 프로젝트 bus 의 연결 수에 영향이 있다.
   - 보안 정책 변경: 없음.
2. MCP Events: 외부 구동 전달 (tick 공개)
   - 범위:
     - tick 1회 공개 진입점을 추가한다.
     - 상주 타이머 on/off 설정을 추가한다 (기본 = 지금).
     - examples/14-workers 에 DO alarm 구동 예시를 둔다 (pending 이 있을 때만 alarm). append 직후 `waitUntil` tick 도 둔다.
     - workerd 시험: alarm 으로 전달 · 재시도 · 다른 isolate 구독. 수신기 = 주입 fetch 또는 4 의 결정 결과를 쓴다.
   - 공개 API / 계약: **추가** (공개 함수 1개 + `events.mcp` 설정 키 1개). 깨는 변경은 없다.
   - 보안 정책 변경: 없음 (전달 경로는 4 에 따른다).
3. MCP Events: DO 기반 EventStore (예시 · 시험)
   - 범위: SQLite DO 로 `EventStore` 를 구현한다 (examples 또는 tests fixture). `eventStoreConformance(..., { durable: true })` 를 workerd 에서 실행하고 통과시킨다.
   - 공개 API / 계약: 없음. 이미 공개된 `EventStore` · `events.store` 를 쓴다. 공식 패키지로 낼지는 별도 판단이다.
   - 보안 정책 변경: 없음.
4. (사용자 결정 먼저) MCP Events callback 전송 경로
   - 결정할 것: §4.2 의 선택지 1 · 2 · 3.
   - 범위 (2 를 고를 때): `CallbackRuntime.fetch` 를 공개 설정으로 올리고, 정책 문구를 갱신한다.
   - 범위 (3 을 고를 때): `cloudflare:sockets` 로 TLS 이름 검증 · HTTP/1.1 클라이언트를 PoC 한 뒤 주입 지점을 설계한다.
   - 공개 API / 계약: 2 · 3 모두 추가 (전송 주입 설정).
   - **보안 정책 변경: 2 = 있음** (연결 주소 고정 → 플랫폼 egress 의존). 3 = 고정은 유지된다. TLS 검증 방식은 검증 전이다.
