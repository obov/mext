# Changelog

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
