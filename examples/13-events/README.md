# 13-events

운영형 MCP Events 예제 (specs/mext.md §11.3). 주문 (orders) 도메인 하나로 아래를 보인다. 기본 흐름은 [11-todo-app](../11-todo-app/README.md) L7 (메모리 store).

```text
공유 durable store     서버 · CLI (mext run) · 배치 (npm run ship) 가 같은 SQLite 파일을 연다 (sqlite-event-store.ts). 어느 프로세스가 저장해도 서버의 전달 worker 가 전달한다
명령어 ctx.emit        commands/orders/pay.ts = events: [orderPaid] 로 참조하고 ctx.emit(orderPaid, …) 로 낸다 (정의 객체: 이름 오타 없음, 타입 = payload)
요청 밖 발행           scripts/ship-batch.ts = createPublisher(store) 로 order.shipped 를 낸다 (cron · 큐 소비자 자리). id = 멱등 키 (재실행 = 같은 이벤트 1건)
구독 필터 (match)      order.paid = currency · minTotal, order.shipped = carrier. 구독자가 events/subscribe 의 인자로 고른다
수신권 (canReceive)    고객은 자기 주문만, 운영 (orders:admin) 은 전부. 판정 전에는 밖으로 보내지 않는다 (fail-closed)
구독권 (scopes)        orders:events. scopes 없는 토큰 (viewer) = events/subscribe 거부
외부 표현 (external)   밖으로 나가는 값 = { orderId, total, currency } · { orderId, carrier, trackingNo }. customer · note (내부 메모) 는 나가지 않는다
```

```text
events.ts                  정의 (orderPaid · orderShipped) · orderEvents(env) (events.mcp) · ordersDbPath(env)
sqlite-event-store.ts      SQLite EventStore (node:sqlite). 참조 구현 (아래)
commands/orders/pay.ts     order.paid 를 내는 명령어 (examples 첫 값 = mext test events 단계가 쓴다)
scripts/ship-batch.ts      배치 발행 (npm run ship [-- shipments.json])
mext.config.ts             데모 토큰 auth · events.store (지연 열기) · events.mcp · plugin 메타데이터
inspect/profiles.json      ada · bob (고객) · ops (운영) · viewer (scopes 없음)
```

## 실행

```bash
cd examples/13-events
npm run dev                                                # 터미널 1: http://127.0.0.1:3330/mcp (worker 포함). DB = .mext/orders-events.db (ORDERS_EVENTS_DB 로 바꾼다)

# 터미널 2: 구독은 MCP 클라이언트가 한다 (아래 '등록'). 이벤트는 다른 프로세스가 낸다
npm run mext -- run orders pay o-1 4200 --customer ada     # CLI 프로세스 = 같은 DB 에 저장 → 서버 worker 가 ada 의 구독으로 전달 (1초 안팎)
npm run ship                                               # 배치 프로세스 = order.shipped 3건 (ada · dhl, bob · ups, ada · ups)
```

서버를 내린 채 위 명령을 실행해도 이벤트는 DB 에 남고, 서버를 다시 띄우면 구독 (DB 에 저장) 을 이어받아 전달한다.
CLI 의 호출자 = 이 PC 의 운영자 (`localPrincipal`, orders:admin), 그래서 `--customer ada` 로 다른 고객의 주문을 낼 수 있다 (ada 토큰의 HTTP 호출은 `FORBIDDEN`).

시험 (실제 callback 호스트 없이): `npm run test:events` 가 서버를 프로세스 안에서 + 가상 callback 호스트로 점검한다
(ada · bob 구독 → `orders.pay` 예시 → ada 수신 · bob 미수신). 필요한 환경변수 = inspect/profiles.json 의 `ORDERS_*_TOKEN` (값 = demo-tokens.ts).
이 단계는 store 를 메모리로 바꾼다 (공유 DB 를 건드리지 않는다). 전체 e2e = `tests/example-events.test.ts`.

## 등록 (MCP 클라이언트)

```json
{ "mcpServers": { "orders": { "type": "http", "url": "http://127.0.0.1:3330/mcp", "headers": { "Authorization": "Bearer ada-token" } } } }
```

MCP Events 를 지원하는 클라이언트 (호스트) 가 `events/list` 로 발견하고 `events/subscribe` 로 webhook 을 등록한다. callback 호스트는 `ORDERS_CALLBACK_HOSTS`
(쉼표 목록, 기본 `connectors.api.openai.com`) 의 정확히 일치하는 이름만 받는다 (https · 공인 IP · 처음 1회 challenge 응답). 사람이 확인한 호스트만 넣는다.

## 보장 범위

mext 가 보장하는 구간 = **저장 (persisted) 부터 호스트의 2xx 수신 (received) 까지**. 2xx 는 "호스트가 받았다"이지 agent 가 실행 · 완료했다는 뜻이 아니다 (agent 실행 = 호스트 동작, mext 관측 밖).
같은 이벤트가 두 번 갈 수 있다 (2xx 뒤 기록 전 장애): 수신 측은 `webhook-id` 로 거른다. 순서 보장 · exactly-once 없음.
5xx · 429 · 네트워크 오류 = 재시도 (최대 10회 · 24h). 재시작 뒤 미전달 이벤트 = durable store 라서 이어서 전달.

## 알려진 제한

- ChatGPT OAuth 커넥터 Task 가 MCP Events 전달 뒤 실행되지 않는다 (MYA-101, 호스트 동작: mext 가 2xx 까지 전달한 뒤의 일).
- 서버 worker 는 다른 프로세스의 저장을 1초 주기로 확인한다 (같은 프로세스의 저장 = 바로). 전달 지연 ≈ 1초.
- 구독 검증 캐시 (`state`) 는 이 예제에서 메모리다. 서버를 여러 대 두면 공유 state 를 쓴다.

## SQLite store = 참조 구현

`sqlite-event-store.ts` 는 **공식 패키지가 아니다**. `EventStore` 계약 (specs/mext.md §11.3, G1 ~ G12) 이 실제 영속 구현에서 성립함을 보이는 참조다.
`@obov/mext/testing` 의 `eventStoreConformance(create, { durable: true })` 를 통과한다 (tests/event-store.test.ts: 같은 파일을 여는 인스턴스 · OS 프로세스 4개 동시 claim 포함).
복사해서 프로젝트의 DB (Postgres 등) 로 바꾸고 같은 conformance 로 검사한다. node:sqlite (Node 22.18+ · Bun) 하나로 두 실행기를 돈다
(Node 에서는 실험 기능 경고가 한 줄 뜰 수 있다). 상태를 바꾸는 메서드 = `BEGIN IMMEDIATE` 트랜잭션.
