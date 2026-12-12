# Changelog

## [0.19.0](https://github.com/obov/mext/compare/v0.18.0...v0.19.0) (2026-12-12)


### Features

* **client:** idleTimeoutMs 상한 2^31-1 ms 초과 = TypeError (MYA-377) ([8ab972f](https://github.com/obov/mext/commit/8ab972f13f84608f8340468f55e6e41aa2c10b03))
* **client:** README 구독 자동 재연결 사용 예 (MYA-394) ([58cc4d1](https://github.com/obov/mext/commit/58cc4d13a7eee0a8d22d610e787ea87a842ffc84))
* **client:** REMOTE_ERROR 에 details.transport · CallError.status (MYA-376) ([e360e6a](https://github.com/obov/mext/commit/e360e6ad12b9f7aa6715fad869f5dca959890c1e))
* **client:** REMOTE_ERROR 에 details.transport (connect · http · stream) · CallError.status (MYA-376) ([1fd54f2](https://github.com/obov/mext/commit/1fd54f26ec6f5bdb5b25dc880c974f0eff9cc0cc))
* **client:** subscribe reconnect 옵션 타입 · 검증 (MYA-394) ([273c7a0](https://github.com/obov/mext/commit/273c7a0396737704586be8ed51538b1944a497c9))
* **client:** 구독 lastActivityAt · 선택 idleTimeoutMs (MYA-377) ([29fd6e3](https://github.com/obov/mext/commit/29fd6e3f91693fc43e1688c595d5f7637ea1ee38))
* **client:** 구독 lastActivityAt · 선택 idleTimeoutMs (MYA-377) ([e166d40](https://github.com/obov/mext/commit/e166d406939e93bab84578305e6bd80e25b29a8a))
* **client:** 구독 백오프 · 재구독 루프 (MYA-394) ([66efb4b](https://github.com/obov/mext/commit/66efb4b5615237cd98be5f98614c86209352d9c1))
* **client:** 구독 선택적 재연결 reconnect 구현 (MYA-394) ([283b33c](https://github.com/obov/mext/commit/283b33cd628fd4eca6596e274f77a041eb46838d))
* **extensions:** events 단계 검토 지적 — 이벤트별 callback URL · challenge 수신 확인 · state 격리 (MYA-60) ([bb6d315](https://github.com/obov/mext/commit/bb6d3159f58b8779363b5793185147b6969be790))
* **extensions:** MCP Registry server.json 생성 · 검증 (registry target, MYA-111) ([d6e77b1](https://github.com/obov/mext/commit/d6e77b106aa702ae2bf5e3de561b80a4ca915283))
* **extensions:** mext test events 단계 — 가상 callback 호스트 점검 (MYA-60) ([e235d1d](https://github.com/obov/mext/commit/e235d1dca8fa57fbab0ea4d68082e1f75f2a36c9))
* **extensions:** mext test events 단계 — 가상 callback 호스트로 구독 · 전달 · 격리 점검 (MYA-60) ([dee4ffc](https://github.com/obov/mext/commit/dee4ffc21699448fded49d80db7ffebbf086f2fd))
* **extensions:** registry target — server.json 생성 · mext test --target registry (MYA-111) ([81b82b3](https://github.com/obov/mext/commit/81b82b3ce38061fb0e3c93e01aee56164e499dc4))
* **extensions:** registry 검토 지적 정리 — repository 두 구간 · 와일드카드 · 경계 시험 (MYA-111) ([9aa30d9](https://github.com/obov/mext/commit/9aa30d948119ea0e72a9d3727581c0d9c0a899ec))
* Inspector 웹 UI 이벤트 탭 — 구독 상태 · 전달 이력 · 실패 · 재시도 (MYA-173) ([ea6da80](https://github.com/obov/mext/commit/ea6da809654de1989655e5b14b061f0739fb8d21))
* **inspector:** 1cdc2cd 단계 2 종료 기록 (이벤트 탭 → 0191248) ([4f52785](https://github.com/obov/mext/commit/4f5278548cef298ddc0538d9399b98c38ff71b6e))
* **inspector:** 감사 탭 seq 커서 — 초기 로드 · 재연결 사이 감사 이벤트 누락 메움 (MYA-188) ([5eca6e0](https://github.com/obov/mext/commit/5eca6e097270a9ea49fde2f77df2d551f78dce73))
* **inspector:** 감사 탭 seq 커서 — 초기 로드 · 재연결 사이 감사 이벤트 누락 메움 (MYA-188) ([c38be09](https://github.com/obov/mext/commit/c38be09ff23bfa17fffe0209fd5e16221c54c02f))
* **inspector:** 감사 탭 seq 커서 검토 지적 — 연결 경계 즉시 전환 · 실패 시 재연결 · fanout 격리 (MYA-188) ([67b827e](https://github.com/obov/mext/commit/67b827e65bbb14b42f85dc666231f66d9c7afec7))
* **inspector:** 웹 UI 이벤트 탭 — 구독 상태 · 전달 이력 · 실패 · 재시도 표시 (MYA-173) ([0191248](https://github.com/obov/mext/commit/01912485aab15177656b79597999ce3eb4956802))
* **inspector:** 이벤트 전달 관측 출처 — mext dev 이벤트 tap 자동 연결 (MYA-171) ([1475c36](https://github.com/obov/mext/commit/1475c360a59196182d070235cad25f9a18e266af))
* **inspector:** 이벤트 탭 seq 커서 — 초기 로드 · 재연결 사이 관측 레코드 누락 메움 (MYA-308) ([57006ee](https://github.com/obov/mext/commit/57006ee57c6b09a1a2dc7f18b4e2eaca179b16a4))
* **inspector:** 이벤트 탭 검토 지적 — 필터 select 유지 · 레코드 누락 보강 · 정산 기준 · 경고색 (MYA-173) ([9a08fb5](https://github.com/obov/mext/commit/9a08fb5080e01e8f916f8babe6e5876bac92234e))
* mext dev 이벤트 tap — 구독 · 전달 관측 (MYA-171) ([7176a0a](https://github.com/obov/mext/commit/7176a0a2b9c5563a0a2347e57b92bc1105d01b10))
* **mext:** 2025 initialize 응답에서 tasks 확장 선언 빼기 ([0ba1c7c](https://github.com/obov/mext/commit/0ba1c7c153a98920e627d36ab785cbcfa8c48578))
* **mext:** 2025 initialize 응답에서 tasks 확장 선언 빼기 (MYA-109) ([f568b7b](https://github.com/obov/mext/commit/f568b7bb68c0a56c8c86caf5a5c098c9eba0d9f0))
* **mext:** auth req 에 협상 정보 protocolVersion · clientCapabilities (자가 신고 값) ([85df154](https://github.com/obov/mext/commit/85df1546defa820e44a2d8066b29515940292cd7))
* **mext:** auth 요청에 협상 정보 (protocolVersion · clientCapabilities) ([1877def](https://github.com/obov/mext/commit/1877defa74710d407bed48821dab3d36263a2468))
* **mext:** cd23cc3 단계 2 종료 기록 (감독 프로세스 endpoint · 자식 IPC → 693d092) ([0ade2f4](https://github.com/obov/mext/commit/0ade2f47247bfc34c76da3d874687bb4ed71c1b1))
* **mext:** Cloudflare Workers 공식 지원 — handler.js 이식성 (MYA-321) ([c1a821d](https://github.com/obov/mext/commit/c1a821d73098a0a0669bb1419f1a80795a4b6c9b))
* **mext:** CommandContext.task — task 실행 중인 핸들러에 taskId (MYA-102) ([9f9843e](https://github.com/obov/mext/commit/9f9843e8b694e5a61b6df4a5c85e9b60c87e9b20))
* **mext:** CommandContext.task — task 실행 중인 핸들러에 taskId 를 준다 ([23030ad](https://github.com/obov/mext/commit/23030ade074c0afb7beccc23fb0f603da1c6e398))
* **mext:** config.auth 두 번째 인자 { app } (McpAuthContext) ([b946d3a](https://github.com/obov/mext/commit/b946d3a67050863c1650b9d05791b8d016cfaa2a))
* **mext:** config.auth 에 app 전달 (auth(req, { app })) ([f6106e0](https://github.com/obov/mext/commit/f6106e0c8bb4d9d52150a9cb726b20dd9bbfd2af))
* **mext:** config.auth 의 app 을 lazy 함수로 (app()) ([f6aa291](https://github.com/obov/mext/commit/f6aa2917ae330300f93dffb0f3a49813a84c3d70))
* **mext:** ctx.emit 에 이벤트 정의 객체 받기 — ctx.emit(todoCreated, …) (MYA-175) ([c4ccdbf](https://github.com/obov/mext/commit/c4ccdbf27557fba98b8f11181ef841e2e50cada1))
* **mext:** ctx.emit 에 이벤트 정의 객체 받기 (MYA-175) ([9675b1d](https://github.com/obov/mext/commit/9675b1d804d45c531a1b4358bb83762b23a3e50a))
* **mext:** ctx.emit(정의) 인라인 객체 선언 경로 고정 · 타입 엄격화 (MYA-175) ([19ede14](https://github.com/obov/mext/commit/19ede1408c639b2bcfeab06967b6d7d7a8c3d0b1))
* **mext:** ctx.publicUrl · auth resource · approval.url.page 두 번째 인자 (MYA-262) ([a7893e9](https://github.com/obov/mext/commit/a7893e93598d361261b2d7cf5c090295d32b3437))
* **mext:** ctx.publicUrl · auth resource · approval.url.page 두 번째 인자 (MYA-262) ([8ab6f17](https://github.com/obov/mext/commit/8ab6f1740cedc0dce6462e76705b16a05b32277b))
* **mext:** ctx.signal.reason = AbortReason (cancelled · shutdown · disconnected) ([3d58a1d](https://github.com/obov/mext/commit/3d58a1d1dafa5fa8b7f4801c31bcb091eb9223c6))
* **mext:** ctx.signal.reason = AbortReason (cancelled · shutdown · disconnected) (MYA-103) ([c30f226](https://github.com/obov/mext/commit/c30f22619d439ac2e0e69f5dd199d5c4fcdb8621))
* **mext:** ctx.task 사양 정의 단계 닫기 (plan 단계 1) ([2935591](https://github.com/obov/mext/commit/2935591ad5aa2181c48170f14be8c4b65015d8d0))
* **mext:** defineEvent · 명령어 events 배열 참조 · 이벤트 저장 경로와 저장 실패 기록 ([61b0647](https://github.com/obov/mext/commit/61b06475755c3de1987455af5ca6a6ac1c106b4f))
* **mext:** EventStore 행위 계약 · memoryEventStore · conformance suite (@obov/mext/testing) ([8422062](https://github.com/obov/mext/commit/842206270c8465786418b37d63f166c80a4613a9))
* **mext:** handler.js 가 manifest · 모듈 표를 정적으로 참조 (handlerJs, HANDLER_JS deprecated) ([a319dcc](https://github.com/obov/mext/commit/a319dcc4170bc0c2ca94e82fe809474e8c379d3b))
* **mext:** handler.js 모듈 표에 화면 HTML · 소스맵 텍스트 모듈 ([d3c8606](https://github.com/obov/mext/commit/d3c86064c229f11c6d2179e2caa4744aea4b2c5d))
* **mext:** MCP Events callback DNS 고정 연결 (검사한 주소로만 연결) ([b2f535d](https://github.com/obov/mext/commit/b2f535d4b1521cde413069d5a40f9a8115c67309))
* **mext:** MCP Events 관측 span · 문서 (보장 범위 · todo-app DX) ([7f7fbf9](https://github.com/obov/mext/commit/7f7fbf941b450a5be56cc94fca303e735f9a9ec8))
* **mext:** MCP Events 실험 events-wire (events/list · subscribe · unsubscribe · webhook 전달) ([7832883](https://github.com/obov/mext/commit/78328833491a946fa33d15d2eb91b94fbc73295c))
* **mext:** MCP Events 실험 T1 (events-wire · todo-app 이벤트) ([0c4555c](https://github.com/obov/mext/commit/0c4555c840324a90e97ca9e9bbeeb9ce72fdb68f))
* **mext:** MCP Events 어댑터 정식화 (events.mcp · EventStore 구독 · 구독권 · 수집 경로) ([db58951](https://github.com/obov/mext/commit/db58951e2cdfdb3e91f40d78b5191d0ef4a938d1))
* **mext:** MCP Events 전달 worker (fan-out · lease · 재검사 · 재시도 · fencing) ([fa0a531](https://github.com/obov/mext/commit/fa0a531c8599f47f63e5bcdab4be13f686360339))
* **mext:** MCP Events 정식화 (defineEvent · EventStore · 전달 worker · 요청 밖 발행) ([07de1ad](https://github.com/obov/mext/commit/07de1ad578b087cc5b3dc2f67709494cdc4b859e))
* **mext:** mext dev 이벤트 tap — 구독 · 전달 관측을 /__mext/dev/events 로 (MYA-171) ([693d092](https://github.com/obov/mext/commit/693d092c7189252520a8f5c5db98e9da403d61fa))
* **mext:** oauth.authorizationServerMetadata — RFC 8414 메타데이터 설정 · 검증 · route 충돌 (MYA-208) ([baf3eb1](https://github.com/obov/mext/commit/baf3eb11b5ed32750c267a03db637ba431b07999))
* **mext:** oauth.authorizationServerMetadata 설정 · RFC 8414 검증 · route 충돌 (MYA-208) ([acffa83](https://github.com/obov/mext/commit/acffa8324b39aab414ce74ae55cfebe4e63b0dff))
* **mext:** routes/.well-known/ → /.well-known/* route + mext 예약 경로 충돌 검사 (MYA-207) ([a76d3ee](https://github.com/obov/mext/commit/a76d3eef621b3673ff490980bb5c20a86039071d))
* **mext:** routes/.well-known/ → /.well-known/* route + 예약 경로 충돌 검사 (MYA-207) ([24374b0](https://github.com/obov/mext/commit/24374b0a2a6348890249acbdd183d7c6444a52fa))
* **mext:** server.publicUrl — 공개 URL · OAuth resource 결정 (MYA-261) ([07dae2e](https://github.com/obov/mext/commit/07dae2ec4dcd5126276ba641328ee0879aca523f))
* **mext:** server.publicUrl — 공개 URL · OAuth resource 결정 (MYA-261) ([86060e7](https://github.com/obov/mext/commit/86060e78e6ad8b942ba3486831e13b82b085c239))
* **mext:** server.publicUrl 검토 반영 — 시험 보강 · loopback 규칙 단일화 · resource 파싱 실패 비교 생략 (MYA-261) ([acaf532](https://github.com/obov/mext/commit/acaf532695cdc514c3159d19f0b34603d3962162))
* **mext:** Workers 에서 MCP Apps 화면 · feedback view 소스맵 (handler.js 모듈 표, MYA-355) ([9d39d5f](https://github.com/obov/mext/commit/9d39d5f66093924613d5656c8881add632ca0a86))
* **mext:** 런타임 경로의 import 시점 부작용 제거 · 설치 버전 상수 (Workers 이식성) ([930abbb](https://github.com/obov/mext/commit/930abbbbcf9e011fcf9cb3fe664f7404e2a4b060))
* **mext:** 요청 밖 발행 createPublisher(store) · publish (G11 멱등 · 저장 실패 reject) ([704096b](https://github.com/obov/mext/commit/704096b48193f2d0f8312625799fa200bf8864d2))
* **mext:** 이벤트 tap 검토 지적 — 취소 레코드 중복 제거 · 첫 시도 전 대기 건 · tap 불변 시험 (MYA-171) ([10bf6db](https://github.com/obov/mext/commit/10bf6db1c59329bd35816673971da65ec5d8e345))
* **mext:** 이벤트 tap 실제 dev 시험이 Bun 에서도 돌게 callback 스텁 보강 (MYA-171) ([d8ee77c](https://github.com/obov/mext/commit/d8ee77cfd003f982d07193b4132088beb0fef0ff))
* **mext:** 협상 정보 meta 키를 SDK 상수로 (PROTOCOL_VERSION_META_KEY · CLIENT_CAPABILITIES_META_KEY) ([dd1150a](https://github.com/obov/mext/commit/dd1150a007789e97dd772c599ce60f334ee483b7))
* **mext:** 화면 · 소스맵 로더가 handler.js 모듈 표를 먼저 읽는다 ([0a1bd94](https://github.com/obov/mext/commit/0a1bd945f5a083052811d628fd364c4168106983))
* **mext:** 화면 표 부분 · 소스맵 항목 없음 경계 단정 ([6f872cf](https://github.com/obov/mext/commit/6f872cfd99ccee593e6e17d710fc7b6ee872d039))


### Bug Fixes

* 2026 URL elicitation elicitationId 제거 · stdio 승인 표면 안내 ([ba563c9](https://github.com/obov/mext/commit/ba563c967bf6404d4b41804b1b65d4abe82ae428))
* 2026-07-28 URL 모드 elicitation 에서 elicitationId 를 빼기 ([1aaaaf0](https://github.com/obov/mext/commit/1aaaaf026bac30fb45ab311248c53ff86778df09))
* **inspector:** 3bb769a 단계 4 종료 기록 (보고 · 실제 데몬 연결 → 12664d1) ([f8aab44](https://github.com/obov/mext/commit/f8aab44a407cb68777b3a9d80b6b7215da9b9197))
* **inspector:** 84ed777 단계 4 종료 기록 (조사 · 설계 보고 → 3bb769a) ([cfa5223](https://github.com/obov/mext/commit/cfa52231674e3ffb3a4b81cc6448d830a930c17e))
* **mext:** 7b3ee3f 단계 2 종료 기록 (552f58f 로 옮겨져 구현됨) ([596e116](https://github.com/obov/mext/commit/596e116bf73db9b928317ba776d22fa23feba67e))

## [0.18.0](https://github.com/obov/mext/compare/v0.17.0...v0.18.0) (2026-12-05)


### Features

* **mext:** URL 승인 (approval.surfaces "url", 실험적) ([fe8c18e](https://github.com/obov/mext/commit/fe8c18ea93e73bd3024be791893ccfd03eb28040))
* **mext:** URL 승인 (approval.surfaces "url", 입력 · 주체 묶기 · 일회성 · 만료) ([c45702d](https://github.com/obov/mext/commit/c45702d23894b1b4dd814bd2832332fe71571aeb))
* **mext:** 별도 도구 (tool: "standalone", execute · split 의 hybrid 노출) ([6858aa5](https://github.com/obov/mext/commit/6858aa59c85d4a03486ac57f709ff3d3bbbed24c))
* **mext:** 별도 도구 (tool: "standalone", hybrid 노출) ([9115d62](https://github.com/obov/mext/commit/9115d62df52f9507af3fababafcc1b25f48f673a))
* **mext:** 이벤트 (ctx.emit · events.sink · webhookSink) ([99c95be](https://github.com/obov/mext/commit/99c95be1244cf722b600749168d63afbab153480))
* **mext:** 이벤트 (defineCommand events · ctx.emit · config.events.sink · webhookSink) ([870103e](https://github.com/obov/mext/commit/870103e18fcc81a6a612cdf460d0cca1713b4bf2))
* **mext:** 폴더 단위 정책 _policy.ts (scopes · expose · needsApproval 상속, 좁히기만) ([40b0f57](https://github.com/obov/mext/commit/40b0f57f0e32d62f7bad64d38f8d6b55997a68f6))
* URL 승인 증명 병합 ([#73](https://github.com/obov/mext/issues/73)) ([fe8c18e](https://github.com/obov/mext/commit/fe8c18ea93e73bd3024be791893ccfd03eb28040))
* 폴더 단위 정책 _policy.ts 병합 ([722a5b3](https://github.com/obov/mext/commit/722a5b389e652ca6184d79209d27fc717e1cfb1c))
* 폴더 단위 정책 _policy.ts 병합 ([#72](https://github.com/obov/mext/issues/72)) ([722a5b3](https://github.com/obov/mext/commit/722a5b389e652ca6184d79209d27fc717e1cfb1c))

## [0.17.0](https://github.com/obov/mext/compare/v0.16.0...v0.17.0) (2026-12-05)


### Features

* **extensions:** CI 에이전트 묶음 받기 안내 · mext test CI 설치 시험 ([a291ad4](https://github.com/obov/mext/commit/a291ad4bc10c49a25b95cf22bd1c9dcfb65e1fd8))
* **mext:** stdio stdin EOF 에서 진행 중 요청 응답 후 종료 (상한 5초 · 넘으면 exit 1) ([d4b141a](https://github.com/obov/mext/commit/d4b141a321175743b8555c32adbc9f0578637290))
* **mext:** 산출물별 버전 출처 (최상위 version · mcp.version · plugin.version 생략 시 package.json) ([cbc5c27](https://github.com/obov/mext/commit/cbc5c279a5b1dc3f8a5d23ed23fcb77ffec34962))
* 산출물별 버전 출처 · stdio EOF 에서 진행 중 요청 응답 후 종료 ([c71a868](https://github.com/obov/mext/commit/c71a8688278b71f48d8e80212db1c8fdc6976e92))

## [0.16.0](https://github.com/obov/mext/compare/v0.15.0...v0.16.0) (2026-12-04)


### Features

* **feedback:** feedback.send 내장 명령어 · 입력 형식 · 맥락 · sink ([9ec2f2d](https://github.com/obov/mext/commit/9ec2f2d7c68cc878dda664beec1743310513e8e2))
* **feedback:** render · route · 내장 sink · dev 기본 · approval ([0840786](https://github.com/obov/mext/commit/0840786b2b480ce2e65106a9eb52016a1488fa78))
* **feedback:** viewTransport · relay 로 화면 SDK envelope 중계 ([356e5fa](https://github.com/obov/mext/commit/356e5fa6e3e98949f94432d5b3701167e19ed90d))
* **feedback:** 실패 영수증 (feedback.ref) · 도구 설명 · instructions 안내 ([f52e469](https://github.com/obov/mext/commit/f52e4697aaf45376696dd8ec9c427b80deb8dd8b))
* **feedback:** 에이전트 개선 보고 · MCP Apps 화면 오류 ([652ea8d](https://github.com/obov/mext/commit/652ea8db4b0f9b6b66bd7abfda91aff6b40f167b))
* **feedback:** 예제 10 · README · CHANGELOG 에 개선 보고 · 화면 오류 ([fd4858f](https://github.com/obov/mext/commit/fd4858fa87f02710f8b1ced0694d92b54e033f63))
* **feedback:** 중복 합치기 (dedupe) · 보고 수 제한 (rateLimit, RATE_LIMITED) ([a76b647](https://github.com/obov/mext/commit/a76b6470e252b497c464ad44cf039a0c06716d8e))
* **feedback:** 화면 (MCP Apps) 오류 수집 · feedback.view · 서버 소스맵 해석 ([598f7b8](https://github.com/obov/mext/commit/598f7b8a01d57905f2f4fd955d7082baf500037c))


### Bug Fixes

* **ui-bundle:** 화면 번들이 node --conditions 를 따른다 ([fa54f54](https://github.com/obov/mext/commit/fa54f5450563b799ff5ffe3c0680016064cb0d77))
* **ui-bundle:** 화면 번들이 node --conditions 를 따른다 ([1d353f7](https://github.com/obov/mext/commit/1d353f7c755dc378f40eb5312bf3453bba801e53))

## [0.15.0](https://github.com/obov/mext/compare/v0.14.0...v0.15.0) (2026-12-02)


### Features

* **extensions:** ChatGPT 포털 실측 반영 (이용약관 URL 필수 · 스킬만 제출 중단 경고) ([ac66c76](https://github.com/obov/mext/commit/ac66c7642b280368c7e06e6fa5a6c6d7160e5054))
* **extensions:** portal 이용약관 URL 필수 · 스킬만 제출 중단 경고 · 제출 흐름 문구 ([3522225](https://github.com/obov/mext/commit/3522225c1ed53a48fff750e50388421f57354ac2))

## [0.14.0](https://github.com/obov/mext/compare/v0.13.0...v0.14.0) (2026-12-02)


### Features

* **extensions:** ChatGPT 제출 안내 문구 · 예제 12 scripts/ · 문서 ([026a024](https://github.com/obov/mext/commit/026a0244c40550a03790ac084fc35e6e811fd52a))
* **extensions:** Claude icon 을 .claude-plugin/icon.png 로 ([f17a60e](https://github.com/obov/mext/commit/f17a60ec7fd64172e1121e17d67818a0b918b40a))
* **extensions:** Claude 디렉터리 실측 반영 (icon 위치 · 제한 파일 경고 · target 별 제외 · ChatGPT 제출 안내) ([1c2a38a](https://github.com/obov/mext/commit/1c2a38a7b6a3a66b7bbfe553746aac36db65cca8))
* **extensions:** Claude 디렉터리 제한 파일 경고 · verifiedOrganization ([355a6d1](https://github.com/obov/mext/commit/355a6d158f6bfd4485554cb46ce7c8966ba5b10b))
* **extensions:** openai 통로 키 · mext test 의 통로 표시 ([495556c](https://github.com/obov/mext/commit/495556c6f72b232cf3aaa650f6672257d8018366))
* **extensions:** skills.targets 로 target 별 Skill 제외 ([a897ea2](https://github.com/obov/mext/commit/a897ea28a5bb1e0b6a005ee242b8c67127a5c6be))
* **extensions:** 문서화 전 plugin.json 키 통로 (manifestExtra · interfaceExtra) ([c2d2bf2](https://github.com/obov/mext/commit/c2d2bf2acb9eddda8700662bb4653903bbfb44c5))
* **extensions:** 통로 기능 manifestExtra · interfaceExtra 와 claude plugin.json 병합 ([a165c53](https://github.com/obov/mext/commit/a165c5382ebdde573341adf6bd113a10a32ecc06))

## [0.13.0](https://github.com/obov/mext/compare/v0.12.0...v0.13.0) (2026-12-02)


### Features

* **extensions:** --bundle portal 로 ChatGPT 공개 디렉터리 Skills only 제출 묶음 ([7b53e7d](https://github.com/obov/mext/commit/7b53e7d2c013732d37adf6249b5eeee4e7e0236c))
* **extensions:** plugin README · LICENSE · ChatGPT 공개 제출 묶음 (--bundle portal) ([91441f9](https://github.com/obov/mext/commit/91441f9de9b0b4822b4416e40bbe6b2333998984))
* **extensions:** plugin.readme · licenseFile (묶음 루트 README.md · LICENSE) ([3790df2](https://github.com/obov/mext/commit/3790df2d46446f43c0906db623f2ad5fa88a92f3))

## [0.12.0](https://github.com/obov/mext/compare/v0.11.0...v0.12.0) (2026-12-02)


### Features

* **extensions:** mext test --target 의 plugin 전용 프로젝트 (서버 단계 skip) ([49cb277](https://github.com/obov/mext/commit/49cb277114c5ce9b272cd698c86361887442de76))
* **extensions:** plugin 전용 프로젝트 · Skill 묶음 제외 ([990f5f6](https://github.com/obov/mext/commit/990f5f66c8b22403588152bdecce34cfdcdda6e3))
* **extensions:** plugin 전용 프로젝트 빌드 (commands/ 없이 --target 묶음만) ([1079bd7](https://github.com/obov/mext/commit/1079bd708573922e23b80830b91f5989469cdf61))
* **extensions:** Skill 묶음 제외 (기본 목록 · skills.exclude · 제외 참조 경고) ([54390eb](https://github.com/obov/mext/commit/54390eb04a3c37526193be6b180548a3e0ada5f7))

## [0.11.0](https://github.com/obov/mext/compare/v0.10.0...v0.11.0) (2026-12-02)


### Features

* **extensions:** mext build --target claude · all (Claude plugin 묶음 · 검사) ([3c56043](https://github.com/obov/mext/commit/3c5604374bae5e83729dbd00c090f9eaeff63fd7))
* **extensions:** mext build --target claude · all (Claude plugin 묶음) ([ab4a245](https://github.com/obov/mext/commit/ab4a2454834a037c623056565147bf81f67bf093))
* **extensions:** mext test --target claude · all ([03feef2](https://github.com/obov/mext/commit/03feef2fd7d0b4d5cf21d290cc56aa5e4556b121))

## [0.10.0](https://github.com/obov/mext/compare/v0.9.0...v0.10.0) (2026-12-01)


### Features

* **apps:** 시나리오 화면 단계 (ui) · Playwright 드라이버 ([e5147d5](https://github.com/obov/mext/commit/e5147d5a84c5ef019e19dd7b0c84c4b7ae71a132))
* **apps:** 시나리오 화면 단계 (ui) · UiDriver 계약 · 페이지 자동 모드 ([34c0d2c](https://github.com/obov/mext/commit/34c0d2c5fc5172e9d1d0ddf4a4532d2c630a8b85))
* **extensions:** 11-todo-app 설정 예시 (완료 숨김 · 정렬) ([6401e5f](https://github.com/obov/mext/commit/6401e5f476f308d1dc859fd6585a93a018020542))
* **extensions:** mext inspect ui Settings 탭 (ChatGPT plugin 설정 화면 모의) ([2218e24](https://github.com/obov/mext/commit/2218e24898ba54c43671466d20363c2777af4205))
* **extensions:** mext test --baseline (기준 결과 비교) ([65592f2](https://github.com/obov/mext/commit/65592f29dea06d5e9ffe09fdbe20ddffaba5b0ce))
* **extensions:** mext test --baseline 기준 결과 비교 ([78d2e8b](https://github.com/obov/mext/commit/78d2e8b6f8ad2a9fc9bc4002a763330c2a5c5739))
* **extensions:** mext test --target openai settings 점검 · 왕복 ([5ae4b90](https://github.com/obov/mext/commit/5ae4b90fff626f003800e1afde7bbb214fef8e51))
* **extensions:** structured settings (com.openai/settings) ([211dfb9](https://github.com/obov/mext/commit/211dfb9f7e09d802250754205271651fcba0270b))
* **extensions:** structured settings 선언 · 서버 도구 · state 저장 ([38bb729](https://github.com/obov/mext/commit/38bb72903e552ebdc0c92bd3414134daf55dfcf9))

## [0.9.0](https://github.com/obov/mext/compare/v0.8.0...v0.9.0) (2026-12-01)


### Features

* **apps:** entrypoints (global · thread, ChatGPT 사이드바 · 대화 탭) ([5a01c6f](https://github.com/obov/mext/commit/5a01c6ff3fa1d7c75037d93d40c60de74ee87126))
* **apps:** entrypoints = 기능 com.openai/entrypoints, draft 키 _meta.ui.entrypoints 출력 중단 ([3371c90](https://github.com/obov/mext/commit/3371c90aa35eb965e487a76986e4a711aa49b232))
* **apps:** file entrypoint (파일 확장자 처리) 선언 · 출력 · FileInput 판정 ([3c15dda](https://github.com/obov/mext/commit/3c15dda6543e772f648d7fc8726e14c1eaadef26))
* **apps:** inspector Apps 패널 · sandbox · 화면 생명주기 ([b83b563](https://github.com/obov/mext/commit/b83b563a2d47b7221dc5452d03e5915ece914697))
* **apps:** inspector Apps 패널 · sandbox · 화면 생명주기 (mext inspect ui) ([b83b554](https://github.com/obov/mext/commit/b83b5547e97dd2d4e3d8c6349b34b25c78c72a59))
* **apps:** inspector CSP 점검 · 위반 표시 · 선언된 permissions 만 allow ([59ca915](https://github.com/obov/mext/commit/59ca915aea2299828be4dd37751031992d4bc3e4))
* **apps:** inspector CSP 점검 · 위반 표시 (단계 4) ([897abee](https://github.com/obov/mext/commit/897abee58c457bd9216ed962b970a3957e0ef826))
* **apps:** inspector 프로필별 화면 미리보기 ([3df691b](https://github.com/obov/mext/commit/3df691bd611dd54efc6ac7ed4c4f2da96ab56b89))
* **apps:** inspector 프로필별 화면 미리보기 (단계 5) ([8685c3b](https://github.com/obov/mext/commit/8685c3bc41760eebb8d30e131142077130feea01))
* **apps:** inspector 호스트 환경 전환 · Apps 미지원 비교 ([0bf6410](https://github.com/obov/mext/commit/0bf6410a600ec0076f28024acade43b5e8b32ae0))
* **apps:** inspector 호스트 환경 전환 · Apps 미지원 비교 · 타입 client capability 옵션 ([5919f02](https://github.com/obov/mext/commit/5919f024a6568bb18327d6685086a83dc452b27a))
* **apps:** inspector 화면발 tools/call 중계 · visibility 거부 · 감사 연결 ([c0e176e](https://github.com/obov/mext/commit/c0e176e425b849774a1f50973194e42ebb99fb14))
* **apps:** inspector 화면발 tools/call 중계 · visibility 거부 · 감사 연결 (단계 3) ([49b8788](https://github.com/obov/mext/commit/49b878849fb970d802fa0c7c8f6a2e552ba65104))
* **apps:** MCP Apps 단계 2 화면 번들 ([7383102](https://github.com/obov/mext/commit/738310243cb08f1ecdacfc013c48d68cb882c0e5))
* **apps:** MCP Apps 단계 3 UI 자원 ([2f929b6](https://github.com/obov/mext/commit/2f929b665ada61f90d09d522377c5f74e8810d93))
* **apps:** MCP Apps 단계 4 도구 연결 · 확장 협상 ([57c1eec](https://github.com/obov/mext/commit/57c1eec9c52823a9bbf1ef46235958e75e811f14))
* **apps:** MCP Apps 단계 6 mext inspect app ([280d0f5](https://github.com/obov/mext/commit/280d0f52b70412407ee9c104e983abbd9b6689c0))
* **apps:** mext inspect app (화면 명령어 CLI 점검, 브라우저 없음) ([9f8aea4](https://github.com/obov/mext/commit/9f8aea41c00eeb76f6354125df561018eded3d74))
* **apps:** ui.entrypoints (global · thread) → 도구 _meta.ui.entrypoints · _meta["openai/ui"] · inspect app 점검 ([3a3fc3f](https://github.com/obov/mext/commit/3a3fc3fab22ed255ae76d223fcf717b1fff8a82e))
* **apps:** 도구 연결 (ui 명령어 도구 · _meta.ui · help 제외) · 확장 협상 (선언 · 클라이언트 판정) ([4e4c81a](https://github.com/obov/mext/commit/4e4c81a7c6051f8c1374b530c3ca525f2215977b))
* **apps:** 11-todo-app file entrypoint (todos.import) · 표시 방식 · onboarding Skill ([6e35f4e](https://github.com/obov/mext/commit/6e35f4e956fe735751ca8140d8b008378c9e2cde))
* **extensions:** com.openai/displayModes (UI 자원 표시 방식) · emit resourceMeta ([d7435d1](https://github.com/obov/mext/commit/d7435d1f0125026d4f2284140b09f33f291bb170))
* **extensions:** com.openai/onboardingSkill (설치 뒤 Setup Skill) ([12b24fa](https://github.com/obov/mext/commit/12b24fa32640c3480f5c0da2c8b7c0d0ecd6ce3c))
* **extensions:** inspector Host 탭 deep link · file entrypoint 모의 열기 · UI 자원 기능 checks ([22cad14](https://github.com/obov/mext/commit/22cad146aac525fc8ab0d40a93380871e825c27f))
* **extensions:** mext build --target openai (Agent Plugins 묶음 · T1 검사 · Skill 검사) ([cbe14bd](https://github.com/obov/mext/commit/cbe14bdc84285a94a6b8886babe40d983dc30c6a))
* **extensions:** mext test --target openai (산출물 · 서버 점검 · 모의 호스트 · codex · 수동 체크리스트) ([ed54cc8](https://github.com/obov/mext/commit/ed54cc85c1a8d87b389a036c23e0273213f62ac9))
* **extensions:** 기능 카탈로그 · openai target (plugin 묶음 · mext test · file entrypoint · inspector) ([cf7ac0d](https://github.com/obov/mext/commit/cf7ac0de607642aa59b72a4774462286d7333035))
* **extensions:** 기능 카탈로그 골격 · 명령어 extensions · plugin · features 설정 ([13f231d](https://github.com/obov/mext/commit/13f231dd508e8d3360e5311f431def9923f5a532))
* **extensions:** 11-todo-app 화면 Fullscreen 버튼 제거 · 묶음 2종 절차 ([d478dd0](https://github.com/obov/mext/commit/d478dd0f6282c9f4a10d0878e0065400124656e6))
* **extensions:** entrypoint 표시 판정 (title · icons 필수) · --target openai 오류 · build · dev 경고 ([18dc0d7](https://github.com/obov/mext/commit/18dc0d78c8ece3774ac43fc9e89d853fed6ea9b7))
* **extensions:** mext build --bundle upload · local · --archive, 앱 ID plugin_ 접두 정리, mcp.json 키 고정 ([1a4a075](https://github.com/obov/mext/commit/1a4a075066dc31a53b3a829ad791e5707734d7b5))
* **extensions:** mext test entrypoint 표시 점검 (실서버 title · icons · serverInfo.icons) · 체크리스트 실제 값 ([c9c2d38](https://github.com/obov/mext/commit/c9c2d38e2668a1edd667bd01a869d4cfe9ef2261))
* **extensions:** 아이콘 theme 의존 · 대비 안내, 로고 파일 규칙 · 로고 없음 경고, 예제 타일형 아이콘 · 로고 ([7770e56](https://github.com/obov/mext/commit/7770e5647aa295ad353a6c754a6fab15dbaf10ec))
* **mext:** app 시작 · 종료 hook (onStart · onClose) ([99060e8](https://github.com/obov/mext/commit/99060e8f11b4007011b2ef1a5e19b5c4eb6ff487))
* **mext:** app 시작 · 종료 hook (onStart · onClose) ([c30a8e4](https://github.com/obov/mext/commit/c30a8e463081dc425bc29af53ba598e94d7ad232))
* **mext:** server.allowedOrigins · allowedHosts 함수 형태 (요청마다 판정) ([372c498](https://github.com/obov/mext/commit/372c498f386f5a0a22312bad3a3e472f5779a2a7))
* **mext:** server.allowedOrigins · allowedHosts 함수 형태 (요청마다 판정) ([6a00112](https://github.com/obov/mext/commit/6a0011221d1859e71377b16cca6571f33abda011))
* **mext:** 코드로 CLI 조립 (runLocalCommand · LocalRunSource · saveContent 공개) ([58258fa](https://github.com/obov/mext/commit/58258fa1f965e5deb13150f5ac3f92ca8ea41033))
* **mext:** 코드로 CLI 조립 (runLocalCommand · LocalRunSource · saveContent 공개) ([05ebf16](https://github.com/obov/mext/commit/05ebf1642f90bfbb8e76515bf0dca0ab8b0ad538))
* **mext:** 명령어 title · icons, 서버 mcp.icons (도구 title · icons · serverInfo.icons) ([529ad31](https://github.com/obov/mext/commit/529ad3109bcf3b3a26af7a15bdad4d972bf75c30))

### Bug Fixes

* **apps:** UI 자원 _meta.ui.permissions 를 사양 모양 { &lt;이름&gt;: {} } 로 ([f6c546e](https://github.com/obov/mext/commit/f6c546e53db9409ca0adff3a24bd23a4f378b973))
* **apps:** UI 자원 _meta.ui.permissions 사양 모양 ([80e9650](https://github.com/obov/mext/commit/80e965070974300377b0b523066769bce9f65dd8))

## [0.8.0](https://github.com/obov/mext/compare/v0.7.2...v0.8.0) (2026-11-12)


### Features

* **apps:** defineCommand ui 필드 · INVALID_UI 빌드 검사 · manifest commands[].ui · 승인 빌드 경고 ([d44b236](https://github.com/obov/mext/commit/d44b23617f8af99aa3551df99813f5fdcb76db77))
* **apps:** 단계 1 ui 필드 · INVALID_UI · manifest ui + 인스펙터 plan ([f461b08](https://github.com/obov/mext/commit/f461b085e664dc1de1d766e0c17d79dc0e83304b))
* **http:** API 버전 상태 헤더 · retired 410 · 변환 파일 (defineVersion) · up · down 체인 ([2adc9c2](https://github.com/obov/mext/commit/2adc9c2bae97a883dd598e5ac9ca563925b8bcfe))
* **http:** HTTP API 단계 6 — mext api snapshot · diff · check · bump · deprecated 표시 ([c4dcb42](https://github.com/obov/mext/commit/c4dcb428024b252ab9409125fdfc0881aaafc912))
* **http:** HTTP API 단계 7 · 루트 메타 · /health · release 주입 ([55a0424](https://github.com/obov/mext/commit/55a0424d2ee741d877f350831a9d3dbe52278a3c))
* **http:** HTTP API 단계 8a · 버전별 타입 · 클라이언트 검사용 스키마 생성 ([b3ba42c](https://github.com/obov/mext/commit/b3ba42c497a090d3006c6c366a4605dbdbabfc89))
* **http:** HTTP API 어댑터 · 상태 표 · Origin · CSRF · 428 승인 · 입력 요청 · SSE · 감사 apiVersion ([d0db75f](https://github.com/obov/mext/commit/d0db75f237eb4a8df7091193e32bbd1db5987578))
* **http:** HTTP 모드 fetch 실패 = CallError REMOTE_ERROR (TypeError 로 나가던 문제) ([ed3d63a](https://github.com/obov/mext/commit/ed3d63a4af6323d449ce1e0b59971c7e790628d7))
* **http:** mext api snapshot · diff · check · bump · deprecated 의 MCP · CLI 표시 ([eb02c9c](https://github.com/obov/mext/commit/eb02c9c5f67021022b185397f814cbc1df2256e0))
* **http:** OpenAPI 3.1 문서 · Mext-Contract · Scalar docs · mext openapi ([fa71b43](https://github.com/obov/mext/commit/fa71b430a847839190f54c4768bcebf039364470))
* **http:** UI 코어 @obov/mext/action · @obov/mext/react (단계 9) ([59d0f62](https://github.com/obov/mext/commit/59d0f62392f37f8605f84e0a686c77299fe11a88))
* **http:** UI 코어 @obov/mext/action (createAction) · @obov/mext/react (useAction) ([ba48b05](https://github.com/obov/mext/commit/ba48b0531b226176099a5c4a3e874cd6da867885))
* **http:** 루트 메타 (/.well-known/mext · GET /) · /health · release 주입 ([839b3d2](https://github.com/obov/mext/commit/839b3d2d2c9647acb6bed45e9a9152523790c53d))
* **http:** 버전별 타입 (CommandsByVersion · VersionTypes) · 클라이언트 검사용 스키마 생성 ([8f8261b](https://github.com/obov/mext/commit/8f8261bd613ac0d536e93ef7624ef85d9d2ef2f1))
* **http:** 타입 client HTTP 모드 · 런타임 검사 (단계 8b) ([3f632a5](https://github.com/obov/mext/commit/3f632a5669978cc706f24310312c299378860de4))
* **http:** 타입 client HTTP 모드 · 런타임 입력 · 출력 검사 · 불일치 경고 ([2671efc](https://github.com/obov/mext/commit/2671efc5be22465698c4b54ff18b862cfe837615))

## [0.7.2](https://github.com/obov/mext/compare/v0.7.1...v0.7.2) (2026-11-12)


### Bug Fixes

* 조기 거부 뒤 읽지 않은 요청 본문 때문에 keep-alive 연결이 멈추는 문제 (node:http 어댑터) ([f6095b1](https://github.com/obov/mext/commit/f6095b19449438e5d4fc8e4bee3f80c4103aca39))

## [0.7.1](https://github.com/obov/mext/compare/v0.7.0...v0.7.1) (2026-11-12)


### Bug Fixes

* Node 22 에서 조기 거부 (413 · 403) 뒤 요청 본문이 도착하면 서버 프로세스가 죽는 문제 ([760620c](https://github.com/obov/mext/commit/760620cbb47fd5465507ba7868cd6da86b931207))

## [0.7.0](https://github.com/obov/mext/compare/v0.6.0...v0.7.0) (2026-11-12)


### Features

* **client:** client.subscribe — 자원 갱신 알림 구독 (subscriptions/listen) ([53537d6](https://github.com/obov/mext/commit/53537d67cd63a5fc6a8549916811ed461786ef25))
* **mext:** CLI 입력 z.unknown · z.any = JSON 문자열 플래그 ([be4db12](https://github.com/obov/mext/commit/be4db1233950d1ee4d62dd54b75a85f3604491b1))
* **mext:** Host 검사 (server.allowedHosts · DNS rebinding 방어) ([0494e35](https://github.com/obov/mext/commit/0494e35f3c0cd864b523c0a9f4e2ee1d5079f3be))
* **mext:** mext serve (빌드 없이 소스로 운영 서버 · 감시 없음) ([1885d49](https://github.com/obov/mext/commit/1885d49cbe1d52e2c6356958ec675e16ab129de7))
* **mext:** route 기본값 설정 (routes: { auth · origin · maxBodyBytes }) · 빌드 표시 ([b5133ed](https://github.com/obov/mext/commit/b5133ed9f7faeb06a37a1f20b02db01745511605))
* **mext:** route 단위 선택 인증 · Origin 검사 (export auth · origin) ([7dbead2](https://github.com/obov/mext/commit/7dbead23b5a587a964f6f7ffbdffab1394224a49))
* **mext:** 명령어 결과 콘텐츠 (image · audio · resourceLink · withContent) ([f2f7f4a](https://github.com/obov/mext/commit/f2f7f4a820070b8e5590d9e7d87a219ca162018f))
* **mext:** 본문 상한 설정 (server.maxBodyBytes · route export maxBodyBytes) ([6f63651](https://github.com/obov/mext/commit/6f636515c9ff19db5b63a5dcb4681deafdd72341))

## [0.6.0](https://github.com/obov/mext/compare/v0.5.0...v0.6.0) (2026-11-12)


### Features

* **client:** createClient — 목록 · 스키마 · 호출 (세 노출 방식) · 진행률 · 취소 · task · 입력 요청 · CallError ([a116f98](https://github.com/obov/mext/commit/a116f9844a7b8f203b284dfe52501efe017cc43f))
* **client:** 명령어 타입 생성 (mext types · mext.config.ts types · mext dev · mext build) ([20f131a](https://github.com/obov/mext/commit/20f131a5cc4364028a2ec8ccd6054856e1227df4))
* **client:** 원격 호출 코드를 브라우저에서 쓸 수 있게 (VERSION 상수 분리 · callTool 의 요청 _meta) ([6edb4a0](https://github.com/obov/mext/commit/6edb4a0dfaecfa74534f476f6fe69007fac0acca))
* **inspector:** Happy 봇 plugin (별도 패키지) · 웹 UI 의 agent 단계 · mext inspect mcp-config ([1265c22](https://github.com/obov/mext/commit/1265c22d1e621ae65471a61fc344fff37ca144a5))
* **inspector:** mext inspect CLI · 호출자 프로필 · 시나리오 ([81a401b](https://github.com/obov/mext/commit/81a401b80f6c0a193b4c9e0d68037af9b0bed20c))
* **inspector:** 에이전트 plugin 계약 (AgentClient) · 시나리오 agent 단계 · expect.audit · run --agent ([f5b0802](https://github.com/obov/mext/commit/f5b0802ac46519420a41ece30bd87459746d292c))
* **inspector:** 웹 UI (mext inspect ui) · 감사 이벤트 수신 · 호출과 이벤트 잇기 (trace ID) ([d1ad643](https://github.com/obov/mext/commit/d1ad6437edfc43e883c86c9ac0a81874a8072bf7))
* **mext:** audit.includeHidden (숨긴 명령어 호출 시도 = outcome hidden, 응답 불변) ([937495e](https://github.com/obov/mext/commit/937495e99c3f0d1f6f5187778a37f2322d4e90aa))
* **mext:** authorize 가드는 true 만 통과 (undefined · 반환 없음 = PERMISSION_DENIED) ([eab4ba3](https://github.com/obov/mext/commit/eab4ba33a197b17882bed6a5944df91e4d397bf6))
* **mext:** MCP 호출의 감사 이벤트에 요청 traceparent 의 traceId (instrumentation 설정이 없어도) ([bbb7628](https://github.com/obov/mext/commit/bbb7628608ae06f6d3fe55e344e1d6b32ac23eb7))
* **mext:** mext dev 감사 tap (dev 전용 endpoint /__mext/dev/audit · lock 의 auditToken) ([d5037c4](https://github.com/obov/mext/commit/d5037c4e41545a6f6d37aa292417ca0158b567fe))
* **mext:** server.allowedOrigins 의 "loopback" 항목 · 브라우저 확장 출처 정확히 일치 ([87d9f0a](https://github.com/obov/mext/commit/87d9f0a4e53c9878513b5c9d41d5804287e01a51))
* **mext:** 감사 sink (config.audit · 명령어 audit) · invoke 경계의 AuditEvent ([0a33d1f](https://github.com/obov/mext/commit/0a33d1f6dfdce62bbc1d052c0950c35eb5918f2c))
* **mext:** 승인 needsApproval (표면별 확인 방식 ask · client, 요청 _meta 확인 표시, APPROVAL_REQUIRED) ([e461d8f](https://github.com/obov/mext/commit/e461d8ff1ddb534f2963f90588f11a6eaf86b0c8))
* **mext:** 실행 가드 authorize (입력 검증 뒤 · 확인 전, 거부 = PERMISSION_DENIED reason authorize) ([f06c7d5](https://github.com/obov/mext/commit/f06c7d5ba04057b7f90dcbc03887a2567c9ad49f))
* **mext:** 원격 CLI 의 승인 (--yes = 확인 표시, APPROVAL_REQUIRED 프롬프트 · exit 77, 조건부 승인 help) ([a820e0e](https://github.com/obov/mext/commit/a820e0e0c0ba991abf582780f280117caa18ebe6))
* **mext:** 표면별 노출 expose (호출자 표면 기준 Registry 보기 · 숨김 = 없는 명령어) ([e414445](https://github.com/obov/mext/commit/e4144458309f8ee16a386fda27570f23791d0242))
* **mext:** 호출자 맥락 ctx.caller · auth 인자 (headers · surface · client) · localPrincipal 함수 인자 ([ada8539](https://github.com/obov/mext/commit/ada85396543151889f8e2e2597026d27bdded71c))
