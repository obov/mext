# 변경 기록

`@obov/mext` 릴리스별 변경. 사양 원본: [specs/mext.md](specs/mext.md) · [specs/client.md](specs/client.md) · [specs/inspector.md](specs/inspector.md). 0.5.0 이전 = git log.
이 파일 = 사람이 정리한 요약 (여러 버전을 한 절로 묶기도 한다). 버전별 · 커밋 단위 기록 = [packages/mext/CHANGELOG.md](packages/mext/CHANGELOG.md)
(release-please 가 Release PR 에서 생성, 0.6.0 이후 모든 버전). English: per-version notes are in packages/mext/CHANGELOG.md.

## 미릴리스

### 추가

```text
oauth.authorizationServerMetadata  앱 인가 서버의 RFC 8414 메타데이터를 설정 한 곳에 선언 (정적 객체, snake_case). mext 가 형식을 검증 (issuer · 엔드포인트 URL · response_types_supported ·
             code_challenge_methods_supported S256 · https / loopback http) 하고 /.well-known/oauth-authorization-server[/issuer 경로] 로 GET · HEAD 응답 (기존 보호 자원 메타와 같은 순서 · Host 검사).
             설정 + 같은 경로 route (routes/.well-known/, 동적 포함) = 빌드 오류 ROUTE_CONFLICT. 설정 없음 = 지금 동작 그대로. 사양: specs/mext.md §6 OAuth · §12.4
```

```text
routes/.well-known/  routes/ 루트 바로 아래 .well-known 폴더 = /.well-known/* route (인가 서버 메타데이터 · openid-configuration 등을 같은 서버에서). 다른 `.` 접두 폴더 · 하위 .well-known = 그대로 무시.
             mext 예약 경로 (/mcp · /.well-known/oauth-protected-resource* · /.well-known/mext) 와 겹치는 route (동적 [name] 포함) = 빌드 오류 ROUTE_CONFLICT (+ 해결 안내).
             기존 routes/well-known/ (점 없음) = 그대로. 사양: specs/mext.md §12.4
```

```text
mext build --target registry   .mext/targets/registry/server.json = 공식 MCP Registry 등록 형식 (스키마 2025-12-11), plugin 메타데이터만으로 (새 입력 없음).
             이름 = io.github.<owner>/<plugin.name> (plugin.repository 가 GitHub) 또는 <거꾸로 homepage 도메인>/<plugin.name>. remotes = plugin.mcp.url
             필수 메타데이터 (namespace 근거 · description 100자 이하 · version · mcp.url) 가 없으면 INVALID_PLUGIN. --target all 에는 들지 않는다
mext test --target registry  산출물 검사 (서버 접속 없음) · 수동 체크리스트. 게시 (mcp-publisher) 는 하지 않는다. 사양: specs/extensions.md §5.5 · §6.2
mext test events 단계  --target openai · all 단계 5 (수동 체크리스트 = 6). events.mcp 를 실호스트 없이 점검: 서버를 프로세스 안에서 + 가상 callback 호스트,
             두 프로필 구독 (challenge) → 이벤트 선언 명령어의 첫 examples 실행 → 서명 검증 수신 · 다른 프로필 미수신 (canReceive 격리).
             --events-as <a>,<b>. events.mcp 없음 · --url · MEXT_URL · 토큰 없음 = skip. --baseline: 기준에 없는 단계가 skip = 차이 아님.
             사양: specs/extensions.md §6 events 단계
```

```text
ctx.emit(정의, payload)  defineEvent 결과를 그대로 넘겨 낸다: ctx.emit(todoCreated, { … }) = ctx.emit("todo.created", { … }) (이름 중복 입력 · 오타 없음, payload 타입 = 정의의 payload).
             명령어 events 에 선언하지 않은 정의 (이름만 같은 다른 정의 포함) = TypeError · 타입 오류. 이름 형태는 그대로. 사양: specs/mext.md §11.2 · §11.3
```

```text
examples/13-events  MCP Events 운영형 예제 (orders): 서버 · CLI (mext run) · 배치 (createPublisher) 가 같은 SQLite 파일을 쓰는 공유 durable store (참조 구현, 공식 패키지 아님) ·
             ctx.emit(정의) · 구독 인자 필터 · 수신권 (canReceive) · 외부 표현 · 재시작 뒤 미전달 이벤트 전달 · mext test --target openai events 단계. 사양: specs/mext.md §8 · §11.3
```

### 수정

```text
URL 승인 (2026-07-28)  MRTR · task 의 url 입력 요청에서 elicitationId 를 뺀다 (2026-07-28 에서 제거된 필드). 2025-11-25 의 -32042 는 그대로
```

## 0.18.0 — 2026-12-05

### 추가

```text
폴더 정책             commands/<폴더>/_policy.ts = export default definePolicy({ scopes?, expose?, needsApproval? }) (specs/mext.md §4).
                      그 폴더 아래 모든 명령어 (index.ts · 하위 폴더 포함, 루트 정책은 내장 feedback 명령어도) 에 적용. 합치기 = 좁히기만:
                      scopes 합집합 · expose 표면마다 AND · 승인 = 어느 단계든 true 면 항상, 조건식은 루트부터 OR (명령어 false 로 못 풂).
                      invoke · help · manifest (commands[].policies) · tools: "command" _meta · 고객 CLI · OpenAPI 가 합친 값.
                      mext build 표 Policy 열 (정책이 있을 때만) · mext dev 감시 대상. export definePolicy · isPolicy · applyPolicies
URL 승인 (실험적)     approval.surfaces 값 "url" + approval.url { page, requestTtlMs?, grantTtlMs?, allowAgent? } (specs/mext.md §4 URL 승인).
                      승인 = 도입 프로젝트 승인 페이지 (route ctx.approvals: read · grant(id, { principalId }) · deny). 명령어 · 검증된 입력 ·
                      주체에 묶인 일회성 grant (store.take 로 소비), 요청 10분 · 승인 5분 만료. 클라이언트 = MCP URL 모드 elicitation
                      (2025-11-25 = UrlElicitationRequiredError -32042, 2026-07-28 url 미선언 = INPUT_UNAVAILABLE + url). agent 행위자 =
                      allowAgent: true 일 때만 (승인 페이지 passkey 권장). 감사 approval.approvalId · approver. MextStore.take? (선택,
                      memoryState 구현). 예제 07 rollback · routes/approve/[id]
별도 도구 (hybrid)    defineCommand tool: "standalone" (specs/mext.md §12.2 별도 도구): tools execute · split 에서도 그 명령어만 명령어별 도구
                      (이름 = ID, inputSchema · outputSchema · annotations · title · icons) 로 노출. dispatcher (execute · query · mutate) 로 부르면
                      UNKNOWN_COMMAND (details.tool = 부를 도구, 감사 없음), dispatcher 설명 · annotations 에서 빠진다. help 의 tool = 명령어 ID
                      "(separate tool)". manifest standalone: true (그 명령어만 manifestHash 변화). 원격 CLI · 타입 client 가 그 도구로 부른다.
                      HTTP 의 숨긴 별도 도구 호출 = includeHidden 기록. tools: "command" 에는 효과 없음
이벤트 (webhook)      defineCommand events: { "<이름>": Zod } + ctx.emit(name, payload) (specs/mext.md §11.2). 미선언 이름 · 스키마 불일치 =
                      TypeError (EXECUTION_ERROR). 성공한 호출만 mext.config.ts events.sink 로 emit 순서대로 응답 전에 전달 (task = 성공 종료 시
                      + taskId). 실패 · output 검증 실패 · 취소 · MRTR 입력 대기 라운드 = 버림. 이벤트 = { id, name, payload, command, at,
                      surface, transport, actor, client, principal, traceId, taskId, apiVersion }. sink 예외 = 응답 불변 · onerror (기본 stderr).
                      manifest commands[].events = JSON Schema (manifestHash 입력 아님). webhookSink({ url, secret }) = Standard Webhooks 서명
                      JSON POST (secret whsec_ 24–64 바이트, https · 루프백 http, 2xx 아님 · 리디렉션 = 예외). 재시도 · 영속 = core 밖
```

### 바뀜

```text
approval 설정 오류    approval.surfaces 값 오류 문구 = must be "ask", "client" or "url". "url" 표면 = approval.url · state.store.take 없으면 설정 오류
_policy.ts 파일명     commands/ 아래 _policy.ts 는 명령어 정책으로 읽는다. default export 가 definePolicy 아님 · 모르는 키 · 형식 오류 =
                      빌드 오류 INVALID_POLICY (mext dev = 로드 오류), import 실패 = LOAD_FAILED. _ 폴더 안의 _policy.ts 는 무시
```

## 0.17.0 — 2026-12-05

### 추가

```text
mext test CI 설치      --target claude · all 단계 4 "CI install" (specs/extensions.md §6.1): 임시 HOME 에서 claude plugin marketplace add →
                      install (claude-code-action 순서) · gh skill install --from-local (gh-aw, gh ≥ 2.90). 없으면 info, --no-install = skip.
                      수동 체크리스트에 CI 버전 고정 안내. CI 에서 묶음 받기 = specs/extensions.md §5.4 · 예제 12 README
버전 설정             최상위 version · mcp.version (specs/mext.md §10 버전). 우선순위 = 산출물별 (cli · mcp · plugin) > version >
                      package.json version. 서로 달라도 경고 없음. mext build 출력에 "MCP server: <name>@<version>" 줄
```

### 바뀜

```text
mext test 단계        --target claude 의 수동 체크리스트 = 단계 5 (이전 4). --json 기준 파일 = 단계 install 추가 차이 1번 (다시 저장)
serverInfo.version    기본 = 도입 프로젝트 package.json version (이전 = mext 버전). package.json version 도 없으면 이전과 같다.
                      mext start 는 빌드 때 값 (manifest projectVersion), 이전 빌드 = 다시 빌드해야 바뀐다
plugin.version 생략   version · package.json version 이 있으면 plugin.json 에 그 값 (이전 = version 없음)
stdio stdin EOF       진행 중 요청이 응답을 쓴 뒤 종료 (이전 = 응답 없이 abort, exit 0). 5초 안에 안 끝나면 abort · stderr 1줄 ·
                      exit 1. 파이프로 한 번 호출 (printf … | <bin> mcp serve) 이 응답을 받는다. cancelled · SIGINT · SIGTERM = 즉시 (이전과 같음)
```

## 0.16.0 — 2026-12-05

### 추가

```text
feedback              개선 보고 (specs/feedback.md). 설정 feedback = 내장 명령어 feedback.send (structured · free · Zod 입력, 맥락 자동),
                      실패 결과의 feedback.ref (서명 영수증) · 도구 설명 · instructions 힌트, approval (MRTR), dedupe · rateLimit.
                      mext dev 의 feedback: true = .mext/dev/feedback.jsonl. @obov/mext/feedback = route · email · mailto ·
                      githubIssue · githubIssueLink · webhook · jsonl · relay · render
화면 오류              feedback.view (MCP Apps). 설정 view = 화면에 조기 포착기 + 서버 소스맵 (.mext/ui/<명령어>.html.map, frames 해석).
                      @obov/mext/ui = installFeedback · reportViewError · reportProblem · viewTransport (Sentry 등 envelope 을
                      호스트 경유로, CSP connectDomains 불필요)
RATE_LIMITED          오류 코드 (HTTP 429 + Retry-After). details { command, retry_after_ms }
예제 10               feedback (route → jsonl) · installFeedback
```

### 바뀜

```text
RATE_LIMITED 예약     예약 오류 코드에 추가. 핸들러의 new CommandError("RATE_LIMITED") = 예외 (다른 코드 이름으로 바꾼다)
화면 번들 조건         저장소 원본 실행의 node --conditions (예 src) 를 화면 번들 (rolldown) 에도 쓴다
```

## 0.15.0 — 2026-12-02

### 추가

```text
portal 실측 경고      --bundle portal 빌드 · mext test openai 체크리스트 = "OpenAI is not accepting skills-only submissions (observed
                      2026-12-02)" 경고 (오류 아님, 재개가 실측되면 지운다). specs/extensions.md §5 스킬만 제출 중단
```

### 바뀜

```text
portal 이용약관 URL   --bundle portal = interface.termsOfServiceURL 필수 (없음 = INVALID_PLUGIN). 포털 실측 blocking
                      "Terms of service URL is required." (문서는 skills-only 선택이라 적는다). 기본 · upload 묶음 = 그대로
portal 안내           build 출력 "Submit: https://platform.openai.com/plugins > Upload new or existing plugin > Submit for review
                      (requires individual or business verification; a draft takes a new ZIP with Upload new version)"
예제 12               termsOfServiceURL (openai) · termsOfServiceUrl (claude)
```

## 0.14.0 — 2026-12-02

### 추가

```text
manifestExtra         문서화 전 plugin.json 키 통로 (specs/extensions.md §3.5). extensions["com.anthropic"].manifestExtra =
                      Claude plugin.json 최상위, extensions["com.openai"].manifestExtra · interfaceExtra = extensions["com.openai"] ·
                      interface. JSON 값만, 정식 키 뒤 사전순, 키마다 경고 PLUGIN_PASSTHROUGH (mext test = info), 아는 키 = INVALID_PLUGIN.
                      계기 = Claude 디렉터리 Listing 의 classification 안내 (공식 문서 · claude CLI 에 없음, 2026-12-02 실측)
skills.targets        skills: { targets: { openai?: { exclude }, claude?: { exclude } } } = 그 target 의 모든 묶음에서만 더 뺀다
                      (기본 ∪ exclude ∪ target). SKILL_EXCLUDED_REF = "excluded from the claude bundle" (specs/extensions.md §2.5)
Claude 제한 파일      claude 묶음에 허용 목록 밖 파일 (.py · .sh · .js … · package.json · CLAUDE.md · 실행 비트) = 경고 1개 + 대안.
                      Claude 디렉터리는 Verified 조직이 아니면 받지 않는다 (2026-12-02 실측, 로컬 validate 는 못 잡음). §5.2
verifiedOrganization  extensions["com.anthropic"].verifiedOrganization: true = 제한 파일 경고 끔 (묶음 출력 없음)
mext test openai      Skill 만 있는 plugin 의 수동 체크리스트에 ChatGPT 공개 디렉터리 제출 안내
예제                  examples/12-skills-plugin: scripts/ + skills.targets.claude.exclude
```

### 바뀜

```text
Claude icon           com.anthropic icon = 원본 경로 대신 묶음 .claude-plugin/icon.png (JPEG = icon.jpg) 로 복사, plugin.json icon 도
                      그 경로 (디렉터리 권장 위치). 원본 경로 (예 assets/icon.png) 에는 더 없다. 저장소 예제 중 해당 없음
portal 안내           build 출력 "Submit: https://platform.openai.com/plugins > Upload new or existing plugin (requires individual or
                      business verification)" (이전 "OpenAI developer portal > Create plugin > Skills only")
```

## 0.13.0 — 2026-12-02

### 추가

```text
plugin.readme · licenseFile  mext.config.ts plugin.readme · licenseFile ("./" 경로) → 모든 묶음 (openai 기본 · upload · local · portal · claude)
                      루트 README.md · LICENSE (바이트 그대로, plugin.json 에는 쓰지 않음). claude = README 40 단어 미만 경고
                      (specs/extensions.md §2.2 · §5.2). 빌드 뒤 cp 로 넣던 우회가 필요 없다
--bundle portal       mext build --target openai --bundle portal [--archive] → .mext/targets/openai-portal/ (+ .zip).
                      ChatGPT 공개 디렉터리 Skills only 제출용: .app.json · mcp.json 없음 (선언 = 경고), 제출 규칙 P1
                      (semver · description · author.name · displayName · shortDescription 30자 · longDescription ≤4000 ·
                      category · logo · composerIcon · defaultPrompt 3개 · 128자 · @멘션 · 중복 …) 위반 = INVALID_PLUGIN. §5
예제                  examples/12-skills-plugin: PLUGIN_README.md · LICENSE · build:portal
```

### 바뀜

```text
--archive             --bundle upload 또는 portal 과 함께 (이전 = upload 만)
```

## 0.12.0 — 2026-12-02

### 추가

```text
plugin 전용 프로젝트   commands/ 없이 skills/ 와 plugin 설정만 있는 프로젝트 (specs/extensions.md §5.3).
                      mext build --target = .mext/targets/** 만 (서버 산출물 · rolldown · dependencies 경고 · 명령어 표 · Start 안내 없음).
                      --target 없음 = 사용법 오류 (exit 2). mext dev · serve = exit 1 + 안내. API = buildPlugin() (PluginBuildResult)
mext test --target     plugin 전용 프로젝트 + --url · MEXT_URL 없음 = 서버 점검 · 모의 호스트 skip ("plugin-only project"), url · profile 없음
skills.exclude         mext.config.ts skills: { exclude: [패턴] } (skills/ 기준, gitignore 부분 집합: * · ** · ? · 끝 / = 폴더). §2.5
SKILL_EXCLUDED_REF     SKILL.md 본문의 상대 링크 · 인라인 코드 경로가 묶음에서 빠진 파일 · 폴더를 가리키면 빌드 경고
예제                  examples/12-skills-plugin (Skill 하나를 ChatGPT · Claude plugin 으로)
```

### 바뀜

```text
Skill 기본 제외        skills/<이름>/ 아래 점 파일 · 폴더 (.gitignore · .DS_Store · .env …) · node_modules/ · __pycache__/ · *.pyc ·
                      Skill 루트 evals/ 가 묶음 · 업로드 ZIP 에서 빠진다 (이전 = 전부 복사). 그 외 파일만 있던 묶음 = 바이트 단위로 같다.
                      제외된 폴더는 읽지 않는다 (그 아래 심볼릭 링크 = 오류 아님)
mext build 출력        명령어 0개 = 명령어 표 없음 (머리줄만 남던 표)
```

## 0.9.0 ~ 0.11.0 — 2026-12-01 ~ 2026-12-02

모두 선택 기능. 0.8.0 사용자에게 깨지는 변경 없음.

```text
0.9.0   기능 카탈로그 · --target openai · mext test --target openai · MCP Apps (화면 · inspector) · entrypoints · title · icons
0.10.0  structured settings · mext test --baseline · 화면 시나리오 (ui 단계 · Playwright 드라이버)
0.11.0  --target claude · all (mext build · mext test)
```

### 추가

```text
기능 카탈로그     defineCommand extensions · defineFeature · mext.config.ts plugin · features (specs/extensions.md)
                 선언 이름 = 벤더 문서 그대로. 모르는 namespace · key = 빌드 오류 INVALID_EXTENSION
file entrypoint  extensions["com.openai"].entrypoints 의 { type: "file", extensions } (ChatGPT Desktop 파일 확장자 처리).
                 입력이 FileInput { file: { name, resourceUri } } 를 받지 못함 = 빌드 오류 INVALID_EXTENSION
com.openai/displayModes
                 UI 자원 content item _meta["openai/ui"].availableDisplayModes · preferredDisplayMode (ChatGPT 표시 방식)
mext build --target openai
                 .mext/targets/openai/ = Agent Plugins 1.0 plugin 루트 (plugin.json · mcp.json · skills/ · .app.json · 자산).
                 검사 = INVALID_PLUGIN · INVALID_SKILL (Agent Skills frontmatter), Skill 본문의 없는 명령어 ID = 경고
                 onboardingSkill = Skill 이름 → extensions["com.openai"].onboardingSkill (묶음에 없음 = INVALID_PLUGIN)
mext build --target claude
                 .mext/targets/claude/ = Claude plugin (Chat · Cowork · Code): .claude-plugin/plugin.json · .mcp.json (고정 URL http 서버) · skills/ ·
                 선택 .claude-plugin/marketplace.json (묶음 폴더 = marketplace). Claude 전용 필드 = plugin.extensions["com.anthropic"]
                 (displayName · icon · documentationUrl · supportUrl · privacyPolicyUrl · termsOfServiceUrl · marketplace).
                 검사 = 예약 이름 · author.name · Fields 표 밖 키 · bin/ · 파일 한도 INVALID_PLUGIN, loopback URL · icon 디렉터리 규칙 경고.
                 --target all = openai + claude. defineFeature emit.plugin context 에 plugin (설정 값)
mext test --target openai
                 산출물 · 서버 점검 · 모의 호스트 (실서버 경로 · 감사 trace) · codex (임시 CODEX_HOME) · 수동 체크리스트
                 --baseline <file> = 저장한 --json 결과와 비교 (url · trace ID 제외), 차이 (개선 포함) = exit 1
mext test --target claude
                 산출물 · 서버 점검 (Claude 디렉터리 도구 요건: title · readOnlyHint 또는 destructiveHint · 이름 64자 = warn) ·
                 claude plugin validate --json (임시 폴더, 사용자 설정 무관. 없으면 · --no-claude = skip) · 수동 체크리스트.
                 --target all = openai + claude 단계 (단계마다 target, --baseline 키 <target>/<name>)
title · icons    defineCommand title (도구 title · annotations.title, 없음 = 명령어 ID) · icons (도구 icons), mext.config.ts mcp.icons (serverInfo.icons).
                 MCP Icon 형식. 상대 경로 = data: URI 인라인 (64KB 상한, 없음 · 초과 = 빌드 오류 INVALID_ICON)
entrypoint 표시  entrypoints 를 선언한 명령어 = title · icons 필수 (ChatGPT 사이드바 · 탭 · 파일 메뉴의 이름 · 아이콘).
                 --target openai = 누락 · png · svg · webp 밖 형식 INVALID_EXTENSION, sizes · mimeType · mcp.icons 없음 = 경고. mext build · dev = 경고 ENTRYPOINT_LABEL
                 mext test 단계 2 = 실서버 tools/list · serverInfo.icons 같은 판정, 수동 체크리스트 = 실제 title · 아이콘
                 info = 모든 아이콘이 theme 을 가짐 (호스트가 theme 을 보지 않을 수 있음) · svg 색과 배경 대비 3:1 미만
plugin 로고      interface logo · logoDark · composerIcon · composerIconDark 파일 = OpenAI 디렉터리 이미지 규칙 (확장자 · 5 MiB ·
                 정사각형 · 48~4096 · svg viewBox), 위반 = INVALID_PLUGIN. logo · composerIcon 없음 = 경고 (목록에 기본 아이콘)
묶음 종류        mext build --target openai --bundle upload [--archive] = ChatGPT Upload plugin 용 (.app.json · mcp.json 없음 · 업로드 규칙 ·
                 .mext/targets/openai-upload.zip), --bundle local = Desktop 개인 marketplace 용 (mcp.json · .app.json 없음 · <name>-local ·
                 openai-local.marketplace.json, 설치 명령 안내). 기본 묶음의 .app.json + mcp.json = 경고 (연결 2개)
com.openai/apps  id 의 plugin_ 접두 (ChatGPT 브라우저 URL 형태) = 떼고 경고. 형식 (asdk_app_ · connector_ · templated_apps_) 밖 = 경고 (upload = 오류)
mcp.json         서버 = type · url 만 (OpenAI 문서의 extensions["com.openai"].auth 를 Codex 0.171 이 거부. specs/extensions.md §5)
structured settings
                 mext.config.ts mcp.extensions["com.openai"].settings (원문 schema · values · layout) → capability openai/settings ·
                 settings.read · settings.update 도구 · state 저장 (주체 단위) · ctx.settings(). 기능 scope server (defineFeature emit capability)
mext inspect     ui Host 탭 = openai/deepLink · file entrypoint 모의 열기 (host-resource:// read · subscribe · openai/resources/write 를 inspector 가 처리).
                 app = UI 자원 _meta["openai/ui"] 행 · 표시 방식 점검
화면 시나리오    시나리오 ui 단계 (화면 열기 · click · fill · press · expect (요소 글자 · 수 · 화면발 호출) · screenshot, specs/apps.md §10.9).
                 mext inspect run --ui <드라이버 모듈> [--screenshots <폴더>]. 계약 UiDriver (@obov/mext/inspect), 본체 의존성 추가 없음.
                 Playwright 드라이버 = packages/mext-ui-playwright (private, 설치된 Chrome · MEXT_UI_BROWSER)
```

### 0.9.0 개발 중 바뀐 것 (릴리스된 적 없는 동작, 0.8.0 사용자 영향 없음)

```text
entrypoints      선언 위치 = extensions: { "com.openai": { entrypoints } }. ui.entrypoints = deprecated 별칭 (같은 출력 + 빌드 경고 EXTENSION_ALIAS)
                 도구 _meta.ui.entrypoints (MCP Apps draft 키, ext-apps PR #847) 출력 중단. _meta["openai/ui"].entrypoints 만 (ChatGPT 가 읽는 키)
                 사양이 되면 같은 선언으로 draft 키를 다시 낸다 (specs/apps.md §5.1). @obov/mext export uiToolMetaKeys 제거
```

## 0.7.0 ~ 0.8.0 — 2026-11-12

모두 선택 기능. 깨지는 변경 없음.

```text
0.7.0   client.subscribe (자원 갱신 구독) · mext serve (빌드 없는 운영 서버) · route 단위 인증 · Origin 검사 · route 기본값 ·
        본문 상한 (server.maxBodyBytes) · Host 검사 (server.allowedHosts) · 명령어 결과 콘텐츠 (image · audio · resourceLink) ·
        CLI 입력 z.unknown · z.any = JSON 문자열 플래그
0.7.1   Node 22 에서 조기 거부 (413 · 403) 뒤 요청 본문이 오면 서버 프로세스가 죽는 문제 수정
0.7.2   조기 거부 뒤 keep-alive 연결이 멈추는 문제 수정 (node:http 어댑터)
0.8.0   HTTP API (api 설정: 버전 · 변환 파일 · OpenAPI 3.1 · mext api snapshot · diff · check · bump · /health · 루트 메타) ·
        타입 client HTTP 모드 · @obov/mext/action · @obov/mext/react · defineCommand ui (MCP Apps 1단계, INVALID_UI)
```

## 0.6.0 — 2026-11-12

모두 선택 기능. 깨지는 변경 없음: 기존 명령어 · `mext.config.ts` · 빌드 산출물 (manifest schemaVersion 1 · manifestHash) 은 수정 없이 동작한다.

### 추가

```text
호출자 맥락       ctx.caller (표면 surface · 행위자 actor · 자가 신고 client). Principal.actor · surface (선택)
                 auth 인자 = authorization + headers · surface · client. 함수형 localPrincipal 인자 = { surface } (specs/mext.md §4)
감사              config.audit (sink · includeHidden) · 명령어별 audit. invoke 경계의 AuditEvent,
                 MCP 호출은 요청 traceparent 의 traceId. mext dev 감사 tap (/__mext/dev/audit) (§11.1)
표면별 노출       명령어 expose. 숨긴 표면의 호출 = 없는 명령어 (UNKNOWN_COMMAND). expose 사용 시 tools/list cacheScope private (§4)
실행 가드         명령어 authorize (입력 검증 뒤 · 확인 전). true 만 통과, 그 외 = PERMISSION_DENIED reason authorize (§4)
승인              needsApproval (true · 조건식). requiresConfirmation: true = needsApproval: true (그대로 동작)
                 config.approval.surfaces = 표면별 확인 방식 ask (기본) · client (요청 _meta["dev.mext/approval"] 확인 표시 + human 행위자)
                 새 오류 code APPROVAL_REQUIRED (reason unconfirmed · human_required). agent 행위자는 승인할 수 없다
                 원격 CLI: --yes = 확인 표시, APPROVAL_REQUIRED = 프롬프트 또는 exit 77 (§4 승인 · §5)
타입 client       @obov/mext/client createClient (목록 · 스키마 · 호출 · 진행률 · 취소 · task · 입력 요청 · CallError)
                 mext types · mext.config.ts types → 명령어 타입 파일 (mext dev · mext build 도 갱신). 브라우저 = 같은 출처 연결 (specs/client.md)
인스펙터          @obov/mext/inspect · mext inspect (commands · show · call · run · profiles · mcp-config · ui)
                 호출자 프로필 · 시나리오 (expect.audit · agent 단계) · 웹 UI · 에이전트 plugin 계약 AgentClient (specs/inspector.md)
Origin            server.allowedOrigins 의 "loopback" 항목 = localhost · 127.0.0.1 · [::1] (포트 무관) 을 목록에 포함
                 http · https 외 출처 (chrome-extension://<id>) = 목록에 같은 문자열이 있으면 통과 (§6 보안)
예제              examples/08-actions: 호출자 · expose · authorize · 승인 · 감사 · task 를 한 도메인에서 (npm run demo)
```

### 동작 차이 (새 설정을 쓸 때만)

```text
actor agent       auth 가 actor.kind agent 를 준 주체의 requiresConfirmation 호출 = APPROVAL_REQUIRED human_required (actor 는 0.6.0 신규 필드)
감사 approval     승인 대상 명령어의 감사 이벤트에만 approval 필드 (감사는 0.6.0 신규)
"loopback" 항목   0.5.0 에서 allowedOrigins 의 "loopback" 문자열은 어떤 출처와도 일치하지 않았다. 0.6.0 = loopback 허용
```
