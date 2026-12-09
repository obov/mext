# extensions — 기능 카탈로그 · 클라이언트별 target

명령어 파일과 `mext.config.ts` 에 클라이언트 (호스트) 확장 기능을 선언하면, mext 가 기능 카탈로그의 정의 (descriptor) 로
MCP 출력 (도구 `_meta`) · 클라이언트별 배포 묶음 (target) · 시험을 만든다.
작성 위치 = 명령어 파일 (`defineCommand` extensions) · `mext.config.ts` (`plugin` · `features` · `skills`) 두 곳.
명령어 없이 Skill 만 묶는 plugin 전용 프로젝트 = §5.3. target 산출물은 전부 생성물이다.
범위 = openai target (ChatGPT · Codex plugin) · claude target (Claude Chat · Cowork · Code plugin, §5.2) · registry target (공식 MCP Registry server.json, §5.5).
mext test = 세 target (§6 · §6.1 · §6.2).

```text
commands/todos/list.ts   extensions: { "com.openai": { entrypoints: ["global"] } }
mext.config.ts           plugin: { name, version, …, extensions: { "com.openai": { interface, apps }, "com.anthropic": { displayName } } } ·
                         features: [defineFeature(…)]
        │
        ├─ 카탈로그 (내장 + features) ─ declare 검사 ─► 빌드 오류 INVALID_EXTENSION
        ├─ tools/list   도구 _meta["openai/ui"] = { entrypoints: [{ type: "global" }] }     (emit.<ns>.toolMeta, 클라이언트 선언 조건)
        ├─ mext build --target openai ─► .mext/targets/openai/  plugin.json · mcp.json · skills/ · .app.json · assets
        ├─ mext build --target claude ─► .mext/targets/claude/  .claude-plugin/plugin.json · .mcp.json · skills/ · (marketplace.json) · assets
        ├─ mext test --target openai  ─► 산출물 검사 · 서버 점검 · 모의 호스트 (실서버 경로) · codex (선택) · 수동 체크리스트
        ├─ mext test --target claude  ─► 산출물 검사 · 서버 점검 (Claude 디렉터리 도구 요건) · claude plugin validate (선택) · 수동 체크리스트
        ├─ mext build --target registry ─► .mext/targets/registry/  server.json (공식 MCP Registry 형식, 기존 plugin 메타데이터만으로)
        └─ mext test --target registry  ─► server.json 을 공식 스키마 규칙으로 검사 (서버 접속 없음) · 수동 체크리스트 (게시 = 사용자)
```

## 1. 용어

```text
기능 (feature)     카탈로그 항목 하나. 선언 스키마 · 출력 규칙 · 모의 호스트 · 점검을 가진 descriptor (defineFeature, §3)
namespace          선언 · 출력의 역도메인 이름. Agent Plugins 1.0 §8 extensions 와 같은 규칙 (예 com.openai). 표준 출력 = "mcp"
status             vendor = 한 클라이언트 전용 · proposed = 표준 제안 진행 중 · standard = MCP 사양 · 공식 확장에 들어감
target             클라이언트별 배포 묶음 생성기 (mext build --target <이름>). openai · claude (all = 둘 다) · registry (공개 목록 메타데이터, all 에 들지 않는다)
선언 이름          standard 가 되기 전에는 벤더 문서의 이름 그대로 쓴다. mext 고유의 추상 이름을 만들지 않는다
                   예: extensions["com.openai"].entrypoints (OpenAI 문서의 _meta["openai/ui"].entrypoints)
```

## 2. 선언

### 2.1 명령어 파일

```ts
// commands/todos/list.ts
export default defineCommand({
  description: "Show my todo list",
  input: z.object({}),
  readOnly: true,
  ui: "./_views/todos.html",
  extensions: { "com.openai": { entrypoints: ["global", "thread"] } },
  execute: (_input, ctx) => listOf(ctx.app.todos, ctx.principal.id),
})
```

```text
extensions        선택. { <namespace>: { <key>: <값> } }. namespace · key = scope command 기능 (§3)
                  모르는 namespace · key = 빌드 오류 INVALID_EXTENSION (오타가 출력에서 조용히 빠지지 않게. 새 기능 = features, §3.2)
                  값 = 기능의 declare 스키마로 검사, 실패 = INVALID_EXTENSION (경로 · 이유). 기능의 validate (명령어 맥락 검사) 도 같은 code
                  빈 객체 (extensions · namespace) = 없음과 같다
검사 시점          Registry 생성 (ui 와 같다: mext build · mext dev · mext serve · mext run 로드). defineCommand 는 형식 오류에 던지지 않는다
정규형            declare 스키마 parse 결과 (JSON 값). namespace · key 순서 = 정렬
manifest          commands[].extensions (정규형) · commands[].featureMeta (도구 _meta 출력, §4). 선택 필드, schemaVersion 1 유지
manifestHash      영향 없음 (CLI 입력 · 안전성과 무관)
고객 CLI          내장 manifest 에 싣지 않는다
타입              CommandExtensions (선언 병합 가능한 interface). 내장 기능 = 값 타입, 그 외 namespace = Record<string, unknown>
```

별칭 — 기능이 다른 위치의 선언을 같은 값으로 받는다 (descriptor aliases).

```text
용도              standard 승격 후 표준 필드 (§3.4) · 이전 위치 (예 ui.entrypoints, specs/apps.md §5.1)
경로              명령어 정의의 점 경로 (ui.<키> 만). 그 필드의 형식 검사는 원래 소유자 (ui = INVALID_UI)
deprecated 별칭   빌드 경고 EXTENSION_ALIAS 1줄 "<id>: <별칭> is deprecated; use extensions[\"<ns>\"].<key>" (mext build · mext dev · mext serve 로드)
충돌              별칭과 extensions 를 함께 = INVALID_EXTENSION
```

### 2.2 mext.config.ts `plugin`

```ts
export default defineConfig({
  mcp: { name: "todo" },
  plugin: {
    name: "todo",                                                 // Agent Plugins name
    version: "1.0.0",
    description: "Todo list in ChatGPT",
    author: { name: "Example" },
    mcp: { url: "https://todo.example.com/mcp" },                 // → mcp.json (선택)
    extensions: {
      "com.openai": {
        interface: { displayName: "Todo", shortDescription: "My todos", category: "Productivity", logo: "./assets/logo.png" },
        apps: { todo: { id: "asdk_app_…" } },                     // → .app.json (등록된 MCP 서버 매핑)
      },
      "com.anthropic": {
        displayName: "Todo",                                      // → .claude-plugin/plugin.json displayName (§3.3)
        marketplace: { name: "todo-plugins" },                    // → .claude-plugin/marketplace.json (묶음 폴더 = marketplace)
      },
    },
  },
})
```

```text
plugin            선택. target 산출물 manifest 의 원천 (openai = Agent Plugins plugin.json, claude = .claude-plugin/plugin.json).
                  없음 = mext build --target · mext test --target 사용법 오류 (plugin 필요)
공통 필드         name · version · description · author · homepage · repository · license · keywords · mcp = 모든 target 이 같은 값을 쓴다.
                  클라이언트 전용 필드 = extensions["<벤더 namespace>"] (com.openai · com.anthropic)
name              필수. Agent Plugins name 규칙: ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ · 64자 이하 · -- · .. 없음
version · description · homepage · repository · license
                  선택. 문자열 (빈 문자열 = 오류)
version           생략 = 최상위 version > 도입 프로젝트 package.json version (specs/mext.md §10 버전). 셋 다 없음 = plugin.json 에 version 없음
author            선택. { name?, email?, url? } 문자열
keywords          선택. 문자열 배열
readme            선택. "./" 프로젝트 파일 → 모든 묶음의 plugin 루트 README.md (Claude 디렉터리 = README 필수, 40 단어 이상)
licenseFile       선택. "./" 프로젝트 파일 → 모든 묶음의 plugin 루트 LICENSE (Claude 디렉터리 제출 요건. license = SPDX 문자열은 따로)
                  readme · licenseFile = 묶음 파일만 만든다 (plugin.json 키 아님). 경로 = §5 경로 규칙 (루트 안 · 심볼릭 링크 아님 · 파일),
                  위반 = INVALID_PLUGIN. 근거 (2026-12-02): claude plugin validate --profile directory 는 묶음에 README 가 없으면
                  git 저장소 루트의 README 를 대신 읽는다 → 묶음만 올리는 dist 브랜치 · zip 업로드에서는 README_MISSING
extensions        선택. scope plugin 기능 (§3). 규칙은 §2.1 과 같다 (모르는 namespace · key · 스키마 실패 = 설정 오류)
mcp               선택. { url } = 이 서버의 공개 MCP 엔드포인트. https (loopback 만 http) → mcp.json 서버 1개 (§5)
                  없음 = mcp.json 없음 (ChatGPT 는 apps 의 등록 매핑으로 서버에 연결한다)
                  headers · 인증 설정 = 받지 않는다 (§5 mcp.json "인증 표기"). 묶음 = 설치하는 모든 사람에게 같은 값이 가는 파일
금지 키           plugin.json 최상위가 아닌 OpenAI · Codex 키 (interface · apps · skills · mcpServers · hooks · onboardingSkill) = 설정 오류
                  "plugin.<키> belongs under plugin.extensions[\"com.openai\"]" (.codex-plugin 형식에서 옮기는 실수)
                  Claude plugin.json 전용 키 (displayName · icon · documentationUrl · supportUrl · privacyPolicyUrl · termsOfServiceUrl) = 설정 오류
                  "plugin.<키> belongs under plugin.extensions[\"com.anthropic\"]"
그 외 키          설정 오류 (닫힌 목록)
검사 시점         loadConfig (모든 명령). 기능 스키마 검사 = 설정 오류 (TypeError, mext.config.ts: …)
```

### 2.3 mext.config.ts `features`

```text
features          선택. defineFeature 결과 배열 (§3.2). 내장 기능과 같은 id = 설정 오류. 중복 id = 설정 오류
                  Registry 생성 · target 생성 · mext test 가 내장 + features 를 하나의 카탈로그로 쓴다
mext start        features 를 읽지 않는다: 도구 _meta 출력은 빌드 때 manifest (featureMeta) 에 계산해 둔다 (§4)
```

### 2.4 mext.config.ts `mcp.extensions`

서버가 처리하는 기능 (scope server). capabilities 광고 · 서버 도구를 만든다 (plugin 묶음과 무관: 등록 앱 · 로컬 묶음 · 직접 연결 모두).

```ts
export default defineConfig({
  state: memoryState(),
  mcp: {
    name: "todo",
    extensions: {
      "com.openai": {
        settings: {
          schema: { type: "object", properties: { hideCompleted: { type: "boolean", title: "Hide completed todos" } } },
          values: { hideCompleted: false },                                   // 기본값
          layout: [{ kind: "group", title: "List", items: [{ kind: "property", property: "hideCompleted" }] }],
        },
      },
    },
  },
})
```

```text
mcp.extensions    선택. scope server 기능 (§3). 규칙은 §2.1 과 같다 (모르는 namespace · key · scope 불일치 · 스키마 실패 = 설정 오류)
검사 시점         loadConfig (TypeError, mext.config.ts: …). 도구 이름과 엮인 검사 = 서버 생성 (mext dev · serve · start · stdio 시작 실패)
transport         http · stdio · mext start · server.js · handler.js 가 같은 선언을 쓴다 (mext start = 빌드에 묶인 config, 시작 때 정규형 계산)
```

### 2.5 mext.config.ts `skills`

프로젝트 `skills/` (mext.md §7) 중 묶음에 넣지 않을 파일. target 공통 (§5.1). Skill 원본은 바꾸지 않는다.

```ts
export default defineConfig({
  skills: {
    exclude: ["docs/", "tests/", "demo/notes.md"],
    targets: { claude: { exclude: ["*/scripts/"] } },   // Claude 묶음에서만 더 뺀다
  },
  plugin: { … },
})
```

```text
skills            선택. { exclude?: string[], targets?: { openai?: { exclude? }, claude?: { exclude? } } } (닫힌 키).
                  그 외 키 · 값 타입 = 설정 오류 (loadConfig). 메시지 예 "skills.targets: unknown key codex (openai, claude)"
exclude           패턴 목록. skills/ 기준 posix 경로에 맞춘다 (gitignore 부분 집합, 아래). 기본 제외 목록 (§5.1) 에 더한다
targets           target 별 추가 제외. 그 target 의 모든 묶음 (openai = 기본 · upload · local · portal) 에서
                  기본 목록 ∪ exclude ∪ targets.<target>.exclude 를 뺀다 (합집합만, 되돌리기 없음). 패턴 규칙 · 오류 = exclude 와 같다
                  (메시지 위치 = skills.targets.claude.exclude[0]). 같은 입력 = 같은 묶음 (target 마다 고정 목록)
                  SKILL_EXCLUDED_REF = 그 묶음에서 빠진 파일 기준. target 전용 패턴에 맞음 = "is excluded from the <target> bundle"
위치              plugin 아래가 아니라 최상위: skills/ 는 target 공통 계층 (§5.1) 이고, plugin.skills 는 .codex-plugin 형식에서
                  옮기는 실수를 막는 금지 키 (§2.2) 로 남긴다
패턴              *  = / 아닌 0자 이상 · ** = 0개 이상의 경로 단 · ? = / 아닌 1자 · 끝 / = 폴더만
                  / 없는 패턴 (끝 / 제외) = 어느 깊이의 이름이든 (예 "*.log" · "tests/") · / 있는 패턴 = skills/ 기준 고정 (앞 / 는 생략 가능)
                  폴더에 맞으면 그 아래 전부 제외
                  ! (부정) · [ ] (문자 집합) · \ · 빈 문자열 · .. 단 = 설정 오류 (결정적 · 단순한 규칙만)
예                "tests/"          모든 Skill 의 tests 폴더 (어느 깊이든)
                  "*/docs/"         Skill 루트의 docs 폴더만
                  "demo/notes.md"   demo Skill 의 한 파일
                  "draft-skill"     Skill 폴더 전체 (묶지 않는다, 경고 없음)
```

target 별 제외 방식 비교 (결정 근거, 2026-12-02). 필요한 경우 = 스크립트를 ChatGPT 묶음에 남기고 Claude 디렉터리 제출 묶음에서만 뺀다 (§5.2 제한 파일).

```text
                  (a) skills.targets.<target>   (b) extensions["com.anthropic"]    (c) 묶음 종류까지 (upload · portal ·
                      .exclude  ← 채택              .skills.exclude                    local · claude)
위치              skills (target 공통 계층) 한     plugin 기능 카탈로그 (emit = 묶음     (a) 와 같은 자리, 키 4개 이상
                  곳에 모인다                      파일). 파일 선택은 기능이 아니다
합성              기본 ∪ exclude ∪ target         같다. 단 설정이 두 곳에 흩어진다      openai 안에서도 묶음마다 달라
                  (한 목록으로 읽힌다)                                                  같은 Skill 이 묶음마다 다르다
쓰임새            실측 요구 = target 단위          같다                               묶음 단위 요구 없음 (YAGNI)
```

## 3. 기능 카탈로그

### 3.1 descriptor (`defineFeature`)

```ts
import { defineFeature } from "@obov/mext"

export const entrypoints = defineFeature({
  id: "com.openai/entrypoints",                 // "<namespace>/<key>" = 선언 위치 extensions[namespace][key]
  scope: "command",                             // command = 명령어 파일 · plugin = mext.config.ts plugin.extensions · server = mcp.extensions
  status: "proposed",
  source: "https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#mcp-app-entrypoints",
  declare: z.array(z.enum(["global", "thread"])).nonempty(),
  validate: (value, { command }) => [],         // 명령어 맥락 검사 (ui.entry 필요 · 입력 {} 등). 문제 문자열
  aliases: [{ path: "ui.entrypoints", deprecated: true }],
  emit: {
    "com.openai": {
      toolMeta: (value) => ({ "openai/ui": { entrypoints: value.map((type) => ({ type })) } }),
      requires: ["io.modelcontextprotocol/ui"],
    },
  },
  checks: (tool) => [],                         // tools/list 도구 1개 점검 (mext test · mext inspect app). 경고 문자열
  mockHost: (tool) => [{ kind: "call", label: "open global entrypoint", arguments: {} }],
})
```

```text
id                "<namespace>/<key>". namespace = 역도메인 (점 1개 이상, 소문자 · 숫자 · -) · key = 식별자. 빈 값 · 형식 오류 = TypeError
scope             command · plugin · server
status            vendor · proposed · standard
source            근거 문서 URL (https). 표시 · 감사용
declare           Zod 스키마 (선언 값 → 정규형). 출력은 JSON 값이어야 한다 (manifest 에 싣는다)
validate          선택. (값, { command, id, ui }) → 문제 문자열[]. scope command 만. INVALID_EXTENSION
aliases           선택. [{ path, deprecated? }] (§2.1 별칭). scope command 만
emit              { <출력 namespace>: 규칙 }. 출력 namespace = 벤더 namespace (com.openai) 또는 "mcp" (표준)
  toolMeta        scope command. (값) → 도구 _meta 에 병합할 객체 (§4)
  resourceMeta    scope command. (값) → 그 명령어 UI 자원 (ui://) content item 의 _meta 에 병합할 객체 (§4). ui.entry 가 있는 명령어만
  requires        toolMeta 를 받을 클라이언트 조건: 클라이언트가 선언해야 하는 extensions ID 목록 (§4). 없음 = 모든 클라이언트
  plugin          scope plugin. (값, { cwd, plugin }) → { manifest?, files?, warnings? }: manifest 에 병합할 객체 ·
                  plugin 루트 기준 파일 { "./<경로>": 내용 (문자열 · Uint8Array) } 또는 { copy: 프로젝트 경로 }
                  병합 위치 = target 이 정한다: openai = plugin.json extensions[<출력 namespace>] · claude = .claude-plugin/plugin.json 최상위
                  context.plugin = mext.config.ts plugin (검사 통과 값. 이름 · author 를 쓰는 출력, 예 marketplace.json)
  target          plugin 규칙이 쓰이는 target (기본 = 출력 namespace 에 대응하는 target: com.openai → openai · com.anthropic → claude)
  capability      scope server. (값) → { <capability 키>: 객체 }: 서버 capabilities.extensions 에 병합. 2025 initialize = experimental 에도 같은 값
                  (OpenAI 원문 예시 위치). mcp.capabilities.experimental 과 같은 키 = 설정 오류. 서버 도구가 필요한 기능 = 내장만 (§3.3 com.openai/settings)
checks            선택. (도구, { client, resource?, server? }) → 경고 문자열[]. 서버 출력 점검 (mext 서버가 아니어도 같은 규칙)
                  resource = 도구 _meta.ui.resourceUri 를 read 한 content item (있을 때) · server = server/discover capabilities
mockHost          선택. (도구, { server? }) → 모의 호스트 동작[] (§6). call = { kind, label, arguments } · hostContext = { kind, label, context } ·
                  settings = { kind, label, readTool, updateTool } (§6 settings 왕복)
```

### 3.2 프로젝트 기능 (`features`)

내장 카탈로그에 없는 기능은 도입 프로젝트가 `defineFeature` 로 더한다 (`mext.config.ts` `features`). 규칙 · 출력 · 시험은 내장 기능과 같다.
벤더가 새 기능을 내면 mext 업데이트를 기다리지 않고 쓸 수 있다. 내장으로 옮길 때 선언 (명령어 파일 · plugin) 은 바뀌지 않는다 (같은 id).

### 3.3 내장 기능

```text
id                          scope     status     출력 (emit)                                              근거
com.openai/entrypoints      command   proposed   com.openai: 도구 _meta["openai/ui"].entrypoints          openai/mcp-extensions "MCP App Entrypoints" ·
                                                 (requires io.modelcontextprotocol/ui)                     MCP Apps PR #847 (Draft). 상세 = specs/apps.md §5.1
                                                                                                           (global · thread · file)
com.openai/displayModes     command   vendor     com.openai: UI 자원 content item _meta["openai/ui"]     openai/mcp-extensions "Display Modes"
                                                 .availableDisplayModes · .preferredDisplayMode
com.openai/onboardingSkill  plugin    vendor     com.openai: extensions["com.openai"].onboardingSkill      openai/mcp-extensions "Plugin Onboarding"
                                                 = "./skills/<이름>/SKILL.md"
com.openai/interface        plugin    vendor     com.openai: plugin.json extensions["com.openai"].interface  developers.openai.com plugins/build/plugins ·
                                                 + 경로 필드 (logo 등) 파일 복사                            deploy/submission-errors "Listing and interface errors"
com.openai/apps             plugin    vendor     com.openai: extensions["com.openai"].apps = "./.app.json"  plugins/build/plugins · submission-errors
                                                 + .app.json { apps }                                      "MCP server reference errors"
com.openai/settings         server    vendor     com.openai: capabilities.extensions["openai/settings"]    openai/mcp-extensions "Structured Settings"
                                                 { readTool, updateTool } + 두 도구 (서버 처리)
com.anthropic/displayName   plugin    vendor     com.anthropic: .claude-plugin/plugin.json displayName      code.claude.com plugins-reference "displayName"
com.anthropic/icon          plugin    vendor     com.anthropic: plugin.json icon + 파일 복사                 plugins-reference "Directory listing fields"
com.anthropic/documentationUrl · supportUrl · privacyPolicyUrl · termsOfServiceUrl
                            plugin    vendor     com.anthropic: plugin.json 같은 이름 키                      plugins-reference "Directory listing fields"
com.anthropic/marketplace   plugin    vendor     com.anthropic: .claude-plugin/marketplace.json (항목 1개)    plugins/marketplace-reference
com.anthropic/verifiedOrganization
                            plugin    vendor     com.anthropic: 출력 없음 (§5.2 제한 파일 경고 끔)            Claude 디렉터리 Validate (실측)
com.anthropic/manifestExtra plugin    vendor     com.anthropic: plugin.json 최상위 통로 키 (§3.5)              mext (문서화 전 키)
com.openai/manifestExtra    plugin    vendor     com.openai: plugin.json extensions["com.openai"] 통로 키     mext (문서화 전 키)
com.openai/interfaceExtra   plugin    vendor     com.openai: interface 통로 키 (§3.5)                         mext (문서화 전 키)
```

entrypoint 표시 (이름 · 아이콘). entrypoints (global · thread · file) 를 선언한 명령어 = defineCommand title · icons 필수.

```text
근거              OpenAI 원문 (openai/mcp-extensions docs/spec.md "Titles" · "Entrypoint Icons", 2026-11-30 재확인): entrypoint 전용 이름 · 아이콘 필드 없음.
                  제목 = 도구 title → annotations.title → name. 아이콘 = 도구 icons → 서버 아이콘 (serverInfo.icons, local) · 등록 앱 로고 (hosted) → 기본 아이콘
판단              기본값에 기대지 않게 명시를 강제한다. 사이드바 · 대화 탭 · 파일 열기 메뉴 = 사용자가 직접 고르는 자리라 이름 · 아이콘이 제품 표시다
                  (2026-11-30 실측: title 없는 todos.list 가 메뉴에 "todos.list" 로 표시). 기본값으로 떨어진 결과는 ChatGPT 에서만 보이므로 빌드에서 막는다
                  오류 = 묶음 (--target openai) 만: target 없는 mext build · mext dev 는 ChatGPT 용 묶음이 아니어서 경고
title             defineCommand title (specs/mext.md §4). 없음 (도구 title 이 이름과 같음) = 아래 표 "title"
icons             defineCommand icons. 없음 = "icons"
형식              mimeType (선언 · data: URI · 상대 경로 확장자 · URL 확장자) ∈ image/png · image/svg+xml · image/webp. 밖 = "형식", 알 수 없음 = "mimeType"
sizes             아이콘마다 sizes (svg = ["any"]). 없음 = "sizes"
theme             모든 아이콘이 theme (light · dark) 을 가짐 = "theme". 호스트가 theme 을 보지 않을 수 있다
                  (2026-12-01 실측: ChatGPT Desktop 다크 모드 사이드바가 light 아이콘을 표시). 권장 = theme 없는 아이콘 하나 (배경 있는 타일형)
                  theme 의미 = MCP Icon.theme 원문: light = 밝은 배경용, dark = 어두운 배경용, 없음 = 모든 배경
대비              svg 아이콘의 칠 · 선 색 (fill · stroke · stop-color 속성 · style 의 #rgb · #rrggbb · white · black) 중
                  대상 배경과 대비 3:1 이상 (WCAG 비텍스트) 인 색이 없음 = "대비". 대상 배경 = theme light → #ffffff, dark → #181818
                  (ChatGPT 사이드바 근사값), 없음 → 둘 다. 색을 읽을 수 없음 (raster · URL · currentColor · 색 속성 없음) = 판정 없음
서버 아이콘       entrypoint 가 하나라도 있으면 mext.config.ts mcp.icons. 없음 = "서버" (도구 icons 가 우선이라 경고)

위치                         title · icons · 형식       mimeType · sizes · 서버     theme · 대비
mext build --target openai   INVALID_EXTENSION          경고 PLUGIN_TARGET          -
mext test --target openai    단계 1 fail · 단계 2 fail   단계 1 · 2 warn             단계 2 info
mext build · mext dev        경고                       -                           -
단계 2 = 실서버 tools/list 의 도구 title · annotations.title · icons, server/discover serverInfo.icons 로 같은 판정
수동 체크리스트   entrypoint 도구마다 "<도구>: sidebar · tab · file menu show \"<title>\" with icon <mimeType sizes theme>" (실제 값)
```

com.openai/interface 선언 값.

```text
문자열            displayName · shortDescription · longDescription · developerName · category (아래 목록)
https URL         websiteURL · supportURL · privacyPolicyURL · termsOfServiceURL
색                brandColor · brandColorDark (#rrggbb)
경로              composerIcon · composerIconDark · logo · logoDark. "./" 시작 · 프로젝트 루트 안 · 파일 존재 → plugin 루트의 같은 경로로 복사
배열              capabilities (문자열[]) · defaultPrompt (문자열 또는 문자열[])
category          Productivity · Creativity · Developer Tools · Business & Operations · Data & Analytics · Communication ·
                  Education & Research · Security · Finance · Healthcare · Travel · Entertainment · Other
그 외 키          INVALID (닫힌 목록. 문서화 전 새 키 = com.openai/interfaceExtra 통로, §3.5)
길이 한도         검사하지 않는다 (업로드 · 디렉터리 제출 한도가 다르다: displayName 80 · 30). mext test 수동 체크리스트에 적는다
로고 파일         경로 필드 파일 = 디렉터리 이미지 규칙 (submission-errors "Image errors"). 위반 = INVALID_PLUGIN (--target openai · mext test 단계 1)
                  확장자 .png · .jpg · .jpeg · .webp · .svg, 5 MiB 이하
                  raster = 내용 형식 (PNG · JPEG · WebP 머리) 이 확장자와 같음 · 정사각형 · 48×48 이상 · 4096×4096 이하
                  svg = UTF-8 · 루트 요소 <svg> · 숫자 viewBox 또는 숫자 width · height (단위 · % 없음) · 양수 · 정사각형 · 48 이상
                  XML 정합성 전체는 보지 않는다 (루트 요소까지)
로고 없음         interface.logo · composerIcon 중 없는 것 = 경고 PLUGIN_TARGET. 없으면 플러그인 목록 · 입력창에 기본 아이콘
                  (2026-12-01 실측: 로컬 설치 "Todo (local)" 목록 아이콘 = 기본). 공개 제출은 둘 다 필수 (plugin_logo_path_missing)
```

com.openai/apps 선언 값 = `.app.json` 의 apps 그대로: `{ <별칭>: { id, required?, optional? } }`.

```text
별칭              문자열 키 1개 이상
id                비어 있지 않은 문자열. plugin_ 접두 = 떼고 쓴다 (plugin_asdk_app_X → asdk_app_X) + 빌드 경고 (알림)
                  근거: ChatGPT 는 Add custom MCP server 로 만든 연결을 브라우저 URL 에 plugin_asdk_app… 로 보여 주지만 (로컬 시험 안내 원문),
                  검사기 원문 = asdk_app_ · connector_ · templated_apps_ 접두 (submission-errors app_id_format), ChatGPT 가 설치한 묶음 캐시의
                  .app.json 저장값 = asdk_app_… (2026-12-01 실측, ~/.codex/plugins/cache/created-by-me-remote/<plugin>/<version>/.app.json)
형식              접두를 뗀 id 가 ^(asdk_app_|connector_|templated_apps_)[A-Za-z0-9][A-Za-z0-9_-]*$ 아님 = 경고 PLUGIN_TARGET (--bundle upload = INVALID_PLUGIN)
required · optional  선택 boolean
```

com.openai/displayModes 선언 값 = OpenAI 문서의 DisplayModes 그대로: `{ availableDisplayModes?, preferredDisplayMode? }`.
화면이 초기화되기 전에 ChatGPT 가 표시 방식을 고르게 한다 (MCP Apps appCapabilities.availableDisplayModes 는 초기화 뒤에만 알 수 있다).

```ts
extensions: { "com.openai": { displayModes: { availableDisplayModes: ["inline", "fullscreen"], preferredDisplayMode: "inline" } } }
```

```text
값                "inline" · "fullscreen" (ChatGPT 는 pip 를 지원하지 않는다. pip = INVALID_EXTENSION)
availableDisplayModes   선택. 빈 배열 · 중복 = INVALID_EXTENSION
preferredDisplayMode    선택. availableDisplayModes 가 있으면 그 안의 값 (아님 = INVALID_EXTENSION)
빈 객체           INVALID_EXTENSION (둘 중 하나 이상)
명령어 맥락       ui.entry 없음 = INVALID_EXTENSION (UI 자원이 없다)
출력              resources/read 의 그 명령어 UI 자원 content item _meta["openai/ui"] = 선언 값 (적은 키만). 도구 _meta 에는 없다
                  조건 없음 (UI 자원은 MCP Apps 호스트만 읽는다). _meta.ui (csp · permissions 등) 와 별개 키
ChatGPT 동작      생략 = 모든 방식 지원으로 본다. inline · fullscreen 둘 다 = preferred 없으면 fullscreen. _meta["openai/ui"] 자체가 없음 = inline (이전 동작)
                  entrypoint 로 열면 항상 fullscreen (선언과 무관)
checks            UI 자원 content item 의 openai/ui: 모르는 값 · pip · preferred 가 available 밖 = 경고
```

com.openai/onboardingSkill 선언 값 = 묶음에 들어가는 Skill 이름 (프로젝트 `skills/<이름>/`).
설치 뒤 사용자가 Setup 을 누르면 ChatGPT 가 그 Skill 을 새 대화 (설치 중이던 대화면 그 대화) 에서 실행한다.

```ts
plugin: { name: "todo", extensions: { "com.openai": { onboardingSkill: "todo-setup" } } }
```

```text
선언              Agent Skills name 규칙 문자열 (§5.1). 경로가 아니다 (경로는 target 이 만든다)
출력              plugin.json extensions["com.openai"].onboardingSkill = "./skills/<이름>/SKILL.md" (OpenAI 문서: plugin 루트 기준 상대 경로, 묶인 Skill)
존재 검사         --target 묶음에 skills/<이름>/SKILL.md 가 없음 (폴더 없음 · SKILL.md 없음 · INVALID_SKILL) = INVALID_PLUGIN
                  "plugin.json: extensions[\"com.openai\"].onboardingSkill points to ./skills/<이름>/SKILL.md, which is not in the bundle"
서버              handler 없음 (Skill 실행은 호스트)
```

com.openai/settings 선언 값 = OpenAI SettingsReadResult 의 schema · values · layout 그대로 + 도구 이름 (mcp.extensions, §2.4).
ChatGPT 가 plugin 상세 화면에 원시 컨트롤로 그리고, 바뀐 값만 update 도구로 보낸다. 저장은 서버 몫 (원문 "MCP Servers are responsible for persisting settings").

```ts
settings: {
  schema: {
    type: "object",
    properties: {
      hideCompleted: { type: "boolean", title: "Hide completed todos" },
      order: { type: "string", title: "Order", enum: ["added", "open-first"] },
    },
  },
  values: { hideCompleted: false, order: "added" },
  layout: [{ kind: "group", title: "List", items: [{ kind: "property", property: "hideCompleted" }, { kind: "property", property: "order" }, { kind: "tool", tool: "todos.list" }] }],
  // readTool: "settings.read", updateTool: "settings.update"  (기본)
}
```

```text
schema            { type?: "object", properties, required? }. properties 1개 이상. required = properties 의 키 (원문: 그래도 values 는 전부 필요)
property 키       ^[A-Za-z][A-Za-z0-9_]*$
property 값       { type, title, description? } + 타입별 키. 원문 원시 타입만:
                  boolean · string (enum? · minLength? · maxLength? · pattern?) · number · integer (minimum? · maximum? · multipleOf?)
                  그 외 type · 키 = 설정 오류. enum = 비어 있지 않음 · 중복 없음. minLength · maxLength = 0 이상 정수 · min ≤ max.
                  pattern = JS RegExp (u 플래그) 로 컴파일. minimum ≤ maximum. multipleOf > 0
values            기본값. properties 전부 (없음 = 설정 오류 "values.<키> is missing"), 각 값 = 그 property 규칙 통과 (타입 · enum · 범위 · pattern),
                  모르는 키 = 설정 오류
layout            선택. SettingsGroup[] 그대로: { kind: "group", title, items: [{ kind: "property", property } | { kind: "tool", tool, description? }] }
                  property = schema 의 키 · 한 번만 (중복 = 설정 오류). 빠진 property = 호스트가 "Other settings" 그룹 (mext 는 채우지 않는다)
                  tool.title (원문 deprecated, 호스트 무시) = 받지 않는다 (표시 = 참조 도구의 title → annotations.title → name)
                  tool = 같은 서버 도구 이름. 검사 = 서버 생성: 노출 방식 (tools) 의 도구 목록에 없음 · 입력이 {} 를 받지 못함 ·
                  settings 도구 자신 = 시작 실패 ("com.openai/settings: layout tool <이름> …")
readTool · updateTool  선택. 도구 이름 (기본 settings.read · settings.update). 비어 있지 않음 · 서로 다름. 다른 도구 이름과 같음 = 시작 실패
state             mext.config.ts state 필수. 없음 = 설정 오류 "com.openai/settings needs state (state: memoryState() for one process)"
저장              state.store 키 mext:settings:<principal.id> = 기본값과 다른 값만 JSON { <키>: 값 }. ttl = 400일 (update 마다 새로)
                  읽을 때 선언에 없는 키 · 지금 규칙에 맞지 않는 값 = 버린다 (그 키 = 기본값). 형식이 깨진 저장값 = 전부 기본값
                  store 예외 = 도구 오류 EXECUTION_ERROR (값을 바꾸지 않는다)
주체              principal 단위 (ChatGPT 사용자 = 서버 auth 가 정한 principal.id). ANONYMOUS (kind anonymous) = read = 기본값, update = UNAUTHENTICATED
capability        initialize · server/discover capabilities.extensions["openai/settings"] = { readTool, updateTool }.
                  2025 initialize = experimental["openai/settings"] 에도 같은 값 (원문 2025-11-25 예시 위치). 선언 없음 = capability · 도구 없음
read 도구         inputSchema { type: "object", additionalProperties: false } · annotations { title: "Settings", readOnlyHint: true }
                  outputSchema = 원문 예시 그대로 ({ schema: object, values: object, layout: array } · required schema · values)
                  결과 structuredContent = { schema, values (현재 값 전부), layout? } · content = 같은 값 JSON text 1개
                  arguments 에 키가 있음 = INVALID_ARGUMENT
update 도구       inputSchema = { set: { properties (property 규칙, title · description 포함), minProperties 1, additionalProperties false } } (required set)
                  annotations { title: "Update settings", readOnlyHint: false, destructiveHint: false, idempotentHint: true } · outputSchema { values } (원문)
                  set 검사 = values 규칙 + 빈 set · 모르는 키 = INVALID_ARGUMENT (구조화 오류, 아무것도 저장하지 않는다)
                  성공 = 저장 후 structuredContent { values (전부) } · content = JSON text
도구 목록         두 도구 = 모든 주체 · 모든 클라이언트의 tools/list (expose · MCP Apps 판정 대상 아님). 순서 = 명령어 도구 뒤 read · update
                  명령어가 아니다: help · manifest · 고객 CLI · HTTP API · 감사 · instrumentation 에 없다
ctx.settings()    명령어 handler 에서 그 주체의 현재 값 (기본값 포함 전부, Promise). store 예외 = reject
                  MCP 도구 호출 (http · stdio · mext start · handler.js) · HTTP API = 서버 state 의 저장값. 고객 CLI 원격 = 서버 실행이라 같다
                  mext run · 로컬 bin = 그 프로세스 config.state 의 저장값 (memoryState = 기본값). 선언 없음 = {}
```

com.anthropic 기능 = Claude plugin.json 의 Claude 전용 키 (Agent Plugins 공통 필드 밖). 선언 이름 = Claude 문서의 키 이름 그대로 (키 하나 = 기능 하나).
근거 = code.claude.com/docs/en/plugins-reference (2026-12-01 확인) · claude plugin validate 2.1.333 출력.

```ts
plugin: {
  name: "todo", license: "MIT", mcp: { url: "https://todo.example.com/mcp" },
  extensions: {
    "com.anthropic": {
      displayName: "Todo",
      icon: "./assets/icon.png",
      privacyPolicyUrl: "https://todo.example.com/privacy",
      marketplace: { name: "todo-plugins", owner: { name: "Example" } },
    },
  },
}
```

```text
displayName       비어 있지 않은 문자열 → plugin.json displayName (UI 표시 이름. name 대신 보인다)
icon              "./" 경로 (프로젝트 루트 안 · 파일 존재) → 묶음 .claude-plugin/icon.png (원본 확장자 .jpg · .jpeg = icon.jpg,
                  그 밖 = icon.<원본 확장자 소문자>) 로 복사 + plugin.json icon = 그 경로 ("./.claude-plugin/icon.png").
                  원본 경로에는 남기지 않는다 (복사본 하나). 근거 = Claude 디렉터리 Validate 안내 "Icon isn't at .claude-plugin/icon.png …
                  A JPEG goes to .claude-plugin/icon.jpg, with icon in plugin.json set to that path" (2026-12-02 실측)
                  Claude Code 는 읽지 않는다 (Anthropic 디렉터리 목록용). 디렉터리 규칙 (claude plugin validate 원문 "square PNG or JPEG
                  512 to 2048 px on each side, under 2 MB. SVG and WebP are not accepted") 위반 = 경고 PLUGIN_TARGET (--target claude)
documentationUrl · supportUrl · privacyPolicyUrl · termsOfServiceUrl
                  https URL → plugin.json 같은 이름 키 (디렉터리 목록용, Claude Code 는 읽지 않는다)
marketplace       { name, owner?, description? } → .claude-plugin/marketplace.json. 묶음 폴더 (또는 그 내용을 커밋한 저장소) = marketplace
                  name = ^[A-Za-z0-9][A-Za-z0-9._-]*$ · 128자 이하 · .. 없음 · 예약 이름 아님 (아래)
                  owner = { name, email?, url? } (없음 = plugin.author, name 없음 = INVALID_PLUGIN) · description 없음 = plugin.description
                  출력 = { name, owner, description?, plugins: [{ name: <plugin.json name>, source: "./" }] } (plugin 루트 = marketplace 루트)
                  예약 이름 (marketplace-reference "Reserved names" 중 고정 목록) = claude-code-marketplace · claude-code-plugins ·
                  claude-plugins-official · anthropic-marketplace · anthropic-plugins · agent-skills · anthropic-agent-skills · life-sciences ·
                  knowledge-work-plugins · claude-for-legal · claude-for-financial-services · financial-services-plugins · first-party-plugins ·
                  claude-tag-plugins · claude-community · claude-plugins-community · healthcare · anthropic-plugin-directory ·
                  claude-plugin-directory · inline · builtin · skills-dir · synced · claude-plugin-test · claudeai- 접두.
                  사칭 판정 (official-claude-plugins 등) = claude plugin validate 몫 (mext 는 고정 목록만)
verifiedOrganization
                  true → 묶음에 쓰는 것 없음. §5.2 제한 파일 경고를 끈다 (Anthropic 이 Verified 로 표시한 조직). false · 없음 = 경고
서버 · 시험       handler · mockHost 없음 (묶음 출력만)
```

### 3.4 표준 승격

proposed · vendor 기능이 MCP 사양 · 공식 확장에 들어가면 descriptor 만 바꾼다. 명령어 파일 · `mext.config.ts` 는 그대로 동작한다.

```text
1. emit 에 "mcp" 규칙 추가 (표준 출력 위치. 예 entrypoints = _meta.ui.entrypoints, requires = 표준 확장 ID). status standard
2. 표준 선언 위치를 aliases 에 추가 (예 ui.entrypoints 를 deprecated 아닌 별칭으로). extensions["<벤더>"] 선언도 계속 받는다
3. 벤더 emit 은 벤더 호스트가 표준 키를 읽는 것이 확인될 때까지 유지 (둘 다 출력)
4. checks · mockHost 는 두 출력을 모두 본다
```

### 3.5 문서화 전 키 통로 (`manifestExtra` · `interfaceExtra`)

plugin.json 키는 닫힌 목록 (§3.3 interface · §5.2 Claude Fields 표) 이라 클라이언트가 새 필드를 받기 시작해도 mext 업데이트를 기다려야 한다.
통로 = 검사 없이 그대로 내보낼 키를 설정에 적는다. 계기 = Claude 디렉터리 Listing 안내 (2026-12-02 실측, 화면 원문):
"Classification: Filled in automatically after you submit. To set it yourself, add a classification block to plugin.json."
classification 은 공식 문서 (code.claude.com plugins/manifest-reference "Directory listing fields" · plugins/publish ·
claude.com docs plugins/pre-submission-checklist) 에 없고 claude CLI 2.1.334 실행 파일에도 스키마 문자열이 없다 (포털 전용 필드로 보인다).

```ts
plugin: {
  extensions: {
    "com.anthropic": { manifestExtra: { "x-listing": { tier: 1 } } },      // .claude-plugin/plugin.json 최상위
    "com.openai": { manifestExtra: { "x-flag": true },                     // plugin.json extensions["com.openai"]
                    interfaceExtra: { "x-badge": "beta" } },               // plugin.json extensions["com.openai"].interface
  },
}
```

```text
com.anthropic/manifestExtra   { <키>: <JSON 값> } → .claude-plugin/plugin.json 최상위
com.openai/manifestExtra      { <키>: <JSON 값> } → plugin.json extensions["com.openai"] (최상위 아님: Agent Plugins plugin.json 최상위는
                              스키마가 닫혀 있고 벤더 키 자리 = extensions, §5 T1)
com.openai/interfaceExtra     { <키>: <JSON 값> } → extensions["com.openai"].interface (interface 선언이 없으면 통로 키만으로 interface)
키                            비어 있지 않은 문자열. 빈 객체 = 없음과 같다
값                            JSON 값만: 객체 (plain) · 배열 · 문자열 · 유한 숫자 · 불리언 · null. 함수 · undefined · symbol · bigint ·
                              NaN · Infinity · 순환 참조 · Date 같은 plain 아닌 객체 = 설정 오류 INVALID_EXTENSION ("<경로>: not a JSON value")
충돌                          mext 가 아는 키 = INVALID_PLUGIN, 덮어쓰지 않는다. 정식 설정을 쓰라고 안내한다
                              claude = Claude Fields 표 전체 (§5.2, mext 가 만들지 않는 hooks · agents … 포함) · 같은 namespace 내장 기능 이름
                              (marketplace · verifiedOrganization …) · 기능 emit 이 낸 키
                              openai manifestExtra = com.openai 내장 기능 이름 (interface · apps · onboardingSkill …) · 기능 emit 이 낸 키
                              openai interfaceExtra = com.openai/interface 의 키 (§3.3 interface 표)
                              메시지 예 'com.anthropic/manifestExtra: "icon" is a known plugin.json key; use extensions["com.anthropic"].icon'
출력 순서                     정식 키 (지금 순서) 뒤에 통로 키를 사전순 (UTF-16 코드 단위). 선언 순서가 아니라 사전순 = 설정 편집 순서와
                              무관하게 같은 바이트. 값 안의 객체 키 순서 = 선언 그대로 (값은 건드리지 않는다)
경고                          빌드마다 통로 키마다 한 줄, code PLUGIN_PASSTHROUGH:
                              'com.anthropic/manifestExtra: "x-listing" is passed through unchecked (not in the Claude Fields table)'
                              'com.openai/manifestExtra: "x-flag" is passed through unchecked (not a known com.openai key)'
                              'com.openai/interfaceExtra: "x-badge" is passed through unchecked (not a known interface key)'
                              끄는 방법 없음: 문서화되면 mext 가 정식 키로 옮기고 (충돌 오류가 이전을 알린다) 경고가 사라진다
mext test                     단계 1 = 통로 경고를 info 로 (warn 아님: 사용자가 고른 통로). claude 수동 체크리스트 = 통로 키가 있으면
                              "claude plugin validate reports Unrecognized field for passthrough keys (<키>): expected"
```

통로 방식 비교 (결정 근거, 2026-12-02).

```text
                  (a) 새 설정 manifestExtra ←채택  (b) features emit 완화               (c) 둘 다
한 줄로 쓰기      블록 하나 (이번 경우)            defineFeature 선언 ~8줄 + features    (a) 와 같다
내장 승격         선언을 옮긴다. 승격된 키 = 충돌   같은 id 면 선언이 그대로 (§3.2)       (a) · (b) 두 승격 경로를 모두 문서화
                  오류가 정식 설정으로 안내
                  (조용히 바뀌지 않는다)
오타              키마다 빌드 경고 (출력에 보인다)  표 밖 emit 을 경고로 바꾸면 모든       (b) 와 같은 완화
                                                  프로젝트 기능의 닫힌 표 검사가 약해진다
판단              통로 = 일회성 값. 재사용 기능은 지금처럼 features (표 안 키) + 통로 값. 표 밖 emit 오류 (§5.2) 는 유지
```

## 4. MCP 출력 (도구 `_meta`)

```text
계산              Registry 생성 시 scope command 기능마다 emit 규칙 전부 (출력 namespace 순) 의 toolMeta(정규형) → featureMeta
                  [{ feature, namespace, meta, requires? }]. manifest commands[].featureMeta 에 그대로 (mext start · handler.js = 계산하지 않는다)
대상              그 명령어의 자기 도구 (tools: "command" 의 명령어 도구 · execute · split 의 ui 명령어 도구, specs/apps.md §5)
                  자기 도구가 없는 명령어 (dispatcher 로만 부르는 명령어) 에 toolMeta 기능 = INVALID_EXTENSION ("needs its own tool")
병합              도구 _meta 의 최상위 키별로 한 단계 병합. 같은 최상위 키 안의 같은 하위 키를 두 출처가 쓰면 INVALID_EXTENSION
                  mext 예약 키 dev.mext/* = 기능 출력 불가. _meta.ui 안 resourceUri · visibility = 기능 출력 불가 (표준 승격 출력은 그 외 하위 키)
조건 (requires)   tools/list 요청마다 클라이언트 선언으로 판정 (clientInfo 이름으로 판정하지 않는다):
                  2026-07-28 = 요청 _meta 의 clientCapabilities.extensions · 2025 stdio = initialize capabilities.extensions
                  io.modelcontextprotocol/ui = specs/apps.md §7 의 판정 (mimeTypes) · 그 외 ID = extensions[<ID>] 가 객체
                  판정 불가 (2025 HTTP, 요청에 선언 없음) = 출력 (specs/apps.md §7 판정 불가 처리와 같다)
                  조건 불충족 = 그 기능의 키만 뺀다 (도구 · 다른 _meta 는 그대로). tools/call 은 조건과 무관하게 같다
없는 명령어       extensions 없는 명령어 · 프로젝트 = tools/list · manifest 가 지금과 바이트 단위로 같다
UI 자원 출력      resourceMeta 규칙 = featureMeta 항목 { …, on: "uiResource" }. resources/read 의 그 명령어 UI 자원 content item _meta 에 같은 병합 규칙
                  (최상위 키별 한 단계. _meta.ui 안 키 = 기능 출력 불가, 화면 csp · permissions 소유). requires 판정 없음. 도구 _meta 에는 넣지 않는다
                  자기 도구 검사 (INVALID_EXTENSION "needs its own tool") 대상 아님 (UI 자원은 dispatcher 모드에도 있다)
```

## 5. openai target (`mext build --target openai`)

```text
명령              mext build --target openai = mext build (§10 그대로) + .mext/targets/openai/ (plugin 루트)
                  모르는 target = 사용법 오류 (openai · claude · registry · all). plugin 설정 없음 = 사용법 오류
                  --target all = openai (§5) + claude (§5.2) 를 한 번에 (.mext/targets/openai/ · claude/). 두 묶음의 오류를 한 번에 보고,
                  하나라도 오류면 둘 다 쓰지 않는다. registry 는 all 에 들지 않는다 (§5.5). --bundle · --archive = openai 전용 (all · claude · registry 와 함께 = 사용법 오류)
산출물            .mext/targets/openai/
                  ├── plugin.json      $schema · name · version · description · author · homepage · repository · license · keywords ·
                  │                    extensions (com.openai = plugin 기능 emit 병합). 적은 키만, 이 순서
                  ├── mcp.json         plugin.mcp 가 있을 때: { $schema (Agent Plugins mcp 1.0.0), mcpServers: { <mcp.name ?? plugin.name>:
                  │                    { type: "streamable-http", url } } }
                  ├── skills/<이름>/   프로젝트 skills/<이름>/ 폴더 복사 (§5.1 검사 통과 후, 하위 파일 그대로. mext.md §7)
                  ├── README.md · LICENSE   plugin.readme · licenseFile 이 있을 때 (§2.2, 모든 묶음 종류)
                  ├── .app.json        com.openai/apps 선언 시
                  └── assets …         com.openai/interface 경로 필드의 파일
포터블만          .codex-plugin/plugin.json · .mcp.json (점 접두) 은 만들지 않는다. extensions["com.openai"] 가 있으면 .codex-plugin 은 무시된다 (OpenAI 문서)
skills            target 공통 계층 (§5.1). extensions["com.openai"] 에 넣지 않는다 (Agent Plugins = 루트 skills/ 를 찾는다)
출력 형식         JSON = 2칸 들여쓰기 + 끝 줄바꿈. 같은 입력 = 바이트 단위로 같은 산출물 (시각 · 절대 경로 없음)
build 출력        한 줄 "Plugin (openai): .mext/targets/openai/ (<name>@<version>, <n> skills[, mcp.json][, .app.json])"
```

묶음 종류 (`--bundle`). ChatGPT 가 서버에 붙는 길이 둘이라 묶음을 나눈다 (2026-11-30 · 12-01 실측).
같은 서버를 .app.json (등록 연결) 과 mcp.json (묶은 서버) 으로 함께 넣으면 두 번 연결될 수 있다.

```text
명령              mext build --target openai [--bundle upload | --bundle local] [--archive]
                  mext build --target openai --bundle portal [--archive]
                  --bundle · --archive 는 --target openai 와만. --archive 는 --bundle upload · portal 과만. 그 외 = 사용법 오류 (exit 2)
기본 (없음)       선언 그대로 (지금 동작). .app.json 과 mcp.json 이 함께 = 경고 PLUGIN_TARGET ("--bundle upload · --bundle local")
upload            ChatGPT Plugins > Upload plugin (개인 · 작업공간 업로드) 용. .mext/targets/openai-upload/
                  .app.json 있음 (apps 선언 시) · mcp.json 없음 (plugin.mcp 무시: 업로드 묶음의 MCP 설정 = 승인된 조직만, mcp_configuration_excluded)
                  apps 없음 = skills 만 묶음 (경고 없음). skills 0개 = INVALID_PLUGIN (archive_plugin_files_missing)
                  apps id 형식 위반 = INVALID_PLUGIN (§3.3 com.openai/apps)
                  --archive = .mext/targets/openai-upload.zip (ZIP 루트 = plugin 루트, 점 파일 포함)
portal            ChatGPT 공개 디렉터리 제출 (OpenAI 개발자 포털, Skills only) 용. .mext/targets/openai-portal/
                  .app.json 없음 · mcp.json 없음 (app_configuration_excluded · mcp_configuration_excluded). apps · plugin.mcp 선언 =
                  묶지 않고 경고 PLUGIN_TARGET ("… excluded from a Skills only submission"). With MCP 제출 = §9 후속
                  --archive = .mext/targets/openai-portal.zip (upload 와 같은 ZIP 형식 · 업로드 규칙 F3)
                  제출 규칙 (P1) = 아래. 위반 = INVALID_PLUGIN. build 출력 둘째 줄 "Submit: https://platform.openai.com/plugins > Upload new or
                  existing plugin > Submit for review (requires individual or business verification; a draft takes a new ZIP with Upload new
                  version)" (--archive 없음 = 끝에 " · zip the folder, or build with --archive")
                  제출 흐름 (developers.openai.com plugins/deploy/submission, 2026-12-02 확인 + 같은 날 실측) = 포털 → Upload new or existing
                  plugin → Developer identity (개인 · 사업자 인증 필수, 인증 전 진행 불가: 실측 "Identity in review") → ZIP 업로드 → 초안
                  (Review status "Needs attention" · Publication "Not published", 탭 "Metadata & Skills" · "MCPs" 자동 검사 Findings) →
                  고친 ZIP = "Upload new version" (문서 이름 "Upload plugin to fix issues") → "Submit for review"
스킬만 제출 중단  실측 (2026-12-02, korean-writing-editor 1.0.3 초안 Findings, blocking): "We are not accepting more skills-only submissions
                  at this time." 문서 (submission · submission-errors) 에는 없다. --bundle portal 빌드마다 경고 PLUGIN_TARGET:
                  "portal: OpenAI is not accepting skills-only submissions (observed 2026-12-02); use --bundle upload for personal or
                  workspace install (ChatGPT > Plugins > Upload plugin)". 오류가 아니다 (재개 시점 모름). 끄는 방법 없음:
                  재개가 실측되면 경고를 지운다 (§9 스킬만 제출 재개)
카테고리 확인     실측 (같은 초안, info): "We couldn't confirm the selected category. Review the category and make sure the listing clearly
                  explains the plugin's main purpose." 포털의 내용 판단이라 mext 는 검사하지 않는다 (longDescription 이 주 목적을 설명하게)
local             개인 marketplace (ChatGPT Desktop 로컬 설치) 시험용. .mext/targets/openai-local/
                  mcp.json 있음 (plugin.mcp 필수, 없음 = INVALID_PLUGIN) · .app.json 없음 (apps 선언 무시)
                  이름 = <plugin.name>-local (업로드한 같은 이름 plugin 과 설치 · 캐시 · 설정 키가 겹치지 않게), interface.displayName = "<값> (local)"
                  + .mext/targets/openai-local.marketplace.json = 개인 marketplace 파일 (name mext-local, 항목 1개:
                    source { source: local, path: ./.codex/plugins/<이름> } · policy AVAILABLE · ON_INSTALL · category = interface.category ?? Productivity)
                  홈 (~/.codex · ~/.agents) 에 쓰지 않는다. build 출력 = 설치 명령 안내 (복사 · marketplace 병합 · Desktop 재시작)
업로드 규칙 (F3)  submission-errors "ZIP structure and limit errors" · "Plugin root errors" 사본. --bundle upload 에서 검사, 위반 = INVALID_PLUGIN
                  항목 5,000 이하 · 항목 100 MiB 이하 · 풀었을 때 512 MiB 이하 · 경로 20 단 이하 · 앞뒤 공백 없음 ·
                  대소문자 · 유니코드 정규화 (NFC) 후 중복 없음. 압축 100 MB 이하 = --archive 에서
제출 규칙 (P1)    developers.openai.com plugins/deploy/submission · submission-errors "Final directory submission" · "Listing and interface"
                  · "Plugin content" 사본 (2026-12-02 확인). --bundle portal 에서 검사
                  skills 1개 이상 (plugin_runtime_surface_missing) · version = semver x.y.z[-pre][+build] (plugin_version) ·
                  description · author.name 있음 (plugin_description_missing · plugin_author_*) · keywords 25개 이하
                  interface.displayName 30자 · shortDescription 30자 (둘 다 필수) · longDescription 필수 · 4000자 · category 필수 ·
                  logo · composerIcon 필수 (plugin_logo_path_missing · plugin_composer_icon_path_missing) · developerName 80자
                  (없어도 됨: 포털이 인증된 개발자 이름으로 바꾼다, developer_name_defaulted) · capabilities 20개 · 각 120자 ·
                  defaultPrompt 3개 · 각 128자 · 서로 다름 · @ 언급 없음 (plugin_default_prompt_mention · _duplicate) · URL 필드 1024자 ·
                  interface.termsOfServiceURL 필수 (실측: 초안 Findings blocking "Terms of service URL is required.", 2026-12-02.
                  문서 submission-errors 는 URL 을 "Required for remote MCP submissions; optional for ZIP uploads, for skills-only plugins"
                  라 적지만 포털이 막았다 → 실측을 따른다. 메시지 "interface.termsOfServiceURL is required (the portal blocks without it)")
                  privacyPolicyURL · websiteURL · supportURL = 필수 아님 (문서 = skills-only 선택, 실측에서 막히지 않음. 막히면 더한다)
                  글자 수 = 유니코드 코드 포인트. 문자 종류 (character_unsupported) = 검사하지 않는다 (규칙 원문 없음)
                  기본 묶음 · upload = 지금처럼 길이를 검사하지 않는다 (§3.3 "길이 한도")
ZIP 형식          항목 = 파일만 (경로 순), deflate (작아질 때) · 아니면 저장, 시각 1980-01-01 고정, UTF-8 이름. 같은 입력 = 같은 바이트
포털 제출         Skills only = --bundle portal (위). With MCP (원격 서버 + 인증 설정 · 도메인 검증 · 시험 케이스) = §9 후속
```

검사 (T1). 산출물을 쓰기 전에 하고, 위반 = 빌드 오류 `INVALID_PLUGIN` (설정 실수 · 생성기 버그를 모두 막는다).

```text
plugin.json       Agent Plugins 1.0 plugin.schema.json: 최상위 키 = $schema name version description author homepage repository license keywords extensions (닫힌 목록)
                  $schema = https://agent-plugins.org/schemas/1.0.0/plugin.schema.json · name 패턴 · author 키 (name · email · url) · 타입 · extensions 값 = 객체
mcp.json          Agent Plugins 1.0 mcp.schema.json: { $schema, mcpServers } · 서버 = streamable-http { type, url, headers? } (닫힌 키)
인증 표기         mext 가 만드는 서버 = { type, url } 만. extensions (OpenAI 문서의 extensions["com.openai"].auth) 를 내지 않는다
                  문서 · 파서 불일치: OpenAI 문서 (plugins/build/plugins "Configure MCP authentication") = 서버마다 extensions["com.openai"].auth
                  (none · oauth · mixed · api_key). Codex 0.171 (ChatGPT Desktop 로컬 설치) = mcp.json 해석 실패
                  "unknown field `extensions`, expected `url` or `headers`" → 서버를 붙이지 않는다 (2026-12-01 실측, ~/.codex/logs_2.sqlite)
                  인증 없음 = auth 블록 없음. Codex 는 OAuth 메타데이터 (/.well-known/oauth-protected-resource …) 를 직접 찾고, 404 면 인증 없이 initialize
                  (같은 실측). OAuth 서버가 인증 설정 없이 같은 발견으로 붙는지 = 미측정 (§9 포털 제출 묶음)
금지 키           plugin.json 최상위의 interface · apps · skills · mcpServers · hooks (.codex-plugin 형식) = 오류 (위 닫힌 목록 검사와 별도 메시지)
경로              plugin 루트 기준 상대 경로 = "./" 시작 · 루트 안 (Agent Plugins §4.1). emit 파일 · extensions 안 경로 값
스키마 원본       mext 가 사본 규칙을 코드로 가진다 (실행 중 내려받지 않는다. Agent Plugins §5.2 와 같은 원칙)
```

### 5.1 Skill 묶기 · 검사 (target 공통)

프로젝트 `skills/` (mext.md §7) 를 묶음에 복사하고 Agent Skills 명세 (https://agentskills.io/specification) 로 검사한다.
target 과 무관한 모듈 (openai 외 target 이 그대로 쓴다). Skill 을 만들거나 고치지 않는다 (mext.md §9 비목표 "Skill 자동 생성" 유지).

```text
대상              skills/<폴더>/SKILL.md 가 있는 폴더. SKILL.md 없는 폴더 = 경고 (복사하지 않는다). skills/ 없음 = 출력 없음
                  폴더 자체가 제외 패턴에 맞음 = 묶지 않는다 (경고 없음). 점 접두 폴더 = 지금처럼 건너뛴다
복사              폴더 하위 중 제외되지 않은 파일 그대로 (바이트 동일). 심볼릭 링크 · 루트 밖으로 해석되는 경로 = 오류
                  제외된 파일 · 폴더는 읽지 않는다 (그 아래 심볼릭 링크 = 검사 없음. 예 pnpm node_modules)
제외              기본 제외 목록 + skills.exclude (§2.5). 기본 목록 (끌 수 없다):
                    .*                점 접두 파일 · 폴더 (어느 깊이든): .gitignore · .DS_Store · .git/ · .env …
                    node_modules/  __pycache__/  *.pyc
                    */evals/          Skill 루트의 evals 폴더 (skill-creator 평가 파일)
                  SKILL.md 가 제외됨 (폴더는 아님) = INVALID_SKILL ("SKILL.md cannot be excluded")
                  upload ZIP 의 "점 파일 포함" (§5) = plugin 루트의 생성 파일 (.app.json · .claude-plugin/) 기준이고 그대로다
제외 참조         SKILL.md 본문이 가리키는 경로가 제외됨 = 경고 SKILL_EXCLUDED_REF ("<폴더>/SKILL.md: <경로> is excluded (<패턴>)")
                  검사 대상 = 상대 링크 [..](경로) · ![..](경로) 와 인라인 코드 `경로` (공백 없는 경로 모양 토큰). 펜스 코드 블록은 보지 않는다
                  URL (scheme:) · # 앵커 · / 절대 · 폴더 밖 (../) = 보지 않는다. #조각 · ?질의 제거, ./ 정규화
                  경로 = 제외된 파일, 또는 폴더인데 그 아래 묶이는 파일이 없음 = 경고. 원본에 없는 경로 = 판정 없음 (이 검사의 범위 밖)
frontmatter       파일 첫 줄 --- 부터 다음 --- 까지. 없음 = 오류
                  읽기 = YAML 부분 집합: key: 값 (평문 · 따옴표 문자열) · metadata 아래 한 단계 들여쓴 key: 값. 그 외 구문 = 오류 (읽지 못함)
name              필수. 1 ~ 64자 · a-z 0-9 - 만 · 양끝 - 없음 · -- 없음 · 폴더 이름과 같다
description       필수. 1 ~ 1024자 (공백만 = 없음)
compatibility     선택. 1 ~ 500자
metadata          선택. 문자열 → 문자열 맵
license · allowed-tools   선택. 문자열
그 외 키          경고 (명세 밖 필드)
위반              오류 = 빌드 오류 INVALID_SKILL (폴더 · 필드 · 이유) · mext test 단계 1 fail
명령어 참조       본문의 인라인 코드 `a.b` (점 구분 kebab-case) 중 첫 세그먼트가 Registry 네임스페이스인데 명령어 · 별칭이 아님 = 경고 SKILL_COMMAND_REF
                  (명령어 이름이 바뀐 뒤 남은 Skill 지침을 찾는다. 판정만, 고치지 않는다). plugin 전용 프로젝트 (§5.3) = Registry 없음 → 하지 않는다
```

제외 방식 비교 (결정 근거, 2026-12-02).

```text
                  (a) 설정 exclude 만        (b) 폴더 ignore 파일 (.skillignore)   (c) 기본 목록 + (a)  ← 채택
다른 도구         없음 (mext 설정)           읽는 도구 없음: Agent Skills 명세 ·   기본 목록 = skill-creator package_skill.py 의
                                             Claude · Codex · skill-creator 모두     제외 (__pycache__ · node_modules · *.pyc ·
                                             모른다                                  .DS_Store · 루트 evals) + 점 파일 전반
결정적 출력       설정 = 입력. 같은 입력 =   파일도 입력이라 결정적이지만, ignore     설정 + 코드의 고정 목록. git 상태 · .gitignore ·
                  같은 바이트                파일 자체를 또 제외해야 한다             환경에 기대지 않는다
쓰는 사람         .DS_Store 같은 흔한 파일   Skill 마다 파일. 프로젝트 공통 규칙을     흔한 개발 파일은 설정 없이 빠지고, 프로젝트
                  을 프로젝트마다 적는다     반복한다                                고유 폴더 (docs · tests) 만 적는다
Agent Skills      명세는 Skill = SKILL.md + 선택 scripts/ · references/ · assets/ · 그 밖 파일 허용, 배포 · 제외 규칙은 정하지 않는다.
                  제외 = 배포 묶음의 일 (원본 Skill 은 그대로) 이라 명세와 충돌하지 않는다. 묶음 안 Skill 은 여전히 명세를 지킨다
```

점 파일 기본 제외 (결정). Agent Skills 구조에 점 파일 자리가 없고, macOS .DS_Store · .gitignore · .env 가 사용자에게 가는 묶음에
섞이는 것이 더 큰 위험이다. 점 파일이 필요한 Skill = 후속 (§9 skills.include).


### 5.2 claude target (`mext build --target claude`)

Claude plugin (code.claude.com plugins-reference · claude.com docs plugins/build · platform-support, 2026-12-01 확인).
같은 폴더를 Chat (claude.ai) · Cowork · Claude Code 가 모두 설치하는 구성만 만든다: Skill + 고정 URL 원격 MCP 서버.

```text
명령              mext build --target claude = mext build + .mext/targets/claude/ (plugin 루트). plugin 설정 없음 = 사용법 오류
산출물            .mext/targets/claude/
                  ├── .claude-plugin/plugin.json        name · displayName · version · description · author · homepage · repository ·
                  │                                     license · keywords · icon · documentationUrl · supportUrl · privacyPolicyUrl ·
                  │                                     termsOfServiceUrl. 적은 키만, 이 순서 (Claude Fields 표 순서. 기능 emit 키도 이 표에서)
                  ├── .claude-plugin/marketplace.json   com.anthropic/marketplace 선언 시 (§3.3)
                  ├── .mcp.json        plugin.mcp 가 있을 때: { mcpServers: { <mcp.name ?? plugin.name>: { type: "http", url } } }
                  ├── skills/<이름>/   §5.1 그대로
                  ├── README.md · LICENSE   plugin.readme · licenseFile 이 있을 때 (§2.2)
                  └── .claude-plugin/icon.png (또는 icon.jpg)   com.anthropic/icon 파일 (§3.3)
만들지 않음       bin/ (Chat · Cowork 가 plugin 설치를 거부) · hooks · agents · commands · userConfig · stdio MCP 서버 (Chat 이 무시) ·
                  $schema (Claude 공식 스키마 URL 없음) · .mcp.json headers (설치하는 모든 사람에게 가는 파일, 비밀 값 금지)
공통 필드         plugin 설정 그대로. author = Claude 는 name 필수 (author 에 name 없음 = INVALID_PLUGIN)
기능 emit         com.anthropic (기본 target claude) 의 manifest = plugin.json 최상위에 병합. 공통 필드 키 · 같은 키 두 번 = INVALID_PLUGIN
통로 키           com.anthropic/manifestExtra (§3.5) = 정식 키 뒤 사전순. 아래 Fields 표 검사에서 빠지고 PLUGIN_PASSTHROUGH 경고
                  다른 namespace 의 emit 은 쓰지 않는다 (extensions["com.openai"] 는 openai 묶음만)
출력 형식         §5 와 같다 (2칸 들여쓰기 + 끝 줄바꿈, 같은 입력 = 같은 바이트)
build 출력        "Plugin (claude): .mext/targets/claude/ (<name>@<version>, <n> skills[, .mcp.json][, marketplace.json])"
                  + "Try: claude --plugin-dir <dir> · claude plugin validate <dir>/.claude-plugin/plugin.json" (marketplace.json 이 있으면
                  + "claude plugin marketplace add ./<dir>"). 홈 (~/.claude) 에 쓰지 않는다
```

검사 (T2). 쓰기 전, 위반 = 빌드 오류 `INVALID_PLUGIN` · 경고 = `PLUGIN_TARGET`.

```text
plugin.json       최상위 키 = Claude Fields 표 (닫힌 목록. 모르는 키 = Claude 가 버리고 validate 가 경고 → mext 는 오류) · 문자열 값 타입 ·
                  homepage = URL 로 읽힘 · author.name 비어 있지 않음 · keywords 문자열 배열
name              Agent Plugins 패턴 (§2.2) 통과 후 Claude 예약 규칙 (plugins-reference "name", 대소문자 무시 · 구분자 연속 = 하나):
                  claude- · anthropic- · anthropics- · cc-plugin- 접두 · claude · anthropic · anthropics · claude-code · claude-mods ·
                  official 이 claude · anthropic 옆 = INVALID_PLUGIN. 그 외 claude · anthropic · anthropics 단어 = 경고
경로 값           plugin.json 의 "./" 문자열 = 루트 안 · 묶음에 있는 파일 (§5 경로와 같은 규칙). 끝 "/" = 폴더 (Claude 컴포넌트 경로
                  "./styles/"), 그 아래 파일이 묶음에 있으면 통과
.mcp.json         서버 = { type: "http", url } (닫힌 키). url = 절대 URL
                  url 이 loopback http = 경고: Chat · Cowork 는 Anthropic 서버에서 연결하므로 (mcp.md "claude.ai connectors connect from
                  Anthropic's servers") Claude Code 에서만 붙는다. 공개 주소 = https
파일              bin/ 아래 파일 = INVALID_PLUGIN (Chat · Cowork "Can't be installed"). 파일 5,000 이하 · 합계 200 MB 이하
                  (Chat · Cowork plugin 한도, platform-support) 밖 = INVALID_PLUGIN
icon              §3.3 com.anthropic/icon 디렉터리 규칙 = 경고
제한 파일         Claude 디렉터리는 Verified 조직이 아니면 허용 목록 밖 파일 (스크립트 · 프로그램 …) 을 받지 않는다 (blocking
                  "Files outside the allowed list accepted only from Verified organizations"). 로컬 validate --profile directory 는 잡지 않는다.
                  묶음 파일 중 아래에 걸리면 경고 PLUGIN_TARGET 하나 (파일 목록 정렬, 5개까지 + "and <n> more") + 대안:
                    확장자 허용 목록 밖: 허용 = .md .markdown .txt .json .yaml .yml .png .jpg .jpeg .gif .webp .ico
                                        + 확장자 없는 LICENSE · LICENCE · NOTICE · COPYING (대소문자 무시)
                    이름이 패키지 목록 · 빌드 · 지침 파일과 같음 (허용 확장자여도): package.json · package-lock.json · requirements.txt ·
                                        CLAUDE.md · AGENTS.md (Validate 안내 "If a file only shares its name with a package list, a build file,
                                        or an instruction file, rename it")
                    원본 파일에 실행 비트 (skills/ 파일, POSIX)
                  메시지 = "<n> file(s) the Claude directory accepts only from Verified organizations: <목록>. Exclude them from the claude
                  bundle (skills.targets.claude.exclude) or from every bundle (skills.exclude); a Verified organization can set
                  extensions["com.anthropic"].verifiedOrganization: true". plugin 루트 생성 파일 (.claude-plugin/ · .mcp.json) 은 보지 않는다
                  근거 = 실측 + 추정: 2026-12-02 korean-writing-editor 제출 (dist @ 8ba1940) 에서 skills/…/scripts/preservation_check.py 가
                  blocking. 허용 목록 원문 = 공식 문서 없음. 확장자 목록 = 같은 차단을 받은 공개 저장소들의 보고 (GitHub PR, 2026-12-02 검색)
                  기반 추정이라 실측이 바뀌면 고친다. 빌드 오류가 아닌 경고 (Verified 조직 · 디렉터리 외 배포 = 문제 없음)
README.md         plugin.readme 의 단어 (공백으로 나눈 토큰) 40개 미만 = 경고 ("Claude directory needs at least 40 words").
                  readme 없음 = 경고 없음 (지금 묶음 유지. claude plugin validate --profile directory 가 README_MISSING 으로 알린다)
marketplace.json  name · 예약 이름 (§3.3) · owner.name · plugins[0] = { name: plugin.json name, source: "./" } (불일치 = INVALID_PLUGIN) ·
                  description 없음 = 경고 (validate 경고와 같은 내용)
디렉터리 안내      Claude 디렉터리 Validate (2026-12-02 실측) 의 조치 불필요 항목 = mext 가 고치지 않는다:
                  "Unrecognized field in plugin.json" (documentationUrl · supportUrl · privacyPolicyUrl 등 목록용 필드: 원문 "unless it's
                  a listing field that only the directory reads") · "Field from another tool's manifest: icon" ("No action needed") ·
                  "Images and fonts passed without a code check" (info)
제출 브랜치       Claude 디렉터리 제출 = 저장소 + Branch. 기본 브랜치가 개발 프로젝트 (루트에 .claude-plugin/plugin.json 없음) 면
                  묶음만 커밋한 브랜치 (예 dist = .mext/targets/claude 내용) 를 지정한다. 포털 "Auto-publish passing versions" =
                  추적 브랜치에 새 커밋이 생겨 검사를 통과하면 자동 공개
                  제출 시 "The connected GitHub account can't push to this repository" = 저장소 admin 이어도 claude.ai 의 저장소 접근 확인
                  (실측: desktop app 에서 저장소 검증 후 해소, 2026-12-02) 이 필요하다. mext 범위 밖 (기록만)
claude CLI        mext build 는 실행하지 않는다. mext test --target claude 단계 3 (§6.1) · 저장소 시험 (tests/target-claude.test.ts) =
                  PATH 에 claude 가 있으면 생성 묶음에 claude plugin validate (plugin.json · marketplace.json) 실행, 없으면 skip
```

### 5.3 plugin 전용 프로젝트 (commands 없음)

MCP 명령어 없이 Skill 만 배포하는 프로젝트. 묶음 구성은 지금 규칙 그대로다: openai upload 의 "apps 없음 = skills 만 묶음" (§5),
claude 의 .mcp.json 선택 (§5.2). 이 절은 서버 산출물이 없는 빌드 · 명령의 동작만 정한다.

```text
판정              plugin 설정 있음 · commandsDir 폴더 없음 · resourcesDir · promptsDir · routesDir 폴더 없음 · cli · api 설정 없음
                  하나라도 아니면 지금과 같다 (commandsDir 없음 = COMMANDS_DIR_MISSING). 빈 commands/ 는 plugin 전용이 아니다
                  plugin 설정 없음 + commands/ 없음 = 지금처럼 COMMANDS_DIR_MISSING
mext build        --target 필요. 없음 = 사용법 오류 (exit 2) "no commands/: this project only builds plugin bundles. Use --target openai, claude or all"
                  --target = plugin 묶음만 만든다: .mext/targets/** (+ ZIP · marketplace 옆 파일). 서버 산출물 (manifest.json · server.js ·
                  handler.js · package.json · config.js · commands/ · chunks/) 을 만들지 않는다. .mext/ 정리 규칙은 같다 (dev/ 외 삭제)
                  rolldown 을 쓰지 않는다 (번들 없음 → 설치 안내 오류 없음) · UNDECLARED_DEPENDENCY 경고 없음 (외부로 남길 import 가 없다)
                  ENTRYPOINT_LABEL · SKILL_COMMAND_REF = 명령어가 없어 하지 않는다
                  출력 = 묶음 줄 + 다음 단계 안내만 ("Built …" 줄 · 명령어 표 · Start: 없음). 예 (--target all):
                    Plugin (openai): .mext/targets/openai/ (demo-plugin@1.0.0, 1 skill)
                    Plugin (claude): .mext/targets/claude/ (demo-plugin@1.0.0, 1 skill, marketplace.json)
                    Try: claude --plugin-dir .mext/targets/claude · claude plugin validate … · claude plugin marketplace add ./.mext/targets/claude
                  API = buildPlugin(options) → { outDir, files, warnings, target?, targets } (plugin 전용 프로젝트가 아님 = Error).
                  buildProject = 서버 빌드 그대로 (BuildResult.manifest 필수 유지, plugin 전용 프로젝트 = COMMANDS_DIR_MISSING)
mext dev · serve  시작 실패 exit 1: "error: no commands/: this project only builds plugin bundles (mext build --target all · mext test --target all)"
                  (--stdio 포함). 서버를 띄우지 않는다. mext dev 감독 프로세스는 사용자 코드를 읽지 않으므로 첫 서버 자식이 판정해 알린다
                  (dev 실행 중 commands/ 를 지운 경우 = 지금처럼 로드 오류, 이전 자식이 계속 처리)
mext start        지금과 같다 (.mext/ 만 읽는다. manifest.json 없음 = "mext build 먼저" 오류). 소스를 읽어 판정하지 않는다
mext test         단계 1 (산출물) · codex · claude validate · 수동 체크리스트 = 그대로. 명령어 참조 · entrypoint 판정 = 하지 않는다
  --target        시험 대상 서버: --url · MEXT_URL 이 있으면 지금처럼 그 서버를 점검한다 (plugin.mcp 서버 확인 용도)
                  없으면 서버 점검 · 모의 호스트 = skip, 항목 info "plugin-only project (no commands/): no MCP server to check"
                  (mext dev 잠금을 찾지 않는다 · 대상 없음 사용법 오류 없음). 보고서 url · profile = 없음 (사람용 "-")
                  openai 수동 체크리스트 = apps · plugin.mcp 가 없으면 연결 항목 대신 "ChatGPT: upload the plugin (Plugins > Upload plugin);
                  the skills answer in a chat" + "ChatGPT public directory: https://platform.openai.com/plugins > Upload new or existing plugin
                  (mext build --target openai --bundle portal --archive; requires individual or business verification). OpenAI is not accepting
                  skills-only submissions (observed 2026-12-02)" (§5 스킬만 제출 중단)
그 외 명령        mext run · types · openapi · inspect 등 = 지금과 같다 (명령어가 필요한 명령)
```

### 5.4 CI 에이전트가 묶음을 받아 쓰기 (버전 고정)

CI 에서 도는 에이전트 (claude-code-action · gh-aw) 가 mext 묶음을 받아 쓰는 방법. mext 기능이 아니라 안내다 (산출물은 §5.1 · §5.2 그대로).
push · 태그 · 릴리스는 사용자 몫이다 (§7 배포). 출처 = 아래 각 항목의 파일 · 버전 (2026-12-05 확인).

```text
배포 단위         묶음 (.mext/targets/claude 내용) 만 담은 저장소 또는 브랜치 (예 dist, §5.2 제출 브랜치) 에 태그를 단다.
                  원본 skills/ 가 아니라 묶음을 가리켜야 제외 규칙 (§5.1 기본 · skills.exclude · skills.targets) 이 적용된 파일을 받는다
claude-code-      입력 plugin_marketplaces (줄마다 하나) · plugins (줄마다 <plugin>@<marketplace>). 실행 순서 = marketplace 전부
action            claude plugin marketplace add <값> → plugins 마다 claude plugin install <값> (첫 실패에서 중단)
                  marketplace 값 = https://…​.git URL (정규식 ^https://….git$) 또는 로컬 경로 (./ · ../ · / · 드라이브 문자로 시작).
                  URL 에 ref 를 적을 수 없다 → 기본 브랜치를 받는다. 버전 고정 = actions/checkout 으로 묶음 저장소를 태그로 받은 뒤 로컬 경로
                  (출처: anthropics/claude-code-action action.yml · base-action/src/install-plugins.ts, main 55f40d5 2026-12-04)
  PR 실행         쓰기 권한 없는 작성자의 PR 에서는 입력이 가리키는 checkout 안 경로 (plugin_marketplaces 의 로컬 경로 포함) 를 기준 브랜치
                  것으로 되돌린다. 저장소 루트 전체가 plugin 이 되면 ("." 대상) 중단: "The workflow takes a plugin from the whole repository …
                  Put the plugin in a subdirectory, or set restrict_untrusted_prs to false." (src/github/operations/config-paths.ts, 같은 커밋)
                  확인 필요: 별도 checkout 한 묶음 경로 (작업 저장소 git 에 없는 하위 폴더) 는 되돌릴 대상 파일이 없어 그대로 쓰일 것으로 보이나
                  실측 전이다 (코드 읽기 기반 추정)
gh-aw             워크플로 frontmatter skills: ["owner/repo/<경로>@<태그 | 브랜치 | 40자 SHA>"] 또는 로컬 경로 (@ 없음).
                  원격 ref = 컴파일 때 SHA 로 고정, ref 생략 (owner/repo@) = 고정 안 함 + 컴파일 경고 (main_workflow_schema.json, v1.4.6)
                  실행 = gh skill install owner/repo <경로> --pin <ref> --agent <엔진> --dir <엔진 skills 폴더> --force,
                  로컬 = gh skill install <경로> <마지막 이름> --from-local … (actions/setup/js/install_frontmatter_skills.cjs, v1.4.6).
                  gh ≥ 2.90.0 (pkg/constants GhSkillsMinVersion, v1.4.6)
                  묶음 저장소의 Skill 경로 = skills/<이름> → skills: ["owner/<묶음 저장소>/skills/<이름>@v1.2.0"]
                  실측 (gh 2.106.1, 2026-12-05): gh skill install <묶음>/skills/<이름> <이름> --from-local --dir <폴더> = <폴더>/<이름>/ 에
                  SKILL.md + 참조 파일 그대로 (examples/12 묶음). 원격 --pin 경로 = 확인 필요 (push 한 묶음 저장소 필요)
불림 여부         CI 에서는 Skill 이 자동으로 불리지 않을 수 있다 (모델 판단). 워크플로 지시문 (prompt · 본문) 에 Skill 이름과 검사 명령
                  (예 "Use the <skill> skill, then run <bin> check") 을 직접 적는다. 확인 필요: 엔진별 자동 호출 여부는 실측 전
```

예시 (claude-code-action, 묶음 저장소 acme/docs-kit-dist 의 태그 v1.2.0):

```yaml
steps:
  - uses: actions/checkout@v4
  - uses: actions/checkout@v4
    with:
      repository: acme/docs-kit-dist
      ref: v1.2.0
      path: .ci/docs-kit           # 작업 저장소 안 하위 폴더 (루트 "." 아님)
  - uses: anthropics/claude-code-action@v1
    with:
      plugin_marketplaces: ./.ci/docs-kit
      plugins: portable-docs@docs-platform   # <plugin.name>@<marketplace.json name>
      prompt: Use the portable-docs skill to review docs/, then run docs-kit check docs.
```

예시 (gh-aw):

```yaml
---
skills:
  - acme/docs-kit-dist/skills/portable-docs@v1.2.0
---
Use the portable-docs skill to review docs/ in this pull request.
```

### 5.5 registry target (`mext build --target registry`)

공식 MCP Registry (https://registry.modelcontextprotocol.io) 게시용 `server.json`. 새 입력을 더하지 않는다:
plugin 설정 (§2.2) · mcp.icons · 확장 선언의 표시 이름만으로 만든다. 스키마 = 저장소 modelcontextprotocol/registry 의
`docs/reference/server-json/` 의 안정 버전 **2025-12-11** (`https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json`,
2026-12-10 확인. 같은 폴더의 CHANGELOG 최신 날짜 항목 = 2025-12-11, 그 위 "Draft" 는 미공개 변경이라 따르지 않는다).
사본 = tests/fixtures/registry/server.schema.2025-12-11.json (출처 · 해시 = 같은 폴더 SOURCE.md).

```text
명령              mext build --target registry = mext build + .mext/targets/registry/server.json. plugin 설정 없음 = 사용법 오류
                  --bundle · --archive 와 함께 = 사용법 오류. 별도 CLI 명령 없음 (publish · login 을 하지 않는다, §7)
all 과의 관계     --target all = openai + claude 만 (결정). registry 는 --target registry 로만 만든다.
                  이유: server.json 은 Registry 의 필수 입력 (저장소 · 도메인으로 정한 namespace, 100자 이하 description, 공개 mcp.url) 이
                  클라이언트 plugin 묶음에는 없던 조건이라 all 에 넣으면 기존 프로젝트의 --target all 이 새 오류로 깨진다 (§8)
산출물            .mext/targets/registry/server.json 하나. 키 순서 = $schema name title description version websiteUrl repository icons remotes
                  (있는 것만). 2칸 들여쓰기 + 끝 줄바꿈, 같은 입력 = 같은 바이트 (§5)
build 출력        "Registry (registry): .mext/targets/registry/ (<name>@<version>, server.json)" + "Check: mext test --target registry ·
                  Publish (you run it): mcp-publisher login <github | dns | http> && mcp-publisher publish". 게시 명령은 안내만 한다
```

스키마 필드 ↔ 기존 메타데이터 (차이표). 열 = 스키마 필드 · 필수 · 채우는 곳 · 못 채울 때.

```text
$schema            선택   고정 "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json"
name               필수   "<namespace>/<plugin.name>". 스키마 pattern ^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$ · 3~200자.
                          plugin.name (소문자 · 숫자 · . · -) 은 뒤 절반 패턴 안. namespace (역도메인) = 아래 규칙, 못 정함 = 오류
title              선택   extensions["com.anthropic"].displayName, 없으면 extensions["com.openai"].interface.displayName. 없음 = 키 없음.
                          100자 초과 = 오류
description        필수   plugin.description. 없음 = 오류. 100자 초과 (코드 포인트) = 오류 (자르지 않는다: 의미를 바꾸므로 설정에서 줄인다.
                          다른 target 의 description 은 길이 제한이 없어 기존 값이 넘을 수 있다)
version            필수   plugin.version (없으면 package.json version, §2.2). 없음 = 오류. 범위 (^ ~ > < = * x) · "latest" · 공백 = 오류
                          (스키마 설명: 정확한 버전만, 범위 거부). 255자 이하
websiteUrl         선택   plugin.homepage. URL (http · https) 아님 = 경고 후 키 없음
repository         선택   plugin.repository 가 github.com · gitlab.com URL 이면 { url, source: "github" | "gitlab" } (url 은 https://<호스트>/<owner>/<repo> 두 구간만:
                          .git · 끝 / · 그 뒤 경로 (/tree/main 등) 는 뺀다. namespace 도 같은 두 구간 기준)
                          그 외 호스트 · URL 아님 = 경고 후 키 없음 (source 를 모른다). id (호스트의 저장소 번호) · subfolder = 채우지 않는다
                          (id = 호스트 API 조회가 필요해 mext 가 네트워크를 쓰지 않는다. 필요하면 server.json 을 직접 고쳐 게시)
icons              선택   mcp.icons 중 https URL (255자 이하) 만 { src, mimeType?, sizes?, theme? }. data: URI · 상대 경로 (mext 가 서버에
                          인라인하는 형태) 는 Registry 가 https 만 받아 뺀다. 255자 초과도 뺀다 = 하나라도 빠지면 경고 하나
                          ("<n> of <m> mcp.icons left out: the Registry takes https URLs (255 characters at most), …").
                          mimeType 이 스키마 enum (png · jpeg · jpg · svg+xml · webp) 밖 · sizes 가 "WxH" · "any" 밖 = 그 필드만 뺀다
remotes            필수*  plugin.mcp.url → [{ type: "streamable-http", url }]. url = http(s). 없음 = 오류 (packages 도 못 만들어 * 둘 중 하나가
                          없다). loopback · http 주소 = 경고: Registry 에 공개 주소가 아니면 쓸모없다 (게시 때 거부되는지 미확인, 경고만)
packages           선택   만들지 않는다. mext 서버는 배포 주소로 쓰는 원격 서버이고 mext 가 npm · PyPI · OCI 패키지를 게시하지 않는다
                          (registryType · identifier · version · transport 를 알 수 없다). stdio 패키지 게시 = 후속 (§9)
_meta              선택   만들지 않는다 (publisher-provided 메타데이터는 게시 도구 · 사용자 몫)
```

namespace (name 앞 절반) = 아래 순서로 첫 번째. 결정적이며 네트워크를 쓰지 않는다. 소유 확인 = Registry 가 게시 때 한다 (mext 는 확인하지 않는다).

```text
1. plugin.repository 가 https://github.com/<owner>/<repo> (.git · 끝 / 허용) → io.github.<owner>   (owner = URL 그대로, 대소문자 변환 없음.
   Registry 의 비교 규칙 미확인). 게시 = mcp-publisher login github
2. plugin.homepage 의 호스트가 도메인 (점이 있고 IP · localhost 아님, github.com · gitlab.com 아님) → 호스트를 거꾸로 (www. 는 뺀다)
   예: https://example.com → com.example, https://mcp.example.com → com.example.mcp. 게시 = login dns · http (도메인 소유 증명)
   .local · .internal 같은 비공개 이름도 막지 않는다. 도메인 소유 확인은 게시 때 Registry 가 한다
3. 둘 다 아님 = 오류 INVALID_PLUGIN: "registry: the server name needs a namespace: set plugin.repository (https://github.com/<owner>/<repo>)
   or plugin.homepage (a domain you own)"
```

검사 (T3). 쓰기 전에 하고, 위반 = 빌드 오류 `INVALID_PLUGIN`. 두 층이다:

```text
입력 층     생성에 필요한 메타데이터 (위 표의 "오류" 항목) 가 없으면 생성하지 않고 plugin.<필드> 를 짚는 메시지로 보고 (예
            "registry: plugin.description is required (the Registry needs 1~100 characters)")
출력 층     생성한 server.json 을 스키마 규칙으로 다시 검사 (생성기 버그 · 길이 · 형식 위반을 막는 안전망): 필수 키 · 타입 · 문자열 길이 ·
            pattern · enum · 배열 항목 · 모르는 키 (스키마는 닫지 않지만 mext 는 위 표의 키만 낸다) 없음.
            구현 = 직접 검사 코드 (의존성 추가 없음). 공식 스키마 사본과 같은 판정인지는 저장소 시험이 사본으로 확인한다
스키마 원본  mext 가 규칙을 코드로 가진다 (실행 중 내려받지 않는다, §5 와 같은 원칙). 스키마 버전을 올릴 때 = 사본 · SOURCE.md · 코드 · 이 절의
            날짜를 함께 바꾼다
```

### 5.6 사용 예

```jsonc
// mext.config.ts plugin: { name: "todo", version: "0.1.0", description: "Todo list with a view",
//                          repository: "https://github.com/acme/todo", mcp: { url: "https://todo.acme.dev/mcp" } }
{
  "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  "name": "io.github.acme/todo",
  "description": "Todo list with a view",
  "version": "0.1.0",
  "repository": { "url": "https://github.com/acme/todo", "source": "github" },
  "remotes": [{ "type": "streamable-http", "url": "https://todo.acme.dev/mcp" }]
}
```

## 6. `mext test --target openai · claude · registry · all`

```text
명령              mext test --target openai [--url <MCP URL>] [--as <프로필>] [--events-as <a>,<b>] [--json] [--no-codex] [--baseline <file>]
                  mext test --target claude | all [--url] [--as] [--events-as] [--json] [--no-codex] [--no-claude] [--no-install] [--baseline <file>]
                  mext test --target registry [--json] [--baseline <file>]   (§6.2)
                  --target claude = §6.1 · --target all = openai 단계 다음 claude 단계 (한 보고서, 단계마다 target 필드)
                  --no-codex = openai 4 단계 skip · --no-claude = claude 3 단계 · 4 단계의 claude 항목 skip · --no-install = claude 4 단계 skip
                  (해당 target 이 아니면 무시)
대상              mext inspect 와 같다: --url > MEXT_URL > 이 프로젝트의 mext dev (specs/inspector.md §3). 프로필 = inspect/profiles.json
                  plugin 설정 · 카탈로그 = 이 프로젝트 (mext.config.ts)
단계              1. 산출물: §5 생성을 메모리에서 + T1 검사 (.mext/ 를 쓰지 않는다). 통로 경고 PLUGIN_PASSTHROUGH (§3.5) = info
                  2. 서버 점검: MCP Apps 를 선언한 클라이언트 (ChatGPT 와 같은 선언) 로 tools/list → 도구마다 출력이 있는 기능의 checks
                     (_meta.ui.resourceUri 가 있으면 그 UI 자원을 read 해 resource 로 넘긴다)
                  3. 모의 호스트: 기능 mockHost 동작. call = 그 프로필로 tools/call (MCP Apps 선언, 실서버 경로: expose · scopes · authorize ·
                     needsApproval · 감사 그대로) → 결과 ok · 오류 code (reason). 화면이 있으면 UI 자원 read (mimeType)
                     대상이 이 프로젝트의 mext dev 면 감사 이벤트를 trace ID 로 잇는다 (inspector.md §6)
                     hostContext = 호스트가 화면에 줄 값 표시 (예 openai/deepLink). 화면 실행은 하지 않는다 (mext inspect ui 의 Host 탭)
                     file entrypoint = FileInput { file: { name: "sample<첫 확장자>", resourceUri: "host-resource://mext-test/sample<확장자>" } } 로 call
                     (호스트가 가로채는 resourceUri 는 서버에 read 하지 않는다)
                  4. codex (선택): PATH 에 codex 가 있으면 임시 CODEX_HOME · 임시 marketplace (.agents/plugins/marketplace.json + plugins/<name>)
                     로 codex plugin marketplace add <root> · list 를 실행해 인식 여부 확인. 사용자 codex 설정을 바꾸지 않는다.
                     없음 · --no-codex = skip 표시
                     entrypoint 표시 (title · icons · serverInfo.icons) = §3.3 "entrypoint 표시" 판정
                  5. events: MCP Events 설정 (specs/mext.md §11.3) 을 실호스트 없이 점검. 아래 'events 단계'
                  6. 수동 체크리스트: ChatGPT 에서만 확인되는 항목 (등록 · 설치 · entrypoint 표시 (실제 title · 아이콘) · 제출 길이 한도 · apps id 형식 ·
                     onboarding Setup 실행 · 표시 방식). file entrypoint = ChatGPT Desktop 전용 (Web · iOS · Android 미지원) 표기
결과              단계마다 pass · fail · skip · 항목 줄. exit 0 = fail 없음 · 1 = fail 있음 · 2 = 사용법 오류
                  모의 호스트 호출의 거부 (PERMISSION_DENIED · APPROVAL_REQUIRED 등) = fail 아님, 결과 그대로 표시 (서버가 정한 경계)
                  checks 경고 = warn (exit 0)
--json            { target, url, profile, ok, steps: [{ name, status, items: [...] }] }
                  name = artifacts · server · mock-host · codex · events · manual (openai), artifacts · server · claude · install · manual (claude)
--baseline <file> 기준 결과와 비교 (회귀 시험). file = 같은 명령의 --json 출력 그대로. 갱신 = 다시 --json > file
                  비교 = target · profile · steps (name · status · items 의 status · tool · message · code · audit), 순서 포함
                  제외 = url · ok · traceId · baseline (실행마다 바뀌는 값). message 안의 대상 url = "<url>" 로 바꿔 비교 (기준 파일 = 그 파일의 url)
                  차이 = fail, 나아진 것 포함 (warn → pass · 항목 추가도 차이). 차이 있음 = ok false · exit 1
                  예외: 기준에 없는 단계가 지금 skip = 차이 아님 (mext 가 단계를 더한 뒤에도 그 단계를 쓰지 않는 프로젝트의 기준 파일 유지).
                  지금 skip 아닌 새 단계 = 단계 상태 · 항목 차이 (다시 저장)
                  기준 파일 없음 · JSON 아님 · 모양 아님 (target 문자열 · steps 배열 아님) = 사용법 오류 exit 2, 시험을 시작하지 않는다
                  차이 단위 = target · profile (<필드>: <기준> → <현재>) · 단계 상태 (<단계>: <기준> → <현재>, 단계 없음 = none) ·
                  항목 (단계별 순서 비교, - 기준에만 · + 현재에만)
                  사람용 = 끝에 "Baseline: <file>" 절 (차이 줄 · 없으면 "no differences"), Result 줄에 차이 개수
                  --json 에 baseline = { file, ok, differences: [{ kind: "field", field, baseline, current } | { kind: "status", step, baseline, current } |
                  { kind: "removed" | "added", step, item }] } (baseline · current 없음 = null, item = 비교한 값)
                  환경에 따라 바뀌는 항목 (codex 유무 · 감사 연결) 도 비교한다: 기준 = 같은 환경에서 저장 (CI = --no-codex 권장)
```

events 단계 (openai 단계 5). 이 프로젝트의 서버를 프로세스 안에서 띄우고 가상 callback 호스트를 붙인다. 네트워크 · 터널 없음.
판정 = received (callback 2xx) 까지. 실서버 · 실호스트 (ChatGPT) 실측을 대체하지 않는다 (호스트의 Agent 실행 여부 · 재시도 · TTL 갱신 = 범위 밖).

```text
조건              config.events.mcp 없음 = skip ("no events.mcp in mext.config.ts")
                  --url · MEXT_URL = skip (대상을 직접 지정함. 원격 서버의 callback = https · 공개 IP · allowlist 만 받아 가상 호스트를 붙일 수 없다,
                  실호스트에서 확인). plugin 전용 프로젝트 = skip (§5.3). --target all = openai 단계에만
서버              이 프로젝트 (mext.config.ts · commands/) 를 mext dev 와 같은 선언 (mcpDeclarations · auth · tools · app) 으로 프로세스 안에서.
                  다른 점: 이벤트 store = 이 실행의 메모리 store (config.events.store 를 쓰지 않는다: 공유 store 의 다른 worker 가
                  가상 URL 로 보내지 않게) · state = 이 실행의 메모리 state (config.state 가 있을 때. callback 검증 캐시 · settings 를
                  프로젝트 영속 · 공유 state 에 쓰지 않고, 이전 실행의 검증 캐시로 challenge 를 건너뛰지 않게) · 감사 sink 없음 ·
                  Host · Origin = in-process 주소 (loopback) 기준.
                  callback 요청 = 가상 호스트 (주입 fetch), 이름 해석 = 공개 IP (주입 resolve). 명령어 · app · sink 는 실제로 실행된다
가상 callback      URL = https://<callbackHosts 의 첫 이름 (IP 리터럴 아닌 것, 없으면 첫 항목)>/mext-test/<프로필>/<이벤트> (allowlist 정확 일치)
                  (주체, 이벤트) 마다 새 secret (whsec_), 수신 기록 · 문제도 (주체, 이벤트) 단위.
                  수신 = Standard Webhooks 검증 (webhook-id · webhook-timestamp ±5분 · webhook-signature v1),
                  불일치 = 401 응답 + fail. verification = challenge echo, 이벤트 = 204
주체              A · B = inspect/profiles.json 프로필. --events-as <a>,<b> (서로 다른 두 이름, 없는 이름 = 사용법 오류 exit 2)
                  없음 = A = --as (없으면 default) · B = A 가 아닌 프로필 중 토큰 (token 또는 headers) 이 있고 값이 읽히는 첫 프로필 (파일 순서)
                  토큰 없음 · 환경변수 값 없음 · 두 번째 주체 없음 = skip (미검증, 이유 표시)
이벤트 · 발행      expose 의 이벤트마다. 발행 명령어 = 그 이벤트를 events 에 선언하고 examples 가 있는 첫 명령어 (Registry 순서), 입력 = 첫 예시.
                  새 설정 없음. 발행 명령어 없음 · 구독 인자 필수 (arguments 가 {} 를 받지 않음) = info 항목 (그 이벤트 미검증).
                  점검한 이벤트 없음 = 단계 skip
시나리오           이벤트마다: A · B 구독 (events/subscribe, 인자 {}, OpenAI 응답 프로필 = 확장 미선언) → challenge 응답 →
                  A 로 발행 명령어 실행 (그 프로필로 tools/call, 실서버 경로) → 전달 worker 를 돌려 A 수신 (상한 5초) → B 미수신 (격리)
항목              pass  "<이벤트>: subscribe as <프로필>: challenge answered (signature ok)" = 구독 성공 + 가상 호스트가 그 (주체, 이벤트) 의
                        verification 을 받음. 받지 않은 구독 성공 = fail "subscribed without a verification request"
                  pass  "<이벤트>: <명령어> <예시 JSON> as <A>: <A> received it (signature ok, 2xx)"
                  pass  "<이벤트>: <B> did not receive <A>'s event (canReceive)"
                  fail  구독 오류 (-32602 · callback 검증 실패 등) · 서명 · 시각 불일치 · A 미수신 · B 가 A 의 이벤트 수신
                        ("<B> received <A>'s event (canReceive lets another subject receive it)")
                  warn  구독 거부 (-32024 Forbidden · 401) · 발행 명령어 거부 (PERMISSION_DENIED 등) = 서버가 정한 경계, 그 뒤 미검증
                  A 구독 실패 = 발행 안 함. B 구독 실패 = 격리 항목 없음
결과              단계 = fail > warn > pass. pass 항목 없음 = skip
```

settings (com.openai/settings). 판정 = 실서버 출력 (mext 서버가 아니어도 같은 규칙). server/discover capabilities 의
extensions["openai/settings"] (없으면 experimental["openai/settings"]) 가 있을 때만.

```text
2. 서버 점검      readTool · updateTool 이 비어 있지 않은 문자열 · tools/list 에 있음 (아님 = fail)
                  read 도구: inputSchema required 있음 · annotations.readOnlyHint 가 true 아님 · outputSchema 없음 · required 에 schema · values 없음 = warn
                  update 도구: inputSchema properties.set 없음 · required 에 set 없음 = warn
3. 모의 호스트    settings 동작 1개 (read · update 왕복, 호스트가 부르는 모양 그대로):
                  read {} → structuredContent 검사: schema.properties 원시 타입 (원문 규칙) · values 가 property 전부 · 각 값이 규칙 통과 ·
                  layout property = schema 키 · layout tool = tools/list 에 있고 inputSchema required 없음. 위반 = fail
                  왕복 = 첫 property 를 다른 유효 값으로 update { set: { <키>: 새 값 } } → 응답 values 에 반영 · read 다시 → 반영 ·
                  원래 값으로 update (복원). 새 값: boolean = 반대 · enum = 다른 값 · number · integer = 범위 안 다른 값 · 그 외 = 같은 값
                  반영 안 됨 = fail. 거부 (UNAUTHENTICATED 등) = info. 복원 실패 = warn ("settings left changed: <키>")
5. 수동 체크리스트  "ChatGPT: plugin details page shows <n> settings (<그룹 제목들>); changing one persists after reopening"
                  layout tool 마다 "<도구>: the settings button opens <the view in a modal | a spinner then a tooltip>" (MCP App 도구 = modal)
```

mext inspect ui Settings 탭 = ChatGPT plugin 상세 화면의 모의 (specs/inspector.md §5 웹 UI 에 더한다). 대상이 settings capability 를 광고할 때만.

```text
GET  /api/settings?as=      { capability: { readTool, updateTool } | null, read?: CallRecord, tools?: [{ name, title, app, listed }] }
                            read = readTool {} 호출 기록 (value = structuredContent). tools = read 결과 layout 의 tool 항목 표시
                            (title → annotations.title → name · app = _meta.ui.resourceUri 있음 · listed = tools/list 에 있음)
POST /api/settings          { as, set } → { record: CallRecord } (updateTool { set } 호출). set = 바뀐 값만 (페이지가 계산). set 객체 아님 = 400
POST /api/settings/tool     { as, tool } → { record: CallRecord } (그 도구 {} 호출, 도구 이름 그대로)
화면          layout 그룹 순서대로 그룹 제목 + 컨트롤, layout 에 없는 property = 끝의 "Other settings" 그룹
              boolean = 체크박스 · enum = 선택 · string = 입력란 · number · integer = 숫자 입력 (minimum · maximum · multipleOf = step)
              title · description 표시. 바뀐 컨트롤 표시 + Save (바뀐 값만 보냄) · Reset (마지막 read 값)
              Save 결과 values 로 컨트롤을 다시 채운다. 오류 = code · message 표시 (입력 값 유지)
              tool 항목 = 버튼 (tools 의 title) + ChatGPT 동작 안내 (MCP App 도구 = modal 로 화면, 그 외 = spinner 뒤 tooltip).
              누르면 POST /api/settings/tool → 결과 값 · 오류를 버튼 아래 표시. 화면 렌더 = Apps 패널 (같은 도구를 거기서 연다)
프로필        페이지의 호출 프로필로 부른다. 프로필을 바꾸면 다시 read (주체별 값)
호출 기록      read · update · tool 호출 = 호출 기록에 남는다 (CallRecord.via = { kind "settings", tool })
없는 대상      Settings 탭 없음 · /api/settings = { capability: null }
```

### 6.1 claude 단계 (`--target claude`)

Claude 는 벤더 도구 확장 (_meta) 이 카탈로그에 없어 모의 호스트 단계가 없다 (도구 호출 시험 = openai 단계 3 · mext inspect).
근거 = claude.com docs connectors/building/submission "Every tool has a title and a readOnlyHint or destructiveHint annotation" ·
review-criteria "Provide tool annotations" · "Tool names must be 64 characters or fewer" (2026-12-01 확인).

```text
단계              1. 산출물: §5.2 생성을 메모리에서 + T2 검사 (.mext/ 를 쓰지 않는다). 항목 = openai 1 단계와 같은 모양
                     (pass = <name>@<version>: 파일 목록 · INVALID_* = fail · PLUGIN_TARGET · SKILL_* = warn · mcp url ≠ 시험 대상 ·
                     PLUGIN_PASSTHROUGH (§3.5) = info)
                  2. 서버 점검: openai 2 단계와 같은 tools/list (MCP Apps 선언, Claude 도 MCP Apps 호스트) · UI 자원 read 오류 = fail
                     + 도구마다 Claude 디렉터리 요건 (claude: 접두, 위반 = warn. 설치 · 실행은 되지만 디렉터리 제출이 막힌다):
                     title 없음 (title · annotations.title 둘 다 없음 또는 도구 이름과 같음) = "title missing"
                     annotations.readOnlyHint · destructiveHint 둘 다 boolean 아님 = "readOnlyHint or destructiveHint missing"
                     readOnlyHint 가 true 가 아닌데 destructiveHint 없음 = 위와 같다 (MCP 기본 destructiveHint true 에 기대지 않는다)
                     이름 64자 초과 = "name longer than 64 characters"
                     위반 없는 도구 = 도구마다 pass 1줄 ("title · annotations"). 기능 checks (com.openai) 는 하지 않는다
                     원격 URL https = 단계 1 의 loopback http 경고 (plugin.mcp.url 은 https · loopback http 만 받는다)
                  3. claude (선택): PATH 에 claude 가 있으면 단계 1 묶음을 임시 폴더에 쓰고
                     claude plugin validate --json <임시>/.claude-plugin/plugin.json (· marketplace.json 이 있으면 그 파일)
                     → manifest.errors = fail · manifest.warnings = warn · provides (MCP 서버 · Skill) = 단계 1 묶음과 다름 = fail, 같음 = pass
                     · directory.findings (디렉터리 제출 검사, validate 가 함께 보고) = blocking warn · 그 외 info
                     JSON 아님 · 종료 코드 ≠ 0 인데 errors 없음 = fail (마지막 줄). 시간 제한 60초
                     사용자 설정 (~/.claude) 을 바꾸지 않는다 (validate = 읽기 명령, 설치 · --plugin-dir 세션 없음). claude -p 호출 없음
                     없음 · --no-claude · 단계 1 fail = skip 표시
                  4. CI 설치 (선택): CI 에이전트가 이 묶음을 설치할 수 있는지 (§5.4). 단계 1 묶음을 임시 폴더에 쓰고 항목 2개:
                     claude = PATH 에 claude 가 있고 묶음에 marketplace.json 이 있으면 claude-code-action 과 같은 순서
                       claude plugin marketplace add <임시 묶음> → claude plugin install <plugin.name>@<marketplace name> →
                       claude plugin list --json 에 그 id · version = plugin.version · installPath 의 skills/ 이름 = 묶음과 같음 = pass
                       명령 실패 · 목록 없음 · 다름 = fail. 환경 = 임시 HOME · CLAUDE_CONFIG_DIR (사용자 ~/.claude · ~/.claude.json 에 쓰지 않는다)
                       claude 없음 · --no-claude = info. marketplace.json 없음 = info "no marketplace.json (com.anthropic/marketplace):
                       claude-code-action installs plugins from a marketplace"
                     gh = gh --version ≥ 2.90.0 (gh-aw GhSkillsMinVersion) 이면 Skill 마다 gh-aw 의 로컬 설치와 같은 명령
                       gh skill install <임시 묶음>/skills/<이름> <이름> --from-local --dir <임시>/gh-skills --force → <임시>/gh-skills/<이름>/SKILL.md
                       가 있으면 pass (설치 구조 = gh 2.106.1 실측, 2026-12-05), 명령 실패 · 없음 = fail. 환경 = 임시 HOME · GH_CONFIG_DIR. gh 없음 · 2.90 미만 = info (버전 표시)
                       Skill 계층은 target 공통 (§5.1) 이나 gh-aw 가 받는 묶음 = claude 묶음 (§5.4) 이라 claude 단계에 둔다
                     각 명령 시간 제한 60초. 끝나면 임시 폴더를 지운다. 항목이 모두 info = skip, 그 외 = 항목 상태 (fail 있음 = fail)
                     --no-install · 단계 1 fail = skip 표시
                  5. 수동 체크리스트: Claude Code (claude --plugin-dir · /mcp 연결 · /<name>:<skill>) · Chat (Customize > Plugins >
                     Upload plugin · Connectors 탭 연결) · Cowork (Connectors 탭) · MCP App 도구마다 화면 표시 ·
                     loopback mcp url = "Chat and Cowork need the public https URL" · 통로 키 (§3.5) 가 있으면
                     "claude plugin validate reports Unrecognized field for passthrough keys (<키, …>): expected" ·
                     CI "claude-code-action: check out the bundle at a tag and pass it as a local plugin_marketplaces path; gh-aw: skills:
                     <owner>/<bundle repo>/skills/<skill>@<tag> (specs/extensions.md §5.4)"
--json · --baseline   §6 과 같다. --target all = 단계마다 target ("openai" · "claude"), 기준 비교 단계 키 = <target>/<name>
사람용 출력        단계 제목 = "<번호>. <이름>" (claude: 1. artifacts · 2. server checks · 3. claude plugin validate · 4. CI install ·
                  5. manual checklist).
                  all = 제목 앞 "[openai] " · "[claude] "
```

### 6.2 registry 단계 (`--target registry`)

서버에 접속하지 않는다 (server.json 은 이 프로젝트의 메타데이터만 본다: --url · --as · MEXT_URL 을 쓰지 않고 mext dev 도 찾지 않는다).
그래서 commands/ 가 없는 프로젝트 (§5.3) 도 같은 동작이다. --target all 에는 들지 않는다 (§5.5).

```text
단계              1. 산출물: §5.5 생성을 메모리에서 + T3 검사 (.mext/ 를 쓰지 않는다). 항목 = openai 1 단계와 같은 모양
                     (pass = <name>@<version>: server.json · INVALID_PLUGIN = fail · PLUGIN_TARGET = warn).
                     필수 메타데이터 (namespace 의 근거 · description · version · mcp.url) 가 없으면 fail → exit 1
                  2. 수동 체크리스트 (게시는 사용자, §7):
                     "Registry: publish with mcp-publisher (mcp-publisher login <github for io.github.* · dns · http for a domain>, then
                     mcp-publisher publish in the folder with server.json); the Registry checks namespace ownership then"
                     "Registry: the remote url must be a public address the Registry's users can reach (<url>)"  (loopback · http = 경고와 함께)
                     "Registry: packages (npm · PyPI · OCI) and repository.id are not generated; add by hand if you ship a local package"
--json · --baseline   §6 과 같다. 단계 이름 = artifacts · manual, 보고서 target = "registry". 기준 비교 단계 키 = artifacts · manual
사람용 출력        단계 제목 = "1. artifacts" · "2. manual checklist" (보고서 첫 줄의 url · profile = "-")
```

## 7. 경계

```text
앱 내부 런타임    hostContext["openai/deepLink"] 처리 · 화면 안 라우팅 = 도입 프로젝트 화면 코드. mext = 타입 (OpenAiDeepLink) · inspector 시험만
                  mext inspect ui Host 탭 = deep link (app-relative URL) 입력 → hostContext["openai/deepLink"] { url } 주입 · 바꾸면 host-context-changed
file entrypoint   서버 handler 추가 없음. FileInput.resourceUri = 호스트 불투명 URI (파일 경로 아님). 그 URI 의 resources/read · subscribe ·
                  openai/resources/write 는 ChatGPT 가 가로채 처리한다 (서버에 오지 않는다). mext 서버에 오면 = 일반 자원 없음 오류 그대로
                  화면발 tools/call 의 _meta["openai/resource"].path (열린 파일 절대 경로, 호스트가 붙임) = 요청 _meta 그대로. 읽는 API = 후속 (§9)
mext inspect ui   file entrypoint 모의 열기 (Host 탭): 로컬 파일 선택 → FileInput (resourceUri = host-resource://mext-inspect/<n>) 로 같은 호출 경로
  (file)          (POST /api/call) + ui/notifications/tool-input 같은 인자. hostCapabilities.experimental["openai/resource"] = {} 광고
                  화면의 그 URI resources/read = inspector 가 응답 (text · blob = _meta["openai/resource"].representation 요청, 없으면 UTF-8 이면 text ·
                  아니면 blob, content item _meta["openai/resource"] = { etag, writable: true }) · resources/subscribe · unsubscribe = 응답 {} ·
                  openai/resources/write = 메모리 사본 갱신 (디스크에 쓰지 않는다, ifMatch 불일치 = conflict) + notifications/resources/updated
                  host-resource:// URI 요청이 실서버로 새면 (중계) = 메시지 기록에 fail 표시. path _meta 주입 없음 (브라우저는 절대 경로를 모른다)
서버 handler      structured settings = com.openai/settings (§3.3, mext 가 도구 · 저장 처리). extended forms 등 그 외 = 후속 (§9)
배포              publish · 제출 · marketplace 등록 = 하지 않는다 (산출물 · 시험까지). claude marketplace.json = 파일 생성까지
                  (marketplace add · 저장소 push = 사용자). registry server.json = 파일 생성 · 검사까지 (mcp-publisher 실행 · Registry 네트워크 호출 = 사용자)
```

## 8. 기존 도입 프로젝트 호환

```text
extensions · plugin · features 없음   tools/list · manifest · .mext/ · 설정 검사 = 지금과 같다
mcp.extensions 없음                   capabilities · tools/list = 지금과 같다 (settings 도구 · capability 없음)
mext build (target 없음)              plugin 설정이 있어도 .mext/targets/ 를 만들지 않는다
--target openai                       claude target 추가 뒤에도 산출물 · 출력 · 오류가 같다 (com.anthropic 선언은 openai 묶음에 들어가지 않는다)
--target all                          registry target 추가 뒤에도 openai + claude 만 (registry 필수 입력이 없는 기존 프로젝트가 깨지지 않는다)
새 선택 필드                          defineCommand extensions · manifest commands[].extensions · featureMeta (schemaVersion 1 유지)
commands/ 있는 프로젝트               plugin 전용 판정 (§5.3) 밖: 산출물 · 출력 · 경고가 같다
mext test --target openai · all    openai 단계 5 events 가 생긴다 (수동 체크리스트 = 6). events.mcp 없음 · --url = skip 이라
                                      이전 --json 기준 파일 = 차이 없음 (기준에 없는 skip 단계 예외). events.mcp 있음 = 단계 추가 차이 (다시 저장).
                                      기존 단계 결과 · 순서 그대로
mext test --target claude · all     claude 단계 4 (CI 설치) 가 생긴다 (수동 체크리스트 = 5). 단계 이름 install. 이전 --json 기준 파일 =
                                      단계 추가 차이 1번 (다시 저장), claude · gh 없는 환경 = skip
plugin.version 없음                  최상위 version · package.json version 이 있으면 plugin.json version 이 그 값 (이전 = version 없음).
                                      openai target = 이전 plugin_version 오류가 그 값으로 통과할 수 있다
Skill 기본 제외 (§5.1)                skills/ 안 점 파일 · node_modules · __pycache__ · *.pyc · 루트 evals/ 가 묶음에서 빠진다 (이전 = 전부 복사).
                                      그 외 파일만 있던 묶음 = 바이트 단위로 같다
```

## 9. 후속

```text
registry packages · 게시      stdio 패키지 (npm · PyPI · OCI) server.json 의 packages 생성 · mcp-publisher 연동 (쓰임새가 생기면. 지금 = 직접 편집 · 수동 게시)
claude 실제 설치 시험   Chat · Cowork 업로드 · marketplace 추가 자동화 (계정 작업). 지금 = 수동 체크리스트 (§6.1 단계 4)
Claude 전용 구성        userConfig · hooks · agents · commands · channels · dependencies · defaultEnabled. Chat 이 무시하거나 (agents · hooks)
                       비밀 값을 받는 구성이라 쓰임새가 생기면 com.anthropic 기능으로. 프로젝트 features 는 지금도 Fields 표 키를 낼 수 있다
Claude 디렉터리 제출   README · LICENSE = plugin.readme · licenseFile (§2.2). 남은 것 = mext test 의 validate --profile directory 실행 ·
                       claude 묶음 zip (Chat Upload plugin · Release 첨부, 지금 = 사용자가 폴더를 압축)
extended forms         OpenAI 확장 중 서버 handler 가 필요한 나머지. 쓰임새가 생기면
settings 감사          settings update 의 감사 이벤트 (지금 = 명령어가 아니라 감사 · instrumentation 없음). settings 를 명령어로 만들지 여부와 함께
settings 저장 위치     state.store 외 저장소 (도입 프로젝트 DB) 주입. 지금 = state 재사용 (ttl 400일)
file path _meta        file entrypoint 화면발 호출의 _meta["openai/resource"].path 를 handler 가 읽는 API
hooks                  com.openai plugin 기능. hooks 플러그인은 공개 디렉터리 대상 아님 (OpenAI 문서)
포털 With MCP 제출     원격 서버 1개 (mcp.json) + 포털 연결 · 인증 설정 (mcp.json auth: provided · dcr · cimd) · 도메인 검증 ·
                       시험 케이스 (positive 5 · negative 3). mcp.json 인증 표기 (§5) 를 실제 해석기 기준으로 다시 정한 뒤
                       (Skills only = --bundle portal, §5). mext test --target openai 의 portal 묶음 검사도 함께
classification         Claude 디렉터리 plugin.json classification 정식 지원 (지금 = §3.5 통로). 포털이 제출 뒤 자동으로 채운 값의 형식을
                       실측한 뒤 com.anthropic 기능으로
통로 범위 확장         marketplace.json · .mcp.json · 도구 _meta 의 문서화 전 키 통로 (지금 = plugin.json · interface 만, §3.5). 쓰임새가 생기면
제출 결과 실측         Claude 디렉터리 제한 파일 허용 목록 원문 (나오면 §5.2 를 사본으로). ChatGPT 포털 privacyPolicyURL 등 다른 URL 이
                       skills-only 에서 막히는지 (막히면 P1 에 더한다)
스킬만 제출 재개       OpenAI 가 skills-only 공개 제출을 다시 받는지 실측 (2026-12-02 = 중단). 재개되면 --bundle portal 경고 (§5 스킬만 제출 중단)
                       를 지운다
skills.include         기본 제외 (§5.1) 를 되돌리는 패턴 (점 파일이 필요한 Skill). 쓰임새가 생기면
제외 참조 확장         펜스 코드 블록 안 경로 · SKILL.md 외 Markdown 의 참조 검사 (§5.1). 오탐이 많아 지금은 하지 않는다
plugin.mcp.headers     mcp.json 서버 headers (Codex 가 받는 키). 정적 값이 모든 설치자에게 가므로 비밀 값 금지 규칙과 함께
                       (지금 = 받지 않는다. 쓰임새가 생기면)
```
