# mext

> **English summary.** mext is a file-based CLI + MCP framework: write a command file under `commands/` and the same command
> becomes a CLI command and an MCP server tool (Streamable HTTP and stdio, MCP 2026-07-28), with a Next.js-style `dev` → `build` → `start` lifecycle.
> It also covers a typed client, a versioned HTTP API (OpenAPI), MCP Apps tool views with an inspector, and client plugin bundles (`mext build --target openai | claude`).
>
> Install: `npm install @obov/mext zod` (Node >= 22.18 or Bun >= 1.4). Quick start: [packages/mext/README.md](packages/mext/README.md).
> The rest of this README, the specs and commit messages are in Korean. Contributing: [CONTRIBUTING.md](CONTRIBUTING.md) (English). Code of Conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Security: [SECURITY.md](SECURITY.md). License: [MIT](LICENSE).

파일 기반 CLI + MCP 프레임워크. `commands/` 에 명령어 파일을 쓰면 같은 명령어가 CLI 와 MCP 서버 (Streamable HTTP · stdio, MCP 2026-07-28) 로 함께 노출된다.
이름 = MCP + Next (Next.js 식 파일 기반 라우팅 · `dev` → `build` → `start`).

```text
commands/**/*.ts ─► Registry ─┬─► CLI   mext run users get usr_123 · mext run --url <server> … · 고객 CLI myapp …
                              └─► MCP   POST /mcp (execute 도구 1개 + help 탐색) · stdio
resources/ · prompts/ ─────────────► MCP   resources · prompts · completion (CLI 노출 없음)
routes/ ───────────────────────────► HTTP  MCP 엔드포인트 밖 경로 (URL 모드 연결 페이지 · OAuth callback · 웹훅)
api 설정 (선택) ───────────────────► HTTP  /api/v2/… 버전 있는 HTTP API · OpenAPI · 웹 앱용 타입 client (아래 HTTP API)
```

## 설치

```bash
npm install @obov/mext zod        # Node >= 22.18 · Bun >= 1.4. dev · run 은 TypeScript 그대로 실행 (빌드 없음)
npm install -D rolldown           # mext build · 화면 (ui) 번들에만 필요 (선택 peer)
npm install @opentelemetry/api    # 선택. 있으면 명령어 실행마다 span (instrumentation.ts)
```

`npx mext` 는 프로젝트에 `@obov/mext` 를 설치한 뒤 실행한다. 설치 전에는 npm 의 다른 패키지 `mext` 를 내려받는다.

Bun (>= 1.4) 도 같은 기능을 지원한다. `npm` · `npx` · `node` 자리에 `bun` · `bunx --bun` · `bun` 을 쓴다.
`--bun` 이 없으면 bunx 는 bin 의 shebang (`#!/usr/bin/env node`) 대로 Node 로 실행한다.

```bash
bun add @obov/mext zod
bun add -d rolldown
bunx --bun mext dev
bunx --bun mext build && bun .mext/server.js
```

## 시작

```ts
// commands/users/get.ts  → 명령어 ID users.get, CLI `users get`
import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Get a user by ID",
  input: z.object({ id: z.string() }),
  readOnly: true,
  positional: ["id"],
  execute: ({ id }) => ({ id, name: "Ada" }),
})
```

명령어 모듈 최상위에 부수효과 (DB 연결 · 네트워크 · 타이머) 를 두지 않는다. `mext build` · help 가 모듈을 import 한다. 자원 연결은 `mext.config.ts` 의 `app` 팩토리 (ctx.app) · 핸들러 안에서.

폴더 정책: `commands/<폴더>/_policy.ts` 의 `export default definePolicy({ scopes, expose, needsApproval })` = 그 폴더 아래 모든 명령어 (하위 폴더 포함) 에 적용.
합치기는 좁히기만: scopes 합집합 · expose 표면마다 모든 단계가 열 때만 노출 · 승인은 어느 단계든 필요면 필요 (명령어의 `false` 로 못 푼다).
invoke · help · manifest · OpenAPI · 고객 CLI 가 합친 값을 쓴다. 다른 export · 모르는 키 = 빌드 오류 `INVALID_POLICY` ([specs/mext.md §4 폴더 정책](specs/mext.md) · 예제 08-actions `admin/`).

이미지 · 오디오 · 자원 링크 결과 = `image(bytes, "image/png")` · `audio(bytes, "audio/wav")` · `resourceLink({ uri, name })`, 값과 함께 = `withContent(value, [image(…)])`.
MCP = content 블록 (image · audio · resource_link), CLI = 파일 저장 (`MEXT_MEDIA_DIR` · 고객 CLI `<BIN>_MEDIA_DIR`, 없으면 임시 폴더) + stderr 경로 줄, 타입 client = `call(id, input, { onContent })`. 값 (`--json` · structuredContent · output 검증) 에는 콘텐츠가 섞이지 않는다.

## 생명주기 (dev → build → start)

```bash
npx mext run users get usr_123 --json   # 로컬 실행 (핸들러를 이 프로세스에서)
npx mext dev                            # 개발 MCP 서버. 파일 감시 · 변경 시 서버 자식 교체. POST http://127.0.0.1:3100/mcp
npx mext dev --stdio                    # 개발 MCP 서버 (stdio, 감시 없음)
npx mext serve                          # 운영 MCP 서버 (빌드 없이 소스). 시작 시 1회 로드, 감시 · 잠금 · 타입 생성 없음. --stdio · --port · PORT
npx mext build                          # .mext/ 생성. 검증 오류는 한 번에 출력, 성공 시 명령어 표
npx mext start                          # 운영 MCP 서버. .mext/ 만 사용 (소스 스캔 · TypeScript 없음). --stdio · --port · PORT
node .mext/server.js                    # = mext start
npx mext mcp install                    # claude mcp add … 안내 (설정 파일은 쓰지 않음)
```

`mext dev` = 소스 + 감시 · 재시작 (개발). `mext serve` = 소스, 감시 없음, 프로세스 1개 (빌드 없는 배포). `mext start` = `.mext/` 만, 명령어는 호출할 때 import (TypeScript · 소스 없음).

`.mext/` 는 산출물 (dev 잠금 `.mext/dev/lock` 포함) 이라 `.gitignore` 에 넣는다.

```text
.mext/
├── manifest.json        명령어 ID · 입력 스키마 · 안전성 · 자원 · 프롬프트 · route · buildId · manifestHash
├── server.js            node .mext/server.js [--stdio]
├── handler.js           export default { fetch(request) } (Web Request → Response, 다른 런타임 연결용. Cloudflare Workers = wrangler main)
├── config.js · instrumentation.js · commands/ · resources/ · prompts/ · routes/ (*.js) · chunks/
└── cli/                 고객 CLI npm 패키지 (cli 설정이 있을 때)
```

Cloudflare Workers: `.mext/handler.js` 를 wrangler 의 `main` 으로 그대로 배포한다 (`compatibility_flags: ["nodejs_compat"]` · `MEXT_SECRET` = Workers secret). 지원 기능 · 제약: [specs/mext.md §10.1](specs/mext.md) · 예제: [examples/14-workers](examples/14-workers/README.md).

배포된 서버를 운영자가 테스트:

```bash
npx mext login --url https://api.example.com/mcp      # OAuth (PKCE). --no-browser · --device · --with-token
npx mext run --url https://api.example.com/mcp users get usr_123
npx mext logout --url https://api.example.com/mcp
```

설정 (`mext.config.ts`, 선택): `commandsDir` · `resourcesDir` · `promptsDir` · `routesDir` · `app` (ctx.app) · `onStart` · `onClose` (app 시작 · 종료 hook: 있으면 app 을 시작 시 만들고 요청 전 `onStart(app, { transport })`, 종료 신호 뒤 서버 정리 후 `onClose`. 시점: [specs/mext.md §10](specs/mext.md)) · `auth` (Authorization → 주체) · `tools` (`execute` · `split` · `command`. execute · split 에서도 명령어 `tool: "standalone"` = 그 명령어만 별도 도구로 노출하고 dispatcher 경로에서 뺀다, 클라이언트의 도구별 허용 · 거부용: [specs/mext.md §12.2](specs/mext.md)) · `server` (`host` · `port` · `allowedOrigins` · `allowedHosts` = 허용 Host, 기본 검사 없음. 둘 다 목록 또는 요청마다 부르는 함수 `(origin) => boolean | Promise<boolean>` · `maxBodyBytes` = POST /mcp 본문 상한, 기본 4 MiB) · `routes` (모든 route 의 `auth` · `origin` · `maxBodyBytes` 기본값, route export 가 덮어씀) · `oauth` · `localPrincipal` · `cli` · `mcp` · `secret` · `state` · `audit` · `events`.

이벤트 (webhook): 명령어가 `events: { "post.published": z.object({ id: z.string() }) }` 를 선언하고 핸들러가 `ctx.emit("post.published", { id })` 로 내면, 호출이 성공했을 때만 `events.sink` 로 넘긴다 (실패 · 취소 = 버림, task = 성공 종료 시). `webhookSink({ url, secret })` = Standard Webhooks 서명 (`webhook-id` · `webhook-timestamp` · `webhook-signature: v1,…`, secret = `whsec_…`) JSON POST.
mext 는 1회만 전달한다: 재시도 · 큐 · 영속 (outbox) 은 sink 안에서 도입 프로젝트가 한다. 감사 (`audit`) · `ctx.resourceUpdated` 와는 별개 ([specs/mext.md §11.2](specs/mext.md)).

```ts
// mext.config.ts
import { webhookSink } from "@obov/mext"
events: { sink: webhookSink({ url: "https://hooks.example.com/mext", secret: process.env.WEBHOOK_SECRET! }) },
```

MCP Events (구독형 webhook): `defineEvent({ name, description, payload, arguments?, match?, scopes?, canSubscribe?, canReceive, external? })` 로 정의해 명령어 `events: [todoCreated]` 에 넣고 `ctx.emit(todoCreated, payload)` 로 낸다 (정의 객체를 그대로 넘긴다: 이름 오타 없음, payload 타입 검사. `ctx.emit("todo.created", payload)` 도 같다) (요청 밖 = `createPublisher(store)`). `events.mcp: { expose, callbackHosts }` 이면 MCP 클라이언트가 `events/list` 로 발견 · `events/subscribe` 로 구독하고, 성공한 호출의 이벤트를 저장 → 구독마다 전달 (worker 재시도 · lease · fencing).
보장: 저장 (`events.store`, 기본 메모리 = 재시작에 사라짐) 이후만. 수신 = 호스트의 2xx 까지이며 agent 실행 · 완료는 호스트 동작 (mext 보장 · 관측 밖). 중복 가능 (webhook-id 로 거른다), exactly-once · 순서 보장 없음. 수신권 (`canReceive`) 판정 전에는 밖으로 보내지 않고 (fail-closed), callback = https · allowlist · 공인 IP (검사한 주소로만 연결). 영속 store = `EventStore` 계약 (`@obov/mext/testing` 의 `eventStoreConformance` 로 검사, DB · ORM 무관). 예제 = [examples/11-todo-app](examples/11-todo-app) L7 (기본), [examples/13-events](examples/13-events) (공유 SQLite store · 요청 밖 발행 · 수신권), 규칙 = [specs/mext.md §11.3](specs/mext.md).

## MCP 확장 기능 (resources · prompts · tasks …)

MCP 2026-07-28 의 Active 기능 전부. 기본은 stateless, 상태가 필요한 기능만 `state` 주입 시 켜진다.

```text
기능                        켜는 방법                                       예제
resources · completion      resources/**/*.ts (defineResource, 고정 URI · 템플릿)   06
prompts · completion        prompts/**/*.ts (definePrompt)                       06
outputSchema                tools: "command" (명령어 1개 = 도구 1개) + output        06
URL 모드 ctx.ask            ctx.ask({ kind: "url", message, url }) → boolean       07
routes                      routes/**/*.ts (GET · POST … export, [name] 동적)      07
  route 인증 · Origin       route 모듈 export const auth = true | "optional" · export const origin = true · export const maxBodyBytes = <n> | true | false (true = server.maxBodyBytes. 설정 auth · allowedOrigins · server.maxBodyBytes 재사용. 기본 = 없음, mext.config.ts routes 로 전체 기본값)
subscriptions/listen        state + subscribe: true 자원, 갱신 = ctx.resourceUpdated(uri)   07
tasks 확장                  state.store + defineCommand({ task: true })             07
```

```ts
// mext.config.ts
secret: process.env.APP_SECRET,   // 선택. MRTR requestState 서명 (다중 인스턴스 · 재시작). 없으면 MEXT_SECRET → 프로세스별 임의 키
state: memoryState(),             // 단일 프로세스. 다중 인스턴스 = 도입 프로젝트가 구현한 { store, bus } (Redis 등)
```

URL 승인 (실험적): `approval: { surfaces: { mcp: "url", stdio: "url" }, url: { page: (id) => \`${APP_URL}/approve/${id}\` } }` = 승인 필요 명령어를 도입 프로젝트의 승인 페이지 (route) 에서 승인받는다.
주의: `mcp` 는 HTTP 연결만 가리킨다. stdio 로 붙은 클라이언트는 `stdio` 키로 따로 정하며, 빠뜨리면 그 표면의 기본 방식 (ask) 이 쓰인다.
승인은 명령어 · 검증된 입력 · 주체에 묶이고 한 번만 쓰이며 만료된다 (요청 10분 · 승인 5분, `requestTtlMs` · `grantTtlMs`). `state.store.take` (원자적 get + delete) 필수 (`memoryState()` 는 있음).
승인 페이지 = route `ctx.approvals` 의 `read(id)` · `grant(id, { principalId })` (요청 주체와 다르면 거부) · `deny(id)`. 클라이언트 = MCP 표준 URL 모드 (2025-11-25 = `-32042`).
agent 행위자는 기본 거부, `allowAgent: true` 면 허용. 이때 승인 페이지는 passkey (WebAuthn `userVerification: "required"`) 재확인을 둔다: 브라우저를 조작하는 에이전트가 사용자 세션으로 승인을 누를 수 있다. 예제 07 · 사양 [specs/mext.md §4 URL 승인](specs/mext.md).

task 명령어: tasks 확장을 선언한 MCP 클라이언트 = `CreateTaskResult` → `tasks/get` 폴링 (`ctx.ask` = input_required → `tasks/update`, 취소 = `tasks/cancel`). 그 외 = 동기 실행.
`mext run --url` 은 task 를 끝날 때까지 폴링한다 (진행 = statusMessage, input_required = 같은 프롬프트, Ctrl-C = `tasks/cancel` 후 exit 130). 출력 · exit code = 동기 실행과 같다.
자원 · 프롬프트 · route 는 CLI 에 노출하지 않는다. 사양: [specs/mext.md §12](specs/mext.md).

## MCP Apps (도구 화면, 선택)

명령어 파일의 `ui` 필드 하나로 그 도구에 화면이 붙는다 (`io.modelcontextprotocol/ui`). 사양: [specs/apps.md](specs/apps.md). 예제: [examples/10-apps](examples/10-apps/README.md).

```ts
// commands/sales/report.ts
export default defineCommand({
  description: "Monthly sales",
  input: z.object({ region: z.string() }),
  readOnly: true,
  ui: "./_views/report.html",          // 화면 (명령어 파일 기준). → ui://<mcp.name>/sales.report
  execute: ({ region }, ctx) => report(region),
})

// 화면에서만 부르는 명령어. 보안 경계가 아니다: authorize · scopes 로 지킨다
ui: { visibility: ["app"] }

// 사용자가 호스트 UI (ChatGPT 사이드바 · 대화 탭) 에서 직접 여는 화면. 입력 {} 로 부를 수 있어야 한다 (specs/extensions.md 기능 카탈로그)
ui: "./_views/list.html",
extensions: { "com.openai": { entrypoints: ["global", "thread"] } }

// 파일 확장자 처리 (ChatGPT Desktop 전용). 입력 = FileInput { file: { name, resourceUri } }
extensions: { "com.openai": { entrypoints: [{ type: "file", extensions: [".stl"] }] } }

// ChatGPT 표시 방식 (UI 자원 _meta["openai/ui"]). inline · fullscreen
extensions: { "com.openai": { displayModes: { availableDisplayModes: ["inline", "fullscreen"], preferredDisplayMode: "inline" } } }
```

```text
번들        화면 HTML 의 로컬 script · stylesheet · 이미지 = 단일 HTML (rolldown 필요). mext build = .mext/ui/, mext dev = 첫 요청에서 · 감시, mext serve = 시작 시
도구        execute · split = ui 명령어마다 도구 1개 추가 (_meta.ui). tools: "command" = 기존 도구에 _meta.ui
자원        ui://<mcp.name>/<ID> (resources/list · read). scopes 없음 · expose 따름 · 캐시 ttlMs 300000
협상        확장을 선언한 클라이언트에만 _meta.ui · 화면 도구. 2025 HTTP (판정 불가) = 선언한 것으로 본다
실행        화면의 호출도 같은 invoke (expose · scopes · authorize · 승인 · 감사). 승인은 도메인 상태로 (specs/apps.md §8)
entrypoints _meta["openai/ui"].entrypoints (ChatGPT). MCP Apps draft 키 _meta.ui.entrypoints 는 사양이 되면 출력. 직접 연 호출도 authorize 그대로 (specs/apps.md §5.1)
            ui.entrypoints = deprecated 별칭 (같은 출력 + 빌드 경고). file = resourceUri 자원 요청은 ChatGPT 가 처리 (서버 handler 없음)
            표시 = defineCommand title · icons 필수 (사이드바 이름 · 아이콘). 없음 = --target openai 빌드 오류, mext dev · build = 경고
            서버 아이콘 = mext.config.ts mcp.icons (specs/extensions.md §3.3 "entrypoint 표시")
점검        mext inspect app [<ID>] = _meta.ui · UI 자원 read (mimeType · 크기) · csp 밖 외부 URL. 브라우저 없음. 오류 = exit 1, --strict = 경고도 1
            mext inspect ui Host 탭 = openai/deepLink 주입 · file entrypoint 는 "Open a file" (로컬 파일 → FileInput, host-resource:// 요청은 inspector 가 응답)
```

ChatGPT · Codex plugin 묶음 (Agent Plugins 1.0 포터블 형식) · Claude plugin 묶음 (Chat · Cowork · Code). 사양: [specs/extensions.md §5 · §5.2](specs/extensions.md).

```ts
// mext.config.ts
plugin: {
  name: "todo", version: "1.0.0", author: { name: "Example" },                    // author = Claude marketplace owner 기본값
  mcp: { url: "https://todo.example.com/mcp" },                                   // → mcp.json · .mcp.json
  extensions: { "com.openai": { interface: { displayName: "Todo", logo: "./assets/logo.png" }, apps: { todo: { id: "asdk_app_…" } },
                               onboardingSkill: "todo-setup" },            // 설치 뒤 Setup = skills/todo-setup/SKILL.md
                "com.anthropic": { displayName: "Todo", marketplace: { name: "todo-plugins" } } },  // Claude plugin.json · marketplace.json
}
```

```text
mext build --target openai   .mext/targets/openai/ = plugin.json · mcp.json · skills/ (프로젝트 skills/ 복사) · .app.json · 자산
  --bundle upload [--archive]  ChatGPT Upload plugin 용: .app.json (plugin_ 접두 뗌) · mcp.json 없음 · 업로드 규칙 검사 (+ .zip)
  --bundle portal [--archive]  ChatGPT 공개 디렉터리 (https://platform.openai.com/plugins, Skills only) 제출용: .app.json · mcp.json 없음 ·
             제출 한도 · termsOfServiceURL 필수 검사 (+ .zip). OpenAI 가 스킬만 있는 제출을 받지 않는다 = 빌드 경고 (2026-12-02 실측)
  --bundle local   ChatGPT Desktop 개인 marketplace 용: mcp.json (type · url 만) · .app.json 없음 · 이름 <name>-local + marketplace 파일 (홈에 쓰지 않음)
검사         Agent Plugins 스키마 사본 (INVALID_PLUGIN) · Agent Skills frontmatter (INVALID_SKILL) · Skill 본문의 없는 명령어 ID (경고)
mext test --target openai   산출물 (메모리) · 서버 점검 · 모의 호스트 (entrypoint {} · file FileInput, 실서버 경로 · 감사) ·
             codex (임시 CODEX_HOME, 없으면 skip) · events · 수동 체크리스트. exit 0 · 1 (fail) · 2 (사용법)
  events     events.mcp 를 실호스트 없이: 서버를 프로세스 안에서 + 가상 callback 호스트. 두 프로필 구독 → 첫 프로필로 이벤트 선언 명령어의
             첫 examples 실행 → 서명 검증한 수신 · 다른 프로필 미수신 (격리). --events-as <a>,<b> (기본 = --as 와 다음 토큰 프로필).
             events.mcp 없음 · --url · MEXT_URL · 토큰 없음 = skip. 실측 대체 아님 (specs/extensions.md §6 events 단계)
  --baseline <file>  저장한 --json 결과와 비교 (url · trace ID 제외). 차이 = 나아진 것 포함 exit 1 (회귀 시험)
mext build --target claude   .mext/targets/claude/ = .claude-plugin/plugin.json · .mcp.json (type http · url) · skills/ · marketplace.json · 자산
             Chat · Cowork · Claude Code 가 모두 설치하는 구성만 (bin/ · stdio 서버 · userConfig 없음). 묶음 폴더 = marketplace (source "./")
             검사 = Claude 예약 이름 · author.name · Fields 표 밖 키 · bin/ · 파일 한도 (INVALID_PLUGIN), loopback URL · icon 규칙 (경고)
             확인: claude --plugin-dir .mext/targets/claude · claude plugin validate .mext/targets/claude/.claude-plugin/plugin.json
mext test --target claude   산출물 (메모리) · 서버 점검 (Claude 디렉터리 도구 요건: title · readOnlyHint 또는 destructiveHint · 이름 64자, 위반 = warn) ·
             claude plugin validate --json (임시 폴더, 없으면 · --no-claude = skip) · 수동 체크리스트 (Claude Code · Chat · Cowork)
mext build --target registry   .mext/targets/registry/server.json = 공식 MCP Registry 등록 형식 (plugin 메타데이터만, 새 입력 없음. --target all 에는 들지 않는다)
mext test --target registry    server.json 을 공식 스키마 규칙으로 검사 (서버 접속 없음). 게시 (mcp-publisher) = 사용자. 사양: specs/extensions.md §5.5 · §6.2
Claude 디렉터리  com.anthropic icon → .claude-plugin/icon.png (JPEG = icon.jpg). 허용 목록 밖 파일 (스크립트 · 프로그램 · 실행 비트 …) =
             경고 (Verified 조직만 제출 가능, extensions["com.anthropic"].verifiedOrganization: true 로 끔)
문서화 전 키   extensions["com.anthropic"].manifestExtra: { "x-key": … } = Claude plugin.json 최상위 · com.openai manifestExtra ·
             interfaceExtra = extensions["com.openai"] · interface 에 검사 없이 (키마다 PLUGIN_PASSTHROUGH 경고, 아는 키 = 오류).
             정식 키가 생기면 그 설정으로 옮긴다 (specs/extensions.md §3.5)
skills.targets  skills: { targets: { claude: { exclude: ["*/scripts/"] } } } = 그 target 묶음에서만 더 뺀다 (openai · claude)
plugin.readme · licenseFile  "./" 경로 → 모든 묶음 루트 README.md · LICENSE (Claude 디렉터리 = README 40 단어 이상, 미만 = 경고)
mext build --target all      openai + claude 를 한 번에. mext test --target all = openai 단계 + claude 단계 한 보고서 (제목 [target], --baseline 키 target/name)
```

Skill 만 배포하는 프로젝트는 `commands/` 없이 `skills/` 와 `plugin` 설정만 둔다 (plugin 전용, [specs/extensions.md §5.3](specs/extensions.md) · 예제 [12-skills-plugin](examples/12-skills-plugin/README.md)).

```text
mext build --target all      .mext/targets/ 만 (서버 산출물 · rolldown · dependencies 경고 없음). --target 없음 = 사용법 오류
mext test --target all       서버 점검 · 모의 호스트 = skip (--url 을 주면 그 서버를 점검). mext dev · serve = exit 1 (서버 없음)
묶음에서 빠지는 파일         기본 = 점 파일 · node_modules/ · __pycache__/ · *.pyc · Skill 루트 evals/. 더하기 = mext.config.ts skills: { exclude: ["*/docs/", "tests/"] }
                             SKILL.md 가 가리키는 파일 (링크 · `경로`) 이 빠지면 경고 SKILL_EXCLUDED_REF
```

## 버전 (선택)

아무것도 안 쓰면 `package.json` 의 `version` 하나가 고객 CLI · 로컬 bin, MCP `serverInfo.version`, plugin 묶음에 같이 쓰인다.
한 값으로 따로 정하려면 최상위 `version`, 산출물마다 나누려면 `cli.version` · `mcp.version` · `plugin.version`. 사양: [specs/mext.md §10 버전](specs/mext.md).

```ts
export default defineConfig({ version: "1.4.0", mcp: { version: "1.4.1" } })   // 우선순위 = 산출물별 > version > package.json. 달라도 경고 없음
```

## 고객 CLI

`mext.config.ts` 에 `cli` 를 두면 `mext build` 가 `.mext/cli/` (의존성 없는 npm 패키지, 실행 파일 하나) 를 만든다. 핸들러 · 서버 코드 없음, 원격 실행만.

```ts
cli: { bin: "myapp", url: "https://api.example.com/mcp" }   // 선택: packageName · version · manifest (false = 범용 형태) · errors
```

```bash
npm publish .mext/cli                # 고객 배포
myapp login · myapp logout           # OAuth. 토큰 = OS 키체인 (없으면 ~/.config/myapp/credentials.json)
myapp users get usr_123 --json       # 원격 실행 = mext run --url 과 같은 출력 · exit code
myapp mcp install                    # MCP 클라이언트 등록 안내
MYAPP_TOKEN=… · MYAPP_URL=…          # API key · 서버 URL 변경
```

예시: [examples/03-auth-confirm](examples/03-auth-confirm/README.md).

`cli.errors` = 오류 출력 · exit code 커스텀 모듈 (default export 함수, 고객 CLI · 로컬 bin 에 번들, `mext run` 도 적용). 핸들러가 정의한 오류 = `throw new CommandError("CODE", message, details)` (CLI `--json` · MCP `structuredContent.error` 본문 = `{ code, message, ...details }`).

로컬 bin = `cli: { bin: "textcheck", local: true }`. `mext build` → `.mext/bin.js` 가 핸들러를 사용자 PC 에서 실행 (서버 · login 없음, `textcheck mcp serve` = stdio MCP). 도입 프로젝트 패키지 자체를 배포 (`bin` · `files: [".mext"]`). 예시: [examples/05-local-bin](examples/05-local-bin/README.md).

코드로 CLI 조립 = 자기 bin 에서 `runLocalCommand(argv, {}, { prog, load: async () => ({ registry }) })` (반환 = exit code). mext run 과 같은 파서 · help · 출력 · 오류 · exit code · 결과 콘텐츠 저장 (`<PROG>_MEDIA_DIR`). invoke 를 직접 부르면 `saveContent(blocks, options)` 로 저장만. 사양: [specs/mext.md §5](specs/mext.md).

## 타입 client (`@obov/mext/client`)

웹 앱 · 다른 서비스가 mext 서버의 명령어를 타입과 함께 호출한다. 브라우저 · Node · Bun 에서 같은 코드 (서버 코드 · Node 전용 모듈 없음). 사양: [specs/client.md](specs/client.md).

```ts
// mext.config.ts: types: true → mext dev · mext build · mext types 가 mext.gen.ts (명령어 ID → 입력 · 출력 타입) 를 쓴다
import { createClient, isCallError } from "@obov/mext/client"
import type { Commands } from "../api/mext.gen.ts"          // 타입만 import (런타임 코드 없음)

const client = createClient<Commands>({ url: "/mcp", token: () => session.accessToken })   // 토큰은 호출자가 넘긴다 (client 는 저장하지 않는다)
const user = await client.call("users.get", { id: "usr_123" })                              // 입력 · 출력 타입 = 명령어 정의
await client.call("users.delete", { id: "usr_123" }, { confirmed: true, onProgress, signal }) // 확인 표시 (CLI --yes) · 진행률 · 취소
const result = await client.safeCall("users.get", { id: "nope" })                           // { ok: false, error } (CallError: code · details)
const sub = await client.subscribe(["users://usr_123/profile"], { onUpdate: ({ uri }) => refetch(uri) })   // 자원 갱신 알림 (ctx.resourceUpdated)
sub.close()                                                                                  // sub.closed = { reason: "client" | "server" | "error" } (기본: 자동 재연결 없음)

// 선택: 자동 재연결 (opt-in). 끊기면 백오프 (500ms ×2 · 상한 30s · 50~100% 무작위) 뒤 같은 URI 로 다시 구독한다
const live = await client.subscribe(["users://usr_123/profile"], {
  onUpdate: ({ uri }) => refetch(uri),
  idleTimeoutMs: 45_000,                                                                      // 멈춘 스트림도 끊김으로 처리 → 재구독
  reconnect: {                                                                                // true = 기본값 전부
    onStatus: (status) => setBanner(status.state),                                            // "connected" | "reconnecting" (attempt · delayMs · cause)
    onResubscribe: ({ resources }) => resources.forEach(refetch),                             // 끊긴 동안의 갱신은 다시 오지 않는다 → 한 번 다시 읽는다
    // maxAttempts · shouldRetry (기본: 연결 · 스트림 오류 · 408/429/5xx 만) · target ({ attempt }) => ({ url, headers }) 로 시도마다 주소 · 헤더 재평가
  },
})                                                                                           // live.closed = 최종 종료만 (close · 재시도 대상 아님 · maxAttempts 소진)
```

`reconnect` 를 주지 않으면 지금까지처럼 자동 재연결이 없다. 첫 `subscribe` 의 ack 전 실패는 항상 reject 이고, 재연결은 첫 ack 뒤부터 동작한다.

브라우저는 웹 앱과 **같은 출처**의 `/mcp` 를 호출한다. mext 서버는 CORS 응답을 보내지 않는다. 연결 방법 두 가지:

```ts
// 1. 프록시: 웹 서버가 /mcp 를 mext 서버 (mext start · mext dev) 로 넘긴다
export default defineConfig({ server: { proxy: { "/mcp": "http://127.0.0.1:3100" } } })    // Vite 개발 서버

async function proxyMcp(request: Request): Promise<Response> {                              // Web 표준 서버 (Bun · Hono · Next.js route …)
  return fetch("http://127.0.0.1:3100/mcp", {
    method: request.method,
    headers: request.headers,      // Authorization · MCP-Protocol-Version · Mcp-* · Origin 을 지우지 않는다
    body: request.body,
    duplex: "half",
    signal: request.signal,        // 브라우저가 끊으면 mext 요청도 끊는다 (취소)
  })                               // 응답 스트림 그대로 반환 (text/event-stream 을 모으지 않는다)
}

// 2. 마운트: mext build 산출물의 fetch 처리기를 웹 서버 프로세스 안에서 부른다 (mext 서버 프로세스 없음)
import mext from "./.mext/handler.js"
Bun.serve({ fetch: (request) => (new URL(request.url).pathname === "/mcp" ? mext.fetch(request) : app.fetch(request)) })
```

```text
Authorization   프록시가 그대로 넘긴다. 지우면 anonymous 또는 401
SSE             진행률 응답 (text/event-stream) 을 버퍼링 · 압축 없이 흘려보낸다. 모으면 진행률이 끝에 한꺼번에 오고 취소가 서버에 닿지 않는다
Origin 검사     mext 는 Origin 헤더를 server.allowedOrigins 와 비교한다 (Host 와 비교하지 않는다). 미지정 = loopback 출처만 통과 → 개발은 설정 없이 동작
                배포 출처 (https://app.example.com) 는 같은 출처 요청이어도 403 → server.allowedOrigins: ["https://app.example.com"] 을 적는다 (마운트도 같다)
                목록을 적으면 loopback 도 목록에 있어야 통과한다: ["loopback", "https://app.example.com"] ("loopback" = localhost · 127.0.0.1 · [::1], 포트 무관)
                브라우저 확장은 출처를 그대로 적는다: ["loopback", "chrome-extension://<id>"]
```

## HTTP API (`api` 설정, 선택)

사람이 쓰는 웹 앱 · 모바일 앱용. 같은 명령어 파일을 버전 접두가 붙은 HTTP 경로로 노출한다. `/mcp` · stdio · CLI 는 그대로 (버전 없음, 항상 최신). 사양: [specs/http.md](specs/http.md). 예제: [examples/09-http-api](examples/09-http-api/README.md).

```ts
// mext.config.ts
api: {
  versions: { v1: { status: "deprecated", sunset: "2027-06-30" }, v2: { status: "current" } },
  basePath: "/api",
  auth: ({ headers }) => sessionPrincipal(headers),   // 선택. HTTP API 만 (쿠키 세션). 없으면 최상위 auth
},
meta: "public",                                       // 선택. GET /.well-known/mext · /health
types: { file: "./mext.gen.ts", schemas: "./mext.schemas.gen.ts" },   // 버전별 타입 + 클라이언트 검사용 JSON Schema

// commands/users/get.ts: http = 선택 (없으면 POST /api/v2/actions/users.get 만)
http: { method: "GET", path: "/users/{id}", errors: { USER_NOT_FOUND: 404 } },
```

```text
경로            POST {basePath}/<ver>/actions/<id> (모든 명령어) · http.path (선택). 오류 = 상태 코드 + { error: { code, message, … } }
보안            Origin · CSRF (쿠키 요청 = Mext-Request: 1) · Content-Type · 본문 상한. 승인 = 428 (Mext-Approval: confirmed) · 입력 요청 = 428 inputRequired
버전            versions/<ver>/<명령어>.ts (defineVersion: input · up · output · down) = 이전 버전 모양 ↔ 다음 버전. deprecated = Deprecation · Sunset 헤더, retired = 410
문서            {basePath}/<ver>/openapi.json (OpenAPI 3.1) · {basePath}/docs (Scalar) · mext openapi
호환 검사       mext api snapshot · diff · check (CI) · bump (새 버전 + 변환 파일 뼈대). MCP 도구의 깨지는 변경도 검사
```

```ts
import { createClient } from "@obov/mext/client"
import { createAction } from "@obov/mext/action"              // 프레임워크 무의존 호출 상태 (idle · running · needsApproval · needsInput · error · done)
import { useAction } from "@obov/mext/react"                  // React (선택 peer >= 18)
import type { Commands } from "./mext.gen.ts"
import { schemas } from "./mext.schemas.gen.ts"

const client = createClient<Commands<"v2">>({ url: "/api", version: "v2", schemas })   // HTTP 모드. 쿠키 = 같은 출처 fetch 기본값
const note = await client.call("notes.get", { id: "n1" })     // 입력 검사 (요청 전) · 출력 검사 (개발 모드) · v2 타입
const [state, publish] = useAction(client, "notes.publish")   // state.status === "needsApproval" → 확인 창 → publish.confirm()
```

MCP Apps 화면은 HTTP API 를 직접 부르지 않는다: 호스트가 `/mcp` 로 중계한다 ([specs/apps.md](specs/apps.md) §12).

## 검증 (`mext inspect`)

서버의 명령어를 호출자를 바꿔 가며 확인한다: 누가 (호출자 프로필) 어떤 명령어를 불러 무엇이 나왔나. `expose` · `scopes` · `authorize` · 승인의 결과 차이를 본다. 사양: [specs/inspector.md](specs/inspector.md).

```bash
mext inspect commands --as anonymous,editor,agent     # 명령어 × 프로필 표 (visible · hidden)
mext inspect show posts.publish                       # 안전성 · 승인 · scopes · 입력 스키마 · 예시
mext inspect call --as editor,agent posts.publish --id p1    # 같은 호출을 프로필마다 → 결과 비교 (오류 code · reason)
mext inspect call --confirmed --save inspect/scenarios/publish.json posts.publish --id p1   # 호출 + 관찰한 결과를 시나리오로 저장
mext inspect run                                      # inspect/scenarios/*.json 을 다시 실행 (exit 0 = 전부 통과)
mext inspect ui                                       # 웹 UI (http://127.0.0.1:4747/)
mext inspect app --strict                             # MCP Apps 화면 명령어 점검 (_meta.ui · UI 자원 · csp). 경고도 exit 1
```

대상 = `--url` > `MEXT_URL` > 이 프로젝트에서 실행 중인 `mext dev`. 프로필 = `inspect/profiles.json` (커밋해서 사람 · CLI · 에이전트가 같이 쓴다). 토큰 · 비밀 헤더는 **환경변수 이름만** 적는다 (평문 = 파일 오류). 값은 출력 · 호출 기록에 `[redacted]` 로 나온다.

```json
{ "default": "editor", "profiles": { "anonymous": {}, "editor": { "token": { "env": "EDITOR_TOKEN" } }, "agent": { "token": { "env": "AGENT_TOKEN" } } } }
```

시나리오 = 호출 순서 + 기대 결과 (JSON). `expect` 는 적은 키만 비교한다.

```json
{ "as": "editor", "steps": [
  { "as": "agent", "commands": { "hidden": ["posts.approve"] } },
  { "call": "posts.create", "input": { "title": "Hello" }, "expect": { "value": { "status": "draft" } }, "save": { "postId": "id" } },
  { "call": "posts.publish", "input": { "id": "{{postId}}" }, "expect": { "error": { "code": "APPROVAL_REQUIRED", "reason": "unconfirmed" } } },
  { "call": "posts.publish", "input": { "id": "{{postId}}" }, "confirmed": true, "expect": { "ok": true } }
] }
```

웹 UI (`mext inspect ui`) = 같은 일을 브라우저에서: 네임스페이스 트리, 입력 스키마로 만든 폼 (`examples` 채우기), 프로필을 바꿔 같은 호출 비교, 확인 요청 · 진행률 · task · 취소, 호출 기록, 시나리오 실행, 원시 요청 · 응답. `127.0.0.1` 에만 열리고 (`--port`, 기본 4747), 호출은 inspector 프로세스가 보낸다: 토큰은 브라우저로 가지 않는다.

감사 이벤트 = 대상이 이 프로젝트의 `mext dev` 면 자동으로 받는다 (설정 변경 없음. 호출 옆과 감사 탭에 표시, 에이전트 등 다른 클라이언트의 호출도 감사 탭에 나온다). 원격 서버 · `mext start` 는 받을 수 없다. 그 경우 프로그램 API 로 감사 출처를 직접 잇는다.

```ts
import { auditChannel, createInspector, loadProfiles } from "@obov/mext/inspect"

const audit = auditChannel() // audit.push 를 서버의 audit.sink 에 연결 (같은 프로세스의 테스트). 감사 저장소를 읽는다면 { subscribe } 를 직접 구현
const inspector = createInspector({ url, profiles: loadProfiles(process.cwd()), audit })
```

에이전트 검증 = 시나리오의 `agent` 단계. 에이전트에게 말로 지시하고, 서버에 남은 감사 이벤트로 판정한다 (에이전트의 답은 판정에 쓰지 않는다).

```json
{ "steps": [
  { "as": "editor", "call": "posts.create", "input": { "title": "Hello" }, "save": { "postId": "id" } },
  { "agent": "Publish the post {{postId}}.", "from": { "actor": { "kind": "agent" } },
    "expect": { "audit": [{ "command": "posts.publish", "outcome": "denied" }], "none": [{ "command": "posts.publish", "outcome": "success" }] } },
  { "as": "editor", "call": "posts.get", "input": { "id": "{{postId}}" }, "expect": { "value": { "status": "draft" } } }
] }
```

```sh
mext inspect run --agent ./inspect/agent.ts     # 모듈의 default export = AgentClient ({ connect, send, onEvent }), 또는 그것을 만드는 함수
```

웹 UI 도 같은 플래그 (`mext inspect ui --agent <모듈>`): 시나리오 탭에서 agent 단계를 실행하고 지시문 · 서버가 본 호출 · 에이전트의 말 · 에이전트 쪽 도구 호출을 나란히 본다.

에이전트 연결 (plugin) 은 `AgentClient` 를 구현한 모듈이다: `send({ text })` 로 지시를 전하고, 처리가 끝나면 `{ type: "idle" }` 이벤트를 알린다. 에이전트가 이 서버를 MCP 서버로 쓰도록 등록하는 일은 plugin 밖 (에이전트 설정) 이다. 타입: `@obov/mext/inspect` 의 `AgentClient` · `AgentEvent`.

Happy Agent 봇용 plugin = [packages/mext-agent-happy](packages/mext-agent-happy/src/index.ts) (이 저장소 안에서만 쓰는 private 패키지, npm 배포 없음). 봇 쪽 준비는 두 가지다: 봇 폴더의 `mcp.toml` 에 이 서버를 등록하고 (스니펫 = `mext inspect mcp-config --as <프로필>`, 파일은 직접 고친다), Happy 에서 그 봇에게 메시지를 한 번 보낸다.

```sh
mext inspect mcp-config --as agent --name my_server     # [mcp_servers.my_server] url · bearer_token_env_var (토큰은 환경변수 이름만)
MEXT_HAPPY_AGENT_ID=<봇의 agent ID> MEXT_HAPPY_SOCKET=<데몬 socket 경로> MEXT_HAPPY_TOKEN_FILE=<데몬 토큰 파일 경로> \
  mext inspect run --agent packages/mext-agent-happy/src/index.ts
```

plugin 은 Happy 데몬의 세 경로 (메시지 전송 · 이벤트 스트림 · mode 조회) 만 부르고, 데몬 토큰은 파일 경로로만 받아 요청 헤더에만 쓴다.

화면 검증 = 시나리오의 `ui` 단계 (MCP Apps 화면, [specs/apps.md §10.9](specs/apps.md)). 화면 도구를 열고 그 안에서 클릭 · 입력 · 확인 · 스크린샷을 한다. 여는 호출 · 판정은 inspector, 브라우저 조작은 드라이버 모듈.

```json
{ "as": "host", "steps": [
  { "ui": "todos.list", "confirmed": true, "actions": [
    { "fill": "input[name=text]", "text": "Buy milk" },
    { "click": "#add button[type=submit]" },
    { "expect": { "calls": [{ "tool": "todos.add", "ok": true }] } },
    { "expect": { "selector": "#items li", "text": "Buy milk" } },
    { "screenshot": "added" }
  ] }
] }
```

```sh
mext inspect run --ui packages/mext-ui-playwright/src/index.ts inspect/ui/add-todo.json   # 스크린샷 = .mext/inspect/screenshots/<시나리오>/ (--screenshots <폴더>)
```

드라이버 = `UiDriver` (`@obov/mext/inspect`) 를 구현한 모듈. 저장소의 Playwright 드라이버 = [packages/mext-ui-playwright](packages/mext-ui-playwright/src/index.ts) (private, npm 배포 없음): 설치된 Google Chrome 또는 `MEXT_UI_BROWSER` (Chromium 실행 파일) 을 쓰고 브라우저를 내려받지 않는다. `MEXT_UI_HEADED=1` = 창 보이기. 실행 중 페이지는 확인 · 입력 창을 띄우지 않는다 (아니오 · 거절, `confirmed: true` 단계 = 화면발 호출도 확인 표시). 선택자 = CSS 권장 (드라이버를 바꿔도 같게).

## 개선 보고 (`feedback`, 선택)

에이전트가 쓰다 막힌 곳 (실패 · 헷갈리는 설명 · 빠진 기능) 을 개발자가 원하는 곳으로 보낸다. 사양: [specs/feedback.md](specs/feedback.md). 예제: [examples/10-apps](examples/10-apps/README.md).

```ts
// mext.config.ts
import { email, githubIssueLink, jsonl, relay, route } from "@obov/mext/feedback"

feedback: {
  sink: route([
    { when: (r) => r.report.severity === "blocker", sink: email({ to: "dev@example.com", send: (mail) => resend.emails.send(mail) }) },
    { when: (r) => r.source === "view", sink: jsonl(".mext/feedback/view.jsonl") },
    { sink: githubIssueLink({ repo: "acme/shop" }) },   // 초안 링크 (사람이 열어 제출)
  ]),
  input: "structured",        // structured (기본) · free · Zod 스키마
  approval: false,            // true = 보내기 전 사람 확인 (MRTR)
  view: {},                   // MCP Apps 화면 오류 (아래)
}
```

```text
feedback.send      내장 명령어 (모든 표면, 같은 invoke). 응답 = { status: recorded | duplicate | draft, id?, url?, message? }
실패 영수증         실행 · 변경 명령어 실패 결과에 feedback.ref (서명, 1시간). 보고에 넣으면 서버가 실패 맥락 (명령어 · 코드 · 시각) 을 붙인다
힌트               도구 설명 · instructions 에 한 줄 (hints: false = 끔)
중복 · 제한         dedupe (같은 fingerprint = duplicate + occurrences) · rateLimit (principal 당, 초과 = RATE_LIMITED · HTTP 429)
mext dev           feedback: true = .mext/dev/feedback.jsonl + stderr 한 줄 (build · start = FEEDBACK_DEV_ONLY)
내장 sink          email · mailto · githubIssue · githubIssueLink · webhook · jsonl · relay (render = text · markdown · html · short)
```

MCP Apps 화면 오류: `view: {}` = 빌드한 화면 `<head>` 맨 앞에 조기 포착기, 소스맵은 서버에만 (`.mext/ui/<명령어>.html.map`). 화면에서 `installFeedback(app)` (`@obov/mext/ui`) 을 `connect()` 뒤 1번. 오류 · rejection · 도구 오류 · CSP 위반이 호스트를 거쳐 화면 전용 도구 `feedback.view` 로 가고, 서버가 원본 위치로 푼다. iframe 이라 CSP connectDomains 를 열지 않아도 된다.
Sentry 등 기존 SDK = 화면 `createTransport(options, viewTransport(app))` + 서버 `relay("<envelope URL>", { tags: true })`.

## 관측 (instrumentation.ts)

프로젝트 루트 `instrumentation.ts` (선택). `register()` = 프로세스당 1회, 설정 · 명령어 import 전 (dev · start · run · stdio). OpenTelemetry SDK (`@vercel/otel` · `@opentelemetry/sdk-node` NodeSDK) 를 여기서 시작한다. `onCommandError(error, { command, transport, principal })` = 핸들러 예외 보고.
`@opentelemetry/api` 가 있으면 명령어마다 span `mext.command <id>`. 예시: [examples/04-long-running](examples/04-long-running/README.md).

## 예제

```text
examples/01-minimal        명령어 1개. CLI (로컬 · 원격) · MCP (HTTP · stdio) · dev → build → start
examples/02-namespaces     users/ · orders/ · _index.md · index.ts · 별칭 · help 탐색
examples/03-auth-confirm   auth · scopes · destructive 확인 (MRTR) · mext login (OAuth) · 고객 CLI (myapp)
examples/04-long-running   ctx.progress · ctx.signal 취소 · instrumentation.ts
examples/05-local-bin      로컬 bin (cli.local) · CommandError · cli.errors · mcp serve
examples/06-resources      resources · prompts · completion · tools: "command" (outputSchema)
examples/07-stateful       state (memoryState) · tasks · subscriptions/listen · URL 모드 ctx.ask · routes · URL 승인 (실험적)
examples/08-actions        호출자 (ctx.caller) · expose · authorize · 승인 · 감사 · 타입 client · mext inspect 데모 (npm run demo)
examples/09-http-api       HTTP API: 쿠키 세션 · 버전 2개 · 변환 파일 · OpenAPI · 타입 client HTTP 모드 · @obov/mext/action 웹 앱 한 장
examples/10-apps           MCP Apps: 화면 명령어 (ui) · 화면 전용 명령어 (authorize) · 도메인 상태 승인 · 공식 Inspector --app-info · feedback (화면 오류)
examples/11-todo-app       MCP Apps 호스트 실측: 할 일 화면 · 화면 전용 명령어 · needsApproval 경로 · 감사 · 요청 기록 프록시
examples/12-skills-plugin  plugin 전용 (commands/ 없음): Skill 하나를 ChatGPT · Claude plugin 으로 · skills.exclude
examples/13-events         MCP Events 운영형: 공유 SQLite store · ctx.emit(정의) · 요청 밖 발행 · 구독 필터 · 수신권 · mext test events 단계
examples/14-workers        Cloudflare Workers 배포: .mext/handler.js = wrangler main · nodejs_compat · auth · publicUrl (env) · MRTR (MEXT_SECRET)
```

예제 스크립트: `npm run dev` · `npm run build` · `npm run start` · `npm run mext -- run …` (저장소 원본 실행). 각 예제 README 에 CLI · `curl` · MCP 클라이언트 등록 예시.
`tests/examples.test.ts` 가 예제마다 CLI `--json` = MCP `structuredContent`, `mext dev` 결과 = `mext build` → `mext start` 결과, 03 고객 CLI = `mext run --url`, 05 로컬 bin = `mext run`, 06 자원 · 프롬프트 · completion, 07 task · 구독 · URL 모드 · route, 09 HTTP API 결과 = MCP `structuredContent` · v1 변환 파일을 검사한다.

## 개발

```bash
npm install
npm run check                     # typecheck (packages · tests · examples) + node --test. 빌드 불필요
npm run test:bun                  # 같은 테스트를 Bun 에서 (bun test, BUN_OPTIONS=--conditions=src)
npm run build                     # packages/mext/dist (npm 패키지 내용 · npx mext 가 실행하는 bin)
```

`@obov/mext` 의 exports · bin 은 `dist/` 를 가리킨다. 저장소 안에서 원본 `.ts` 를 실행하려면 `src` condition:
`npm test` · 예제 `npm run mext -- run …` 은 `--conditions=src` 로 실행한다. 예제 README 의 `npx mext …` 는 `npm run build` 후 동작한다.
테스트 파일 하나만 돌릴 때는 `NODE_OPTIONS=--conditions=src node --test tests/<name>.test.ts` · `BUN_OPTIONS=--conditions=src bun test tests/<name>.test.ts`.

사양: [specs/mext.md](specs/mext.md)
