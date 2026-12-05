# Changelog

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
