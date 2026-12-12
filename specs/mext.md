# mext — 파일 기반 CLI + MCP 프레임워크

이름: mext = MCP + Next (Next.js 식 파일 기반 라우팅).

도입 프로젝트가 `commands/` 에 명령어 파일을 작성하면, 같은 명령어가 CLI 와 MCP 서버 (Streamable HTTP) 로 함께 노출된다.
도입 프로젝트는 CLI 와 MCP 를 자신의 고객에게 제공한다. 고객의 CLI 와 MCP 클라이언트는 같은 서버 · 같은 auth 를 거친다.

```text
commands/**/*.ts ─► Scanner / Manifest ─► Command Registry ─┬─► CLI Adapter   mext run · myapp users get --id usr_123
                                                            └─► MCP Adapter   POST /mcp (Streamable HTTP)
resources/ · prompts/  (선택. MCP 전용, §12)
routes/                (선택. HTTP 경로, §12.4)
skills/                (선택. Registry 와 무관)
```

기본은 stateless. 상태가 필요한 기능 (tasks · 자원 구독) 은 도입 프로젝트가 주입한 저장소로 켠다 (§12.1).
사람이 쓰는 클라이언트용 버전 있는 HTTP API · OpenAPI · MCP 도구 호환 규칙 = specs/http.md (opt-in).
MCP Apps (도구 화면, io.modelcontextprotocol/ui): defineCommand ui · 화면 번들 · UI 자원 · 확장 협상 = specs/apps.md (opt-in).

## 1. 용어

```text
Command         실행 계약. 입력 스키마 · 핸들러 · 설명 · 안전성 메타데이터
Registry        스캔된 Command 의 집합. 어댑터의 유일한 입력
Adapter         Registry 를 인터페이스로 노출 (CLI · MCP). 비즈니스 로직 없음
Skill           에이전트용 작업 지침. 실행 어댑터 아님
Resource        MCP 자원. URI 로 읽는 데이터 (resources/read). MCP 전용 (§12.3)
Prompt          MCP 프롬프트 템플릿 (prompts/get). 고객이 골라 쓴다. Skill 과 별개 (§12.3)
Route           MCP 엔드포인트 밖의 HTTP 경로 처리기. URL 모드 elicitation 의 연결 페이지 · callback 등 (§12.4)
State           도입 프로젝트가 주입하는 저장소 (store) · 메시지 버스 (bus). 없으면 stateless (§12.1)
도입 프로젝트   mext 를 의존성으로 설치해 자신의 CLI · MCP 서버를 만드는 프로젝트
고객            도입 프로젝트가 배포한 CLI · MCP 서버를 쓰는 사용자 · 에이전트
mext CLI        운영자 (도입 프로젝트 개발자) 도구. 로컬 실행 · 서버 실행 · 빌드 · 배포된 앱 원격 테스트
고객 CLI        도입 프로젝트가 고객에게 배포하는 CLI (예: myapp). 원격 실행 (기본) 또는 로컬 bin (cli.local, §5)
```

## 2. 도입 흐름

도입 프로젝트는 패키지 하나 설치, `commands/` 작성만으로 CLI 와 MCP 서버를 함께 얻는다.

```bash
# 운영자 (도입 프로젝트)
npm install @obov/mext
npx mext run users get --id usr_123                         # 로컬 실행
npx mext dev                                                # 개발 MCP 서버 (파일 감시). POST http://127.0.0.1:<port>/mcp
npx mext dev --stdio                                        # 개발 MCP 서버 (stdio)
npx mext build                                              # .mext/ (서버 산출물 · manifest · 고객 CLI)
npx mext start                                              # 운영 MCP 서버. .mext/ 만 사용 (--stdio 가능)
npx mext login --url https://staging.example.com/mcp        # 배포된 앱 토큰 발급
npx mext run --url https://staging.example.com/mcp users get --id usr_123   # 배포된 앱 원격 테스트
npm publish .mext/cli                                       # 고객 CLI 배포

# 고객
myapp login                      # 토큰 발급 · 저장
myapp users get --id usr_123     # 원격 실행. 서버의 POST /mcp 호출
myapp logout                     # 토큰 폐기 · 삭제
myapp mcp install                # MCP 클라이언트 등록 명령 안내
```

```text
고객 PC                             도입 프로젝트 서버
myapp users get ─── 토큰 ───┐
                            ├─► POST /mcp ─► auth ─► core ─► 핸들러
MCP 클라이언트 ──── 토큰 ───┘
```

```text
my-project/
├── commands/
│   └── users/
│       ├── _index.md            # 네임스페이스 설명 (선택)
│       └── get.ts
├── resources/                   # 선택. MCP 자원 (§12.3)
├── prompts/                     # 선택. MCP 프롬프트 (§12.3)
├── routes/                      # 선택. HTTP 경로 (§12.4)
├── skills/                      # 선택. Command 와 별개
├── instrumentation.ts           # 선택. OpenTelemetry 등록 (§11)
├── mext.config.ts
├── .mext/                       # mext dev · mext build 산출물 (git 제외)
└── package.json
```

npm 패키지 = `@obov/mext` (`packages/mext`).
npm 패키지 내용 = 컴파일된 JS (`dist/`) + `.d.ts`. 저장소 안 개발 · 테스트는 `src` export condition 으로 원본 `.ts` 실행.
고객 CLI 실행 파일 이름 = `mext.config.ts` 의 `cli.bin`. 고객 CLI 는 도입 프로젝트와 별개 npm 패키지 (`.mext/cli/`).
운영자 명령은 mext CLI, 고객 명령은 고객 CLI. 고객 CLI 에는 핸들러 · 서버 실행 · 로컬 실행이 없다. 예외 = 로컬 bin (`cli.local`, §5).
`myapp mcp install` · `mext mcp install` = MCP 클라이언트 (Claude Code 등) 등록 명령 안내 출력. 클라이언트 설정 파일은 쓰지 않는다.

## 3. 명령어 파일 규약

`commands/` 아래 폴더 = 네임스페이스, `.ts` 파일 = 명령어.
명령어 ID 표준 형식 = 점 구분 경로. `commands/users/get.ts` → `users.get`. CLI 는 공백 구분 (`users get`), MCP 는 ID 그대로.
`_index.md` = 네임스페이스 설명. 없으면 생성된 목록만.
개발 모드 = 런타임 스캔. 배포 = 빌드 시 manifest 생성. ID 중복 · 충돌은 빌드 오류.
명령어 모듈 최상위 부수효과 금지 (빌드 · help 가 모듈을 import 한다). 자원 연결은 `app` 팩토리 · 핸들러 안에서.

파일 규칙

```text
index.ts             네임스페이스 자체 명령어. commands/users/index.ts → users
private              `_` · `.` 접두 파일 · 폴더는 명령어 아님 (`_index.md` 포함)
폴더 정책            `_policy.ts` = 그 폴더 아래 명령어의 공통 정책 (§4 폴더 정책). 명령어 아님
제외                 *.test.ts · *.spec.ts · *.d.ts
충돌                 같은 레벨의 users.ts 와 users/ 공존 = 빌드 오류
세그먼트             kebab-case 만
동적 인자            없음. 인자는 input 스키마로만
별칭                 defineCommand 의 aliases. 같은 네임스페이스 안 kebab-case 세그먼트, 루트 금지. 응답 · help 는 정식 ID
```

## 4. Command 계약

```ts
// commands/users/get.ts
import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Get a user by ID",
  input: z.object({ id: z.string() }),
  readOnly: true,
  examples: [{ id: "usr_123" }],
  async execute({ id }, ctx) {
    return ctx.app.db.users.findById(id)
  },
})
```

```text
description            필수. help · MCP 설명의 원본
title                  선택. 사람이 읽는 이름 (예: "Todos"). MCP 명령어별 도구의 title · annotations.title (§12.2). 없음 = 명령어 ID
icons                  선택. 아이콘 목록 (MCP Icon). MCP 명령어별 도구의 icons (§12.2). 형식 = 아래 아이콘
input                  필수. Zod 스키마. 검증 · CLI 플래그 · help · MCP inputSchema (JSON Schema 2020-12) 의 원본
output                 선택. MCP outputSchema 의 원본 (tools: "command", §12.2). 있으면 모든 어댑터가 반환값을 검증
readOnly · destructive · requiresConfirmation · scopes   안전성 메타데이터. 서버가 강제
task                   선택. true 또는 { ttlMs }. 장시간 명령어. 조건이 맞으면 MCP tasks 확장으로 실행 (§12.6)
audit                  선택. 감사 이벤트의 대상 · 요약 · 입력 가림 (§11.1)
expose                 선택. 표면별 노출. 기본 = 모든 표면 (아래 표면별 노출)
authorize              선택. 실행 가드 (input, ctx). true 만 통과, 그 외 반환값 · 예외 = PERMISSION_DENIED (아래 실행 가드)
needsApproval          선택. 사람의 승인이 필요한 호출. true 또는 조건식 (input, ctx). requiresConfirmation 의 일반형 (아래 승인)
examples               선택. help · 오류 응답에 사용
positional             선택. CLI positional 인자로 받을 input 키 순서 (positional: ["id"])
aliases                선택. 별칭
tool                   선택. "standalone" = execute · split 노출에서도 이 명령어를 별도 도구로 노출하고 dispatcher 경로에서 뺀다 (§12.2 별도 도구)
events                 선택. { "<이름>": Zod 스키마 }. 이 명령어가 ctx.emit 으로 낼 수 있는 이벤트 (§11.2)
```

문서 (help · MCP 설명) 는 스키마와 메타데이터에서 생성한다. 수동 문서는 `_index.md` 의 보충 설명만.

아이콘 (명령어 icons · mext.config.ts mcp.icons 공통)

```ts
title: "Todos",
icons: [{ src: "./todos.svg" }, { src: "https://example.com/todos-dark.png", mimeType: "image/png", sizes: ["48x48"], theme: "dark" }],
```

```text
형식              MCP Icon { src, mimeType?, sizes?: string[], theme?: "light" | "dark" } 배열 (2025-11-25 · 2026-07-28 같은 모양)
src               https URL · data: URI · 상대 경로 (./ · ../ 로 시작. 명령어 icons = 명령어 파일 기준, mcp.icons = 프로젝트 루트 기준)
상대 경로         로드 · 빌드 때 파일을 읽어 data: URI (base64) 로 인라인. mimeType 없음 = 확장자 (.svg .png .jpg .jpeg .webp .ico)
                  .mext/manifest.json 에 인라인 값을 쓴다 (mext start · handler.js 는 원본 파일을 읽지 않는다)
상한              인라인 파일 1개 64KB
오류              명령어: 형식 (빈 src · https 아닌 URL · 모르는 확장자 · sizes · theme) = defineCommand TypeError,
                  파일 없음 · 상한 초과 = 빌드 오류 INVALID_ICON (mext dev = 로드 오류). mcp.icons = 설정 오류
title             빈 문자열 = defineCommand TypeError. dispatcher 도구 (execute) 의 title 은 바뀌지 않는다
```
핸들러 반환값은 어댑터 공통. 표시 형식만 어댑터가 정한다.

결과 콘텐츠 (이미지 · 오디오 · 자원 링크)

```ts
import { image, resourceLink, withContent } from "@obov/mext"

execute: async ({ id }) => image(await renderPng(id), "image/png"),        // 콘텐츠만 (값 없음)
execute: async ({ id }) => withContent({ id, width: 800 }, [                 // 값 + 콘텐츠
  image(png, "image/png"),
  resourceLink({ uri: `charts://${id}`, name: "chart.png", mimeType: "image/png" }),
]),
```

```text
헬퍼            image(data, mimeType) · audio(data, mimeType). data = Uint8Array · ArrayBuffer · base64 문자열. mimeType = image/* · audio/*
                resourceLink({ uri, name, title?, description?, mimeType?, size? })
                형식 오류 (빈 data · base64 아님 · mimeType · uri) = TypeError (핸들러 버그 = EXECUTION_ERROR)
반환            콘텐츠 하나 = 값 없음 · withContent(value, [콘텐츠…]) = 값 + 콘텐츠 (빈 목록 = 값만). 그 외 반환값 = 지금과 같다
                값 안에 넣은 콘텐츠 = 콘텐츠가 아니라 값의 일부 (JSON = MCP 블록 모양 { type, data, mimeType })
MCP             content = 값 text + 콘텐츠 블록 (image · audio · resource_link, 반환 순서). structuredContent = 값
                콘텐츠만 = 블록만 · structuredContent 없음 (받는 쪽 CLI --json · 타입 client = null)
                HTTP · stdio · task 완료 결과 (tasks/get) 같다
output 스키마    값만 검증 (콘텐츠 제외). 콘텐츠만 반환 + output 선언 = undefined 를 검증 (실패 = EXECUTION_ERROR)
감사            audit.target · summary 의 result = 값. 콘텐츠는 이벤트에 없다
CLI             값 = 지금 출력 그대로 (--json = structuredContent 와 같은 값, 콘텐츠만 = null)
                image · audio = 파일 저장 + stderr 1줄 "saved <mimeType> (<크기>) → <경로>". resource_link = stderr "resource <uri> (<name>)"
                폴더 = <BIN>_MEDIA_DIR (mext run = MEXT_MEDIA_DIR), 없으면 실행마다 새 임시 폴더. 파일 = <명령어 ID>-<순번>.<확장자 (mimeType)>
                로컬 (mext run · 로컬 bin) · 원격 (고객 CLI · mext run --url) 같다
타입 client     call 반환 = 값 (콘텐츠만 = null). 콘텐츠 = CallOptions.onContent(blocks) (MCP 블록 그대로, 값 text 제외)
                CommandTypes output = withContent 의 값 타입 (콘텐츠만 = null)
```

`ctx` 항목

```text
ctx.principal    요청 주체. 서버가 요청마다 Authorization 헤더에서 추출 (CLI 원격 실행 · MCP 동일). CLI 로컬 실행 · MCP stdio = kind local
ctx.caller       호출자 맥락. 표면 · 행위자 · client (아래 호출자 맥락)
ctx.signal       AbortSignal. MCP · CLI 원격 = SSE 응답 스트림 종료 (CLI 는 SIGINT 에서 스트림을 닫는다), CLI 로컬 = SIGINT, MCP stdio = notifications/cancelled
                 abort 된 signal.reason = AbortReason (Error, name "AbortError", 읽기 전용 kind). 원인을 가른다:
                   cancelled     요청자가 취소: notifications/cancelled · tasks/cancel · CLI 로컬 SIGINT
                   shutdown      서버가 내려간다: SIGTERM · SIGINT 종료 · close() · stdin EOF 상한 초과
                   disconnected  응답 연결이 끊김: MCP · HTTP API 의 응답 스트림 종료 (CLI 원격 SIGINT 도 서버에는 이것. task 는 tasks/cancel 이라 cancelled)
                 핸들러가 끝나 응답을 쓴 뒤의 연결 정리는 signal 을 abort 하지 않는다 (MCP HTTP · stdio)
                 핸들러는 ctx.signal.reason 이 AbortReason 인지 보고 kind 를 읽는다. 실행 · 감사 판정 (INTERRUPTED · 이벤트 버림) 은 kind 와 무관하게 signal.aborted 기준
ctx.progress()   진행률 보고. CLI = stderr 표시, MCP = notifications/progress
ctx.ask()        확인 · 추가 입력 요청. 서버 = InputRequiredResult (MRTR). CLI 는 이를 대화형 프롬프트로 받아 재시도
                 kind = confirm (boolean) · input (schema 로 검증된 값) · url (boolean, §12.4)
                 task 실행 중 = 재실행 없이 대기, tasks/update 로 답 수신 (§12.6)
ctx.task         task 로 실행 중일 때만 { taskId } (§12.6, CreateTaskResult 의 taskId 와 같다). 동기 실행 · CLI 로컬 · HTTP API = undefined
ctx.resourceUpdated(uri)
                 자원 갱신 알림 (§12.5). 구독 없음 · 로컬 CLI 실행 = no-op
ctx.publicUrl    URL | undefined. 이 서버의 실효 공개 URL (§6 보안 server.publicUrl). 접근마다 새 URL 이고 href 는 "/" 로 끝난다 (https://api.example.com/)
                 HTTP 요청 (MCP /mcp · HTTP API) = server.publicUrl > 요청 URL origin (PRM resource 와 같은 결정 · 같은 origin)
                 요청 없음 (MCP stdio · 로컬 CLI) = server.publicUrl 또는 undefined. task 실행 ctx 도 같은 값
                 앱이 공개 URL 을 환경변수로 따로 조립하지 않도록 쓴다 (승인 페이지 · 콜백 링크 · ctx.ask url)
ctx.emit(name | 정의, payload)
                 도메인 이벤트 (§11.2). 선언한 이름 (또는 그 정의 객체) · 스키마만. 호출이 성공해야 config.events.sink 로 전달
```

구조화 오류

```text
UNKNOWN_COMMAND     요청 ID · suggested (유사 ID) · usage
INVALID_ARGUMENT    missing_fields · expected_schema · examples
UNAUTHENTICATED     토큰 없음 · 잘못된 토큰. CLI 는 login 안내
PERMISSION_DENIED   필요한 scopes · 보유 scopes · reason (anonymous · read_only · scope · authorize)
APPROVAL_REQUIRED   사람의 승인 없이 실행할 수 없다. reason (unconfirmed · human_required) (아래 승인)
```

핸들러 정의 오류 = `CommandError`

```ts
import { CommandError } from "@obov/mext"
throw new CommandError("SUBMIT_REJECTED", "2 tasks failed validation", { reasons: [{ task, file, path, code, reason }] })
```

```text
응답 본문      { code, message, ...details }. MextError toJSON 과 같은 모양. details 의 code · message 키는 무시
code           대문자 스네이크 (^[A-Z][A-Z0-9_]*$). mext 예약 code = 생성 시 TypeError
               예약 = 위 5개 · INPUT_UNAVAILABLE · INPUT_DECLINED · RATE_LIMITED (specs/feedback.md §7) · EXECUTION_ERROR · EXECUTION_FAILED · INTERRUPTED · BUILD_ERROR · REMOTE_ERROR
details        선택. JSON 직렬화 가능한 객체
전달           MCP = isError + structuredContent.error (HTTP · stdio). CLI --json = 같은 본문. 고객 CLI · mext run --url = 서버 본문 그대로
CLI            사람용 = "error: <message>", exit code 1. cli.errors 입력 = code · message · details 그대로
관측           onCommandError 미보고 (의도된 오류). span = ERROR + mext.error.code = code
그 외 예외      EXECUTION_ERROR. message 만 전달 (상세 · stack 미전달)
```

`ctx.principal` 형식

```ts
interface Principal {
  id: string                         // "local:obov" | "user_123"
  kind: "local" | "token" | "anonymous"
  scopes: string[]                   // "*" = 전체
  claims?: Record<string, unknown>   // 검증된 토큰 내용. 토큰 원문은 포함하지 않는다
  actor?: Actor                      // 행위자. 없음 = 미확정 (아래 호출자 맥락)
  surface?: string                   // 논리 표면. 없음 = 어댑터 기본 (아래 호출자 맥락)
}
```

```text
HTTP · CLI 원격    mext.config.ts 의 auth 함수가 요청마다 Authorization 헤더로 생성
                   auth 미설정 = anonymous, scopes 없음 → readOnly 명령어만 실행
                   잘못된 토큰 = 401 UNAUTHENTICATED. anonymous 로 낮추지 않는다
로컬 · stdio       { id: "local:<OS 사용자>", kind: "local", scopes: ["*"] }. mext.config.ts 로 변경 가능
```

호출자 맥락 = `ctx.caller`

```ts
interface Caller {
  surface: string                           // 논리 표면. "cli" | "mcp" | "stdio" 또는 auth · localPrincipal 이 정한 이름
  transport: "local" | "http" | "stdio"     // 핸들러를 실행한 어댑터
  actor?: Actor                             // 없음 = 서버가 정하지 않음
  client?: ReportedClient                   // 자가 신고
}
interface Actor {
  kind: "human" | "agent" | "service" | "system"
  id?: string
}
interface ReportedClient {                  // 클라이언트가 보낸 값 그대로. 검증되지 않는다
  name: string
  version?: string
}
```

```text
surface         principal.surface, 없으면 어댑터 기본: mext run · 로컬 bin = cli, POST /mcp = mcp, stdio = stdio
                principal.surface = kebab-case 이름 (예: 웹 앱 세션 = "web"). 같은 POST /mcp 요청을 호출자별로 나누는 수단
transport       핸들러를 실행한 어댑터. principal.surface 와 무관
actor           principal.actor 그대로. auth · localPrincipal 이 정한 값만 쓴다. mext 는 추정하지 않고 (없음 = undefined),
                client 신고 값 · 헤더로 정하지 않는다
client          MCP clientInfo. 2026-07-28 = 요청 _meta, stdio 2025 = initialize. HTTP 2025 요청 · 로컬 CLI = 없음
                클라이언트가 고른 값 = 권한 · 노출 판정의 근거가 아니다. 기록 · 표시용
원격 CLI        고객 CLI · mext run --url = 서버가 핸들러를 실행 → 기본 surface mcp, transport http.
                MCP 클라이언트와 같은 경로라 mext 는 둘을 구분하지 못한다 (client.name 은 자가 신고).
                구분이 필요하면 auth 가 토큰 (발급 대상 · claims) 으로 판별해 principal.surface · actor 를 정한다
형식 오류       principal.actor · surface 형식 오류 = auth 예외와 같음 (HTTP 500 + stderr), localPrincipal = 실행 오류
적용            명령어 ctx 만. 자원 · 프롬프트 · route ctx 에는 없다
```

```ts
auth: (req, { app }) => Principal | Promise<Principal>
// 두 번째 인자 { app, publicUrl, resource } (McpAuthContext) 는 선택. 1인자 auth (req) => … 는 그대로 동작 (onStart 도 앞당겨 실행하지 않는다)
// app   () => Promise<MextApp | undefined>. 호출할 때만 app 을 만든다 (ctx.app 과 같은 인스턴스, 프로세스당 1회).
//       불투명 토큰 · 철회 목록 조회용: auth: async (req, { app }) => { const db = (await app())!.db; … }
//       app · onStart 미설정 = undefined 로 resolve. 생성 실패 = app() reject = auth 예외와 같음 (500 + onerror, 다음 요청에서 재시도).
//       auth 가 app() 를 부르지 않으면 영향 없음. api.auth · route export auth · 루트 메타 경로도 같은 두 번째 인자를 받는다
// publicUrl  URL. 요청의 실효 공개 URL (server.publicUrl > 요청 URL origin). 접근마다 새 URL, href 는 "/" 로 끝난다. 모든 auth 호출 경로가 같은 규칙
// resource   string | undefined. 실효 resource = PRM resource 와 같은 값 (oauth.resource > server.publicUrl + /mcp > 요청 URL origin + /mcp). oauth 설정 없음 = undefined
//       토큰 audience 검사는 앱이 한다 (mext 는 값만 준다): if (claims.aud !== ctx.resource) throw unauthenticated("invalid_token")
// req = { authorization, headers, surface, client, protocolVersion?, clientCapabilities? }
//   authorization   Authorization 헤더 원문
//   headers         요청 헤더 (Web Headers). 세션 쿠키 · 프록시가 붙인 헤더
//   surface         어댑터 기본 표면 ("mcp")
//   client          ReportedClient | undefined. 자가 신고 값. 주체 · 행위자 판정에 쓰지 않는다
//   protocolVersion      string | undefined. POST /mcp 만 (그 밖의 경로 = 필드 없음). 자가 신고 값: 기록 · 진단용, 주체 · 권한 · 표면 판정에 쓰지 않는다
//                        2026-07-28 = 요청 _meta "io.modelcontextprotocol/protocolVersion". 2025 = initialize 의 params.protocolVersion, 그 밖의 요청 = MCP-Protocol-Version 헤더
//   clientCapabilities   Record<string, unknown> | undefined. POST /mcp 만. 자가 신고 값 (위와 같은 취급).
//                        2026-07-28 = 요청 _meta "io.modelcontextprotocol/clientCapabilities". 2025 = initialize 의 params.capabilities, 그 밖의 요청 = 없음 (stateless)
localPrincipal: Principal | ((req: { surface: "cli" | "stdio" }) => Principal | Promise<Principal>)
```

표면별 노출 = `expose`.

```ts
export default defineCommand({
  description: "Approve a reviewed post",
  input: z.object({ id: z.string() }),
  expose: { mcp: false, stdio: false },              // 숨김 목록. 그 외 표면은 노출
  // expose: { "*": false, cli: true, web: true },   // 허용 목록. 적은 표면만 노출
  async execute({ id }, ctx) { /* … */ },
})
```

```text
키              논리 표면 (ctx.caller.surface 와 같은 값): cli · mcp · stdio · auth 가 정한 이름 (web 등). "*" = 적지 않은 표면 전부
판정            expose[surface] → expose["*"] → true. expose 없음 = 모든 표면 노출
호출자 기준     전송 경로가 아니라 요청마다 주체의 표면으로 판정. 같은 POST /mcp 요청도 auth 가 정한 principal.surface 에 따라 다르다
                근거 = 서버가 정한 값만. client 신고 값 (clientInfo) · auth 가 읽지 않은 헤더는 표면을 바꾸지 못한다
인증 없는 표면  mext run · 로컬 bin = cli, stdio (mext dev --stdio · mext serve --stdio · mext start --stdio · <bin> mcp serve) = stdio,
                auth 미설정 HTTP = mcp. localPrincipal 이 principal.surface 를 주면 그 값
숨김            그 표면에서 없는 명령어와 같다. help (목록 · 대상) · tools/list (도구 · 도구 설명의 명령어 목록) ·
                UNKNOWN_COMMAND 의 suggested 에 없고, 호출 = UNKNOWN_COMMAND (없는 ID 와 같은 본문). 별칭도 같다
                숨긴 명령어만 남은 네임스페이스도 없다. tools: "command" = 등록되지 않은 도구 (없는 도구와 같은 오류)
강제            invoke 가 판정한다 (모든 어댑터, execute · split · command). 목록에서 빼는 것은 표시이고 호출 거부가 강제다
감사            숨긴 명령어 호출 = UNKNOWN_COMMAND 와 같으므로 기본은 이벤트 없음. audit.includeHidden = outcome hidden 1건 (§11.1)
캐시 힌트       expose 를 쓰는 명령어가 하나라도 있으면 tools/list · server/discover = cacheScope private (호출자별 결과). 없으면 public
                private 은 "이 서버가 expose 를 쓴다" 는 사실만 드러낸다 (어떤 명령어인지는 드러나지 않는다)
task            tasks 확장 선언 · tasks/* 메서드 · tools/call 응답 형식 (§12.6) = 그 호출자에게 보이는 task 명령어가 있을 때만
manifestHash    서버가 보내는 값 (§5) = 그 호출자에게 보이는 명령어로 계산. 숨긴 명령어가 없는 호출자 = 전체 기준 값 (expose 없는 프로젝트와 같다)
                expose 값은 해시 입력이 아니다 (보이는 명령어 집합으로만 반영)
빌드            .mext/manifest.json = 전체 명령어 + 명령어별 expose (서버가 실행 시 판정). manifestHash 필드 = 전체 기준
고객 CLI        번들의 내장 manifest · manifestHash = mcp 표면 기준 (원격 실행의 기본 표면). expose 값은 싣지 않는다
                auth 가 고객에게 다른 표면을 주면 내장 manifest 와 서버 결과가 다르다 → 스키마 drift (§5) 처리로 서버 help 를 따른다
로컬 bin        .mext/manifest.json 으로 실행 시 판정. <bin> <ns> <cmd> = cli, <bin> mcp serve = stdio
대상            명령어만. 자원 · 프롬프트 · route 는 대상 아님
표면 추가       새 어댑터 = 기본 표면 이름 하나 (예: HTTP action). expose 키로 그대로 쓴다
```

실행 가드 = `authorize`.

```ts
export default defineCommand({
  description: "Approve a reviewed post",
  input: z.object({ id: z.string(), confirm: z.boolean().default(false) }),
  scopes: ["posts:approve"],
  expose: { "*": false, cli: true, web: true },
  authorize: (input, ctx) => ctx.caller.actor?.kind === "human" && input.confirm,
  async execute({ id }, ctx) { /* … */ },
})
```

```text
인자            input = 입력 검증을 통과한 값. ctx = execute 가 받는 것과 같은 ctx (caller · principal · app · signal)
판정            true 만 통과. 그 외 반환값 (false · undefined · 반환 없음 포함) · 예외 = PERMISSION_DENIED. Promise 가능
                타입 = boolean | Promise<boolean>. 반환 없는 가드 · boolean | undefined 를 돌려주는 가드 (`return user?.isAdmin`) = 컴파일 오류
순서            ID 해석 (expose) → scopes · anonymous · split query 검사 → 모듈 import → 입력 검증 → authorize →
                승인 (needsApproval · requiresConfirmation) → task 생성 (§12.6) → execute
                scopes 검사는 그대로 (입력 검증 · 모듈 import 전). authorize 는 그 뒤의 추가 검사이고 scopes 를 대체하지 않는다
거부 본문       PERMISSION_DENIED { command, reason: "authorize", required_scopes, held_scopes }. message = 고정 문구
                CommandError 를 던지면 그 message 를 쓴다 (code · details 는 전달하지 않는다)
예외            CommandError 외의 예외 = 거부 (닫힌 쪽으로 실패) + onCommandError 보고. 원래 message 는 응답에 싣지 않는다
                ctx.signal 취소 후의 예외 · mext 오류 (ctx.ask 의 INPUT_UNAVAILABLE 등) 는 바꾸지 않고 전파
재실행          MRTR 재시도 (§12.4) 마다 다시 판정한다. 부작용 없는 판정만 둔다
task            거부 = task 를 만들지 않고 동기 응답
감사            denied 1건 (입력 · target · summary 포함, §11.1)
expose 와 차이  expose = 표면에서 명령어를 없는 것으로 (UNKNOWN_COMMAND). authorize = 보이는 명령어의 호출별 판정 (PERMISSION_DENIED)
manifest        함수라 manifest · help · tools/list 에 없다. manifestHash 영향 없음
```

승인 = `needsApproval`.

```ts
// commands/posts/publish.ts
export default defineCommand({
  description: "Publish a reviewed post",
  input: z.object({ id: z.string() }),
  needsApproval: true,
  // needsApproval: (input, ctx) => input.force === true,   // 조건식: 이 호출에 승인이 필요한지
  async execute({ id }, ctx) { /* … */ },
})
```

```ts
// mext.config.ts
approval: {
  surfaces: { web: "client" },   // 표면별 확인 방식. 적지 않은 표면 = "ask". "*" = 적지 않은 표면 전부
}
```

```text
needsApproval   true = 항상 승인 필요. 조건식 (input, ctx) => boolean | Promise<boolean> = false 를 돌려줄 때만 승인 불필요
                그 외 반환값 · 예외 = 승인 필요 (닫힌 쪽으로). 예외는 onCommandError 로 보고. false · 없음 = 승인 불필요
requiresConfirmation
                true = needsApproval: true 와 같다 (이전 이름. 그대로 동작하고 없애지 않는다)
                둘을 함께 쓰면 하나라도 필요하면 필요. requiresConfirmation: true + 조건식 = 항상 필요 (조건식은 부르지 않는다)
순서            입력 검증 → authorize → 승인 판정 → 확인 → task 생성 → execute. 조건식의 ctx = execute 와 같은 ctx
                MRTR 재시도 (§12.4) 마다 다시 판정한다. 부작용 없는 판정만 둔다
확인 방식       승인이 필요한 호출을 누가 사람에게 확인받는지. 표면마다 한 곳 (approval.surfaces[surface] → ["*"] → "ask")
  ask           mext 가 ctx.ask confirm 으로 묻는다 (기본. 지금의 requiresConfirmation 동작)
                로컬 CLI = [y/N] 프롬프트 · --yes, MCP 2026-07-28 = MRTR InputRequiredResult (§6), 물을 수 없는 환경 = INPUT_UNAVAILABLE
                거절 = INPUT_DECLINED. 요청의 확인 표시는 보지 않는다
  url           승인 페이지 (도입 프로젝트 route) 에서 받는다. 승인 기록은 서버 store 에만 있다 (실험적, 아래 URL 승인)
  client        클라이언트가 자기 화면에서 확인받고 (확인 창), 요청에 확인 표시를 실어 보낸다. mext 는 묻지 않는다 (왕복 없음)
                통과 = 확인 표시 + 서버가 정한 행위자가 human (principal.actor.kind, §4 호출자 맥락)
                표시 없음 = APPROVAL_REQUIRED (reason unconfirmed). 행위자가 human 아님 (미지정 포함) = APPROVAL_REQUIRED (reason human_required)
확인 표시       tools/call 요청의 params._meta["dev.mext/approval"] = { "confirmed": true }
                execute · split · command 노출 모두 같은 위치. 2026-07-28 · 2025-11-25 요청, HTTP · stdio 공통
                { confirmed: true } 가 아닌 값 = 표시 없음. 다른 키는 무시 (예약)
                입력 (arguments) 에 싣지 않는다: 입력 스키마 · 감사 입력 · 확인 문구와 섞이지 않는다
                client 방식 표면에서만 본다. 로컬 실행 (mext run · 로컬 bin) 에는 싣는 자리가 없다 (cli 표면은 ask 로 둔다)
agent           서버가 정한 행위자가 agent 면 승인할 수 없다 = APPROVAL_REQUIRED (reason human_required)
                예외 = url 방식 표면 + approval.url.allowAgent: true (아래 URL 승인)
                확인 표시를 실어도, ask 의 답 (--yes · MRTR accept) 을 보낼 수 있어도 묻지 않고 거부한다
                행위자는 auth · localPrincipal 이 정한 값만 (client 신고 값 아님). 행위자 미지정 = ask 표면에서는 지금처럼 묻는다
위조            확인 표시는 클라이언트가 싣는 값이다. mext 가 보장하는 것 = 도입 프로젝트가 client 방식으로 지정한 표면 +
                서버 인증이 human 으로 정한 행위자의 요청에서만 인정한다는 것. 그 사람의 자격 증명으로 보낸 요청이 실제로 확인 창을
                거쳤는지는 보장하지 않는다 (확인 창은 실수 방지. 권한 경계 = auth · scopes · authorize · expose)
거부 본문       APPROVAL_REQUIRED { command, reason, meta_key? }
                reason unconfirmed    = client 방식 표면 · 확인 표시 없음. meta_key = "dev.mext/approval" (확인받고 표시를 실어 다시 호출)
                reason human_required = 이 호출자는 승인할 수 없다 (agent · client 방식 표면의 human 아닌 행위자). 사람이 사람 표면에서 실행
                CLI exit code 77
기본            approval 설정 없음 + 행위자가 agent 아님 = 모든 표면 ask = 지금의 requiresConfirmation 동작
감사            승인 대상 명령어 (needsApproval · requiresConfirmation) 의 이벤트에 approval (§11.1)
                APPROVAL_REQUIRED · INPUT_DECLINED = denied
task            승인 통과 후 task 생성. 거부 = 동기 응답
manifest · help 항상 필요 = requiresConfirmation: true (needsApproval: true 도). 조건식 = needsApproval: "conditional" (선택 필드, schemaVersion 1 유지)
                help · tools: "command" 의 _meta["dev.mext/command"] · 고객 CLI 내장 manifest 에 같은 값
                사람용 표시 = "requires confirmation" · "may require confirmation". MCP 표준 annotation 에는 해당 필드가 없어 싣지 않는다
manifestHash    조건식 명령어만 값이 바뀐다 (needsApproval: "conditional" 을 입력에 포함). 그 외 명령어는 같은 값
클라이언트      승인이 필요할 수 있는 명령어 = manifest · help 의 requiresConfirmation · needsApproval 로 미리 알거나, APPROVAL_REQUIRED (unconfirmed) 를 받고
                확인 창 → 확인 표시를 실어 같은 호출을 다시 보낸다. 결과 · 오류 형식은 다른 호출과 같다
원격 CLI        고객 CLI · mext run --url. 서버가 이 호출자의 표면에 둔 확인 방식을 CLI 는 모른다 → 두 방식에 같은 사용법 (로컬 CLI 와 같다)
                --yes = 확인 표시를 싣고 (client 방식) confirm 입력 요청도 승인한다 (ask 방식). 타입 client 의 confirmed: true 와 같다
                --yes 없이 APPROVAL_REQUIRED (unconfirmed) 를 받음 = TTY 면 "Run <id> with <입력>? [y/N]" → 승인 = 확인 표시를 실어 1회 다시 호출,
                거절 = INPUT_DECLINED. TTY 없음 = APPROVAL_REQUIRED 그대로 + "--yes" 안내 (exit 77)
                human_required = 다시 호출하지 않는다 (exit 77). --yes 를 줘도 서버가 거부한다
                help = 로컬과 같은 표시 (requires confirmation · may require confirmation (--yes to approve))
대상            명령어만. 자원 · 프롬프트 · route 는 대상 아님
```

URL 승인 = 확인 방식 `"url"` (실험적).
승인을 클라이언트 화면이 아니라 도입 프로젝트 서버의 승인 페이지 (route, §12.4) 에서 받는다. 승인은 입력 · 주체에 묶이고, 한 번만 쓰이고, 만료된다.
클라이언트와 주고받는 부분 = MCP 표준 URL 모드 elicitation (§12.4) 만. 묶기 · 일회성 · 만료 = 서버 안 (mext).

```ts
// mext.config.ts
state: memoryState(),                         // 필수. store.take 가 있는 state (§12.1)
approval: {
  surfaces: { mcp: "url", web: "client" },
  url: {
    page: (id, { publicUrl }) => `${publicUrl}approve/${id}`,   // 필수. 승인 페이지 URL (http(s) 절대 URL). 1인자 (id) => … 도 된다
    requestTtlMs: 600_000,                    // 선택. 승인 요청 유효 기간. 기본 10분
    grantTtlMs: 300_000,                      // 선택. 승인 후 실행까지 유효 기간. 기본 5분
    allowAgent: false,                        // 선택. true = 행위자 agent 의 호출도 이 방식으로 승인할 수 있다
  },
},
```

```ts
// routes/approve/[id].ts — 도입 프로젝트의 승인 페이지
export const auth = true

export async function GET(request: Request, ctx: RouteContext) {
  const pending = await ctx.approvals!.read(ctx.params.id)        // 무엇을 승인하는지 보여 준다
  if (!pending || pending.principal.id !== ctx.principal!.id) return new Response("not found", { status: 404 })
  return new Response(page(pending), { headers: { "content-type": "text/html" } })
}

export async function POST(request: Request, ctx: RouteContext) {
  const result = await ctx.approvals!.grant(ctx.params.id, { principalId: ctx.principal!.id })
  return new Response(result.ok ? "approved" : result.reason, { status: result.ok ? 200 : 403 })
}
```

```text
설정            approval.surfaces 에 "url" 이 하나라도 있으면 approval.url (page 필수) + state (store.take 필수) 가 필요. 없으면 설정 오류
                approval.url 키 = page · requestTtlMs · grantTtlMs · allowAgent. 그 외 키 · 형식 오류 = 설정 오류
                approval.url 만 있고 "url" 표면이 없음 = 허용 (효과 없음)
                page 반환값이 http(s) 절대 URL 이 아님 = TypeError (EXECUTION_ERROR, ctx.ask url 과 같다)
                page 두 번째 인자 { publicUrl } = 명령어 ctx.publicUrl 과 같은 값 (URL | undefined: HTTP 요청 = 실효 공개 URL, stdio · 로컬 CLI = server.publicUrl 또는 undefined). 1인자 함수 = 그대로 동작
묶기 키         digest = sha256(명령어 정식 ID · 검증된 입력의 키 정렬 JSON · principal.kind:principal.id)
                입력이 한 글자라도 다르거나 다른 주체 = 다른 키 = 새 승인
흐름            승인 판정 (needsApproval · requiresConfirmation) 이 필요 + 표면 방식 url 일 때
                1. 거절 표시 (deny) 가 있으면 소비 → INPUT_DECLINED
                2. 요청 레코드: digest 의 대기 요청이 있으면 그 id, 없으면 새 id (임의 128bit, base64url) 로 저장 (requestTtlMs)
                3. ctx.ask({ kind: "url", message, url: page(id) }) — §12.4 경로 그대로
                   MCP 2026-07-28 = MRTR elicitation url · CLI (로컬 · 원격) = URL 출력 · 브라우저 · Enter 대기 · HTTP API = 428 inputRequired url
                4. accept → grant 를 take (원자적 소비) → 있으면 실행
                   없으면 (아직 승인 전) 1 부터 다시 (같은 URL 을 다시 묻는다. MRTR = 같은 라운드의 다음 키 ask-N 으로 input_required)
                   decline · cancel = INPUT_DECLINED (요청 레코드 삭제)
                5. 물을 수 없음 (INPUT_UNAVAILABLE) = grant 를 take → 있으면 실행 (승인 후 같은 호출을 다시 보내는 경로)
                   없으면  MCP 2025-11-25 요청 = UrlElicitationRequiredError (-32042, MCP 표준. data.elicitations = [{ mode: "url", elicitationId, url, message }])
                           그 외 (2026-07-28 elicitation.url 미선언 · CLI TTY 없음 · --json) = INPUT_UNAVAILABLE (details.url) 그대로 (§12.4)
                           2026-07-28 에는 -32042 가 없다 (MCP 사양: URL 모드는 InputRequiredResult 로만)
일회성          grant 는 take 1회로 소비. 같은 grant 를 노린 동시 호출 = 하나만 실행, 나머지 = 다시 승인 요청
                소비한 라운드가 MRTR 입력 대기 (핸들러의 ctx.ask) 로 끝나면 grant 를 되돌린다 (grantTtlMs 다시). 실행 오류 · 취소 = 소비된 채
만료            요청 = requestTtlMs, grant = grantTtlMs (store TTL). 만료 후 = 승인 · 실행 불가 (새 요청)
신원            grant(id, { principalId }) = 요청 레코드의 principal.id 와 다르면 거부 (MCP 사양 URL 모드 사용자 일치 MUST)
                승인 페이지의 사용자 인증 = 도입 프로젝트 (route export auth · 재인증)
행위자          agent = allowAgent: true 일 때만 이 방식으로 승인 가능. 기본 = APPROVAL_REQUIRED human_required (지금과 같다)
                human · 미지정 = 승인 가능. ask · client 방식의 행위자 처리는 바뀌지 않는다
API             route ctx.approvals (approval.url + state 가 있을 때만. 없음 = undefined)
                  read(id)   → { id, command, principal: { id, kind }, input?, createdAt, expiresAt } | undefined (없음 · 만료 · 처리됨)
                  grant(id, { principalId }) → { ok: true } | { ok: false, reason: "not_found" | "principal_mismatch" }
                             ok = grant 저장 (grantTtlMs) + 요청 레코드 삭제
                  deny(id)   → boolean (대기 요청이 있었는지). 요청 삭제 + 거절 표시 (requestTtlMs). 다음 같은 호출 = INPUT_DECLINED 1회
표시 입력       레코드 input = 명령어 audit.input (false = 없음, 함수 = 반환값, 예외 = 없음) · 설정 audit.input: false = 없음 (§11.1 과 같은 가림)
감사            approval = { required: true, method: "url", confirmed, approvalId?, approver? }
                confirmed: true = grant 소비 후. approvalId = 요청 id, approver = grant 의 principalId
보안            확인 창 (ask · client) 과 차이 = 승인 기록이 서버 store 에만 있다. 클라이언트 _meta · MRTR accept 로는 통과할 수 없다
                남는 경로 = 사용자의 로그인 세션을 쓰는 브라우저 조작 에이전트가 링크를 열고 승인을 누르는 것
                allowAgent: true 면 승인 페이지는 passkey (WebAuthn userVerification: "required") 같은 재인증을 요구할 것을 권장
manifest · help 변화 없음 (확인 방식은 서버 설정)
```

폴더 정책 = `_policy.ts`.

```ts
// commands/admin/_policy.ts
import { definePolicy } from "@obov/mext"

export default definePolicy({
  scopes: ["admin"],
  expose: { "*": false, cli: true, web: true },
  needsApproval: true,
  // needsApproval: (input, ctx) => ctx.caller.surface !== "cli",   // 조건식
})
```

```text
파일            commands/ 아래 어느 폴더든 `_policy.ts` 하나. 이름 고정 (다른 `_` 파일은 지금처럼 private)
                default export = definePolicy 결과. 아니면 빌드 오류 INVALID_POLICY (mext dev · serve = 로드 오류)
                import 실패 = LOAD_FAILED (명령어 파일과 같음). 모듈 최상위 부수효과 금지 (§3 과 같음)
필드            scopes · expose · needsApproval 만. 형식 = defineCommand 의 같은 필드. 모르는 키 · 형식 오류 = definePolicy TypeError
                → 빌드 오류 INVALID_POLICY. 빈 정책 ({}) = 효과 없음
적용 대상       그 폴더와 하위 폴더의 모든 명령어 파일 (index.ts 포함). 위치 기준: commands/admin/_policy.ts → admin.* · admin
                commands/_policy.ts (루트) = 모든 명령어 + 내장 명령어 (feedback, specs/feedback.md)
                createRegistry 에 직접 넘긴 명령어 (파일 없음) = 대상 아님
합치기          좁히기만. 하위 정책 · 명령어는 상위 정책을 풀 수 없다. 순서 = 루트 → 하위 폴더 → 명령어
  scopes        합집합 (순서 = 루트부터, 중복 제거). 실행에 전부 필요
  expose        표면마다 AND: 모든 단계가 노출할 때만 노출. 하위에서 다시 열 수 없다
                각 단계의 판정 = expose[surface] → expose["*"] → true (아래 표면별 노출과 같음)
  needsApproval 어느 단계든 항상 필요 (true · requiresConfirmation) = 항상 필요 (조건식은 부르지 않는다)
                조건식 = OR: 루트부터 차례로 부르고, false 가 아닌 반환값 · 예외가 하나라도 있으면 승인 필요 (나머지는 부르지 않는다)
                false · 없음 = 효과 없음 (명령어의 false 로 상위 정책을 풀 수 없다). ctx · 재판정 규칙 = 위 승인과 같음
  그 외         authorize · middleware · rate limit 은 폴더 정책에 없다 (명령어마다)
결과            합친 값이 그 명령어의 값이다. 판정 · 표시가 모두 같은 값을 쓴다:
                invoke (모든 표면), manifest · help · tools: "command" 의 _meta["dev.mext/command"] · 고객 CLI 내장 manifest
                (scopes · requiresConfirmation · needsApproval "conditional"), OpenAPI x-mext-scopes · x-mext-approval (specs/http.md §5)
manifestHash    합친 scopes · 승인 값으로 계산 (지금 필드 그대로). 정책이 바꾼 명령어만 값이 바뀐다. 정책 파일 경로는 해시 입력 아님
빌드            .mext/commands/**/_policy.js = 정책 모듈. manifest commands[].policies = 적용된 정책 모듈 경로 (루트부터, 정책 없음 = 필드 없음)
                mext start · handler.js · 로컬 bin = 명령어 모듈을 import 할 때 정책 모듈도 import 해 같은 규칙으로 합친다
                (scopes · expose 판정은 import 전 manifest 값, 조건식 = 로드한 정책 모듈의 함수)
                help · 고객 CLI 내장 manifest 에는 policies 를 싣지 않는다 (합친 값만)
                mext build 명령어 표 = Policy 열 (적용된 정책 파일, commands/ 기준. 정책 파일이 하나라도 있을 때만)
감시            mext dev = commands/ 감시에 포함 (정책 변경 = 다시 로드)
```

CLI 입력 변환. 파서는 문자열을 객체로 모으기만 하고, 검증은 Zod `safeParse` 1회.

```text
z.string · z.number           --name <v>
z.boolean                     --x · --x=true|false · --no-x (--no- 는 boolean 만)
z.enum · 리터럴 union          --x <a|b>
z.array(원시 타입)             플래그 반복 (--tag a --tag b)
z.object 1단                  점 플래그 (--filter.status active) 또는 JSON 문자열
2단 이상 · union · record     JSON 문자열 (--filter '{"status":"active"}')
z.unknown · z.any             JSON 문자열. 값 전체가 JSON (--value '{"a":1}' · --value 42 · 문자열 = --value '"text"'). help = --value <json>
입력 전체                     --input-json '<json>' · stdin (-)
positional                    defineCommand 의 positional 로 명시
camelCase 키                  --kebab-case
변환 불가 타입 (함수 · never 등)  빌드 오류 CLI_UNCONVERTIBLE. JSON Schema 로 표현할 수 없는 타입 (date · map · bigint …) = SCHEMA_UNREPRESENTABLE
모르는 플래그                 항상 오류
```

TTY 없는 CLI 에서 `ctx.ask()` = 즉시 오류. `--yes` 가 있으면 확인 요청을 승인으로 처리.
url 요청 (§12.4) 에는 `--yes` 를 적용하지 않는다. 원격 실행에서 서버가 task 를 돌려주면 종료까지 대기 (§12.6).
원격 실행은 서버의 도구 노출 방식 (§6) 에 맞춰 호출한다. 번들 형태 = manifest 의 `tools`, 범용 = server/discover `_meta["dev.mext/tools"]`.

## 5. CLI 어댑터

실행 모드

```text
로컬     핸들러를 CLI 프로세스 안에서 실행. ctx.principal.kind = local. mext CLI · 로컬 bin
원격     서버 MCP 엔드포인트의 dispatcher 도구를 호출. 인증 · 권한 검사는 서버에서만. 고객 CLI 기본
```

```text
mext CLI     mext run = 로컬. --url (또는 환경변수 MEXT_URL) 지정 시 원격. mext dev · mext serve · mext build · mext start (§10)
고객 CLI     원격만. 서버 URL 은 빌드 설정. 핸들러 코드 · 서버 비밀 없음
로컬 bin     cli.local. 이름 붙은 bin 이 핸들러를 사용자 PC 에서 실행 (아래 로컬 bin)
```

login = MCP authorization 사양의 OAuth (PKCE · loopback redirect) 로 토큰 발급. 고객 CLI `myapp login`, mext CLI `mext login --url <url>`.
login 브라우저 판정 · headless

```text
브라우저 열지 않음   --no-browser · SSH_CONNECTION · SSH_CLIENT · SSH_TTY 존재 · Linux 에서 DISPLAY · WAYLAND_DISPLAY 없음
                    열지 않을 때도 authorize URL 은 stderr 출력. BROWSER 환경변수 존중
redirect 수신       loopback callback 또는 stdin 에 붙여넣은 redirect URL 중 먼저 온 쪽. 둘 다 state 검증
device flow         인가 서버 메타데이터에 device_authorization_endpoint 가 있을 때만 (MCP 사양 밖). --device 로 강제,
                    브라우저를 열지 않는 환경이면 자동 선택
API key 저장        login --with-token (stdin 한 줄)
```

logout = 인가 서버 `revocation_endpoint` (RFC 7009) 가 있으면 refresh token · access token 폐기 후 저장분 삭제. 고객 CLI `myapp logout`, mext CLI `mext logout --url <url>`.
API key = 환경변수. 고객 CLI `<BIN>_TOKEN`, mext CLI `MEXT_TOKEN`.
토큰 저장 = OS 키체인, 서버 URL 별. 키체인을 쓸 수 없거나 `<BIN>_NO_KEYRING` 이면 `~/.config/<bin>/credentials.json` (권한 0600).
토큰 없음 · 401 = login 안내 오류.
원격 모드 help = 서버의 help 조회. 번들 형태는 오프라인일 때 manifest 사용.
고객 배포 CLI 형태 (둘 다 제공. 핸들러 코드 없음). 런타임 코드는 하나, 번들 형태 = 범용 + 내장 manifest

```text
번들     빌드 시 manifest (ID · 입력 스키마 · 설명) 포함. 오프라인에서도 help · 플래그 파싱
범용     mext 범용 클라이언트 + 설정 (서버 URL · 실행 파일 이름). 스키마는 서버에서 조회해 ttlMs 동안 캐시
```

고객 CLI 설정 = `mext.config.ts` 의 `cli`

```ts
cli: {
  bin: "myapp",                          // 실행 파일 이름 · 환경변수 접두 (MYAPP_TOKEN) · 설정 폴더
  url: "https://api.example.com/mcp",    // 서버 MCP 엔드포인트
  packageName: "@example/myapp-cli",     // 선택. 기본 = bin
  version: "1.2.0",                      // 선택. 기본 = 최상위 version > 도입 프로젝트 package.json version (§10 버전)
  manifest: true,                        // 선택. true = 번들 (기본), false = 범용
  errors: "./cli-errors.ts",             // 선택. 오류 출력 · exit code 커스텀 (아래 exit code 뒤)
  local: true,                           // 선택. true = 로컬 bin (아래). url · packageName · manifest 와 함께 쓰면 설정 오류
}
```

로컬 bin = `cli.local: true`. 작업이 사용자 PC 의 파일 · 실행 파일 · 로그인을 쓰는 도입 프로젝트용.

```text
산출물        mext build → .mext/bin.js (실행 권한). .mext/cli/ 는 만들지 않는다. cli.errors = .mext/cli-errors.js 로 번들
배포          도입 프로젝트 패키지 자체. package.json bin { "<bin>": ".mext/bin.js" } · files 에 .mext · dependencies 에 @obov/mext
              패키지 import 는 외부 (server.js 와 같음). bin 항목이 없거나 다르면 빌드 경고
런타임        .mext/ 만 읽음 (mext start 와 같음). 소스 스캔 · TypeScript 없음 → node_modules 안에서도 실행
명령          <bin> help · <bin> <ns> <cmd> [flags] · <bin> mcp serve (stdio MCP 서버 = mext start --stdio)
              <bin> mcp install (stdio 등록 명령 안내) · <bin> --version
실행          mext run (로컬) 과 같은 파서 · help · 출력 · exit code · --json · --yes · ctx (principal = localPrincipal, signal = SIGINT)
버전          cli.version > 최상위 version > 도입 프로젝트 package.json version > "0.0.0" (§10 버전)
예약 ID       help · mcp (login · logout 은 예약 아님)
없음          login · logout · 토큰 · 서버 URL · 스키마 캐시
```

코드로 CLI 조립 = 도입 프로젝트가 자기 bin 에서 mext run (로컬) · 로컬 bin 과 같은 실행 코어를 부른다 (`@obov/mext`).

```ts
import { createRegistry, runLocalCommand } from "@obov/mext"

process.exitCode = await runLocalCommand(process.argv.slice(2), {}, {
  prog: "pipint",
  load: async () => ({ registry: createRegistry({ commands: [{ id: "chart.render", command: render }] }) }),   // + config · instrumentation (선택)
})
```

```text
runLocalCommand(argv, io, source)
                반환 = exit code. 파서 · help · 출력 · ctx (principal · signal · progress · ask) · 결과 콘텐츠 저장 · 오류 출력 · exit code ·
                --json · --yes = mext run (로컬) 과 같다. 프로세스 종료 · SIGINT 연결은 호출자 (io.signal abort = exit 130)
  argv          실행 파일 뒤 인자. 명령 경로 · 플래그 · help [target]
  io            Partial<CliIo>. 없는 항목 = process (stdin · stdout · stderr · isTTY · env · cwd)
  source        LocalRunSource = { prog, footer?, load(setFormatter) }
                prog = help · 오류 안내의 이름. 첫 단어 = 결과 콘텐츠 폴더 환경변수 <PROG>_MEDIA_DIR
                footer = 루트 help 뒤 텍스트
                load = { registry, config?, instrumentation? }. config 없음 = {} (localPrincipal · app · audit · approval 기본),
                instrumentation 없음 = 계측 없음. setFormatter(formatter) = cli.errors 와 같은 CliErrorFormatter 적용 (이후 오류)
                load 예외 = 오류 출력 · exit code (명령어 실행 오류와 같은 경로). CLI 변환 검사 (assertCliConvertible) 는 load 가 한다
saveContent(blocks, options)
                결과 콘텐츠 (MCP content 블록) 저장 = 위 결과 콘텐츠 CLI 줄. invoke 를 직접 부르는 조립용. 반환 = 저장 파일 경로 (블록 순서)
                options = { command (파일 이름 접두), bin (<BIN>_MEDIA_DIR), env, cwd, stderr }
```

고객 CLI 산출물 = `.mext/cli/` npm 패키지. `package.json` (name · version · bin · engines, dependencies 없음) + 번들된 실행 파일 하나 (mext 클라이언트 포함). 서버 코드 · MCP 서버 SDK · 핸들러 · 서버 환경변수 없음.
고객 CLI 명령 = `<bin> help` · `<bin> <ns> <cmd> [flags]` · `<bin> login` · `<bin> logout` · `<bin> mcp install` · `<bin> --version`.

스키마 drift (manifest 와 서버 불일치)

```text
manifestHash    명령어 ID · 입력 스키마 · 안전성 메타데이터 (조건부 승인 포함, §4 승인) 의 정규화 JSON sha256. 빌드 manifest 에 포함
                expose 를 쓰면 호출자에게 보이는 명령어 기준 (§4 표면별 노출)
서버            server/discover 결과와 모든 tools/call 결과의 _meta["dev.mext/manifestHash"] 로 현재 값 전달
캐시            ${XDG_CACHE_HOME:-~/.cache}/<bin>/<서버 URL 해시>.json. tools/list · help 결과 + manifestHash + 클라이언트 버전.
                수명 = tools/list 의 ttlMs. 클라이언트 버전이 바뀌면 무효
                `<BIN>_CACHE_DIR` 가 있으면 그 폴더 (테스트 · CI)
일치            캐시 (없으면 내장 manifest) 로 help · 플래그 파싱. 네트워크 왕복은 tools/call 하나
불일치          이번 결과는 그대로 사용, 캐시를 stale 로 표시해 다음 실행에서 서버 help 재조회
로컬 파싱 실패   UNKNOWN_COMMAND · INVALID_ARGUMENT 를 내기 전 서버 help 1회 재조회 후 재시도
오프라인        캐시 · 내장 manifest 로 help 만. 입력 검증은 항상 서버가 최종
적용            고객 CLI · mext run --url (bin = mext)
```

`<cli> help` · `<cli> <ns> --help` · `<cli> <ns> <cmd> --help` · `<cli> <ns> <cmd> [flags]`. `<cli>` = `myapp` · `mext run`
출력 = TTY 면 사람용 텍스트 · 표, `--json` 이면 핸들러 반환값 JSON.

CLI 파서 · help 생성은 자체 구현. 외부 CLI 프레임워크 의존 없음.
exit code

```text
0     성공
1     실행 오류
2     INVALID_ARGUMENT · UNKNOWN_COMMAND
77    UNAUTHENTICATED · PERMISSION_DENIED · APPROVAL_REQUIRED
130   SIGINT
```

오류 출력 · exit code 커스텀 = `cli.errors`

```ts
cli: { bin: "myapp", url: "…", errors: "./cli-errors.ts" }   // 도입 프로젝트 루트 기준 모듈 경로
```

```ts
// cli-errors.ts. default export = 오류 하나 → 출력. undefined = mext 기본
import type { CliErrorFormatter } from "@obov/mext"   // 타입만 (값 import 는 고객 CLI 번들에 포함됨)

export default ((e) => ({
  exitCode: e.exitCode === 130 ? 130 : 1,
  stderr: `${JSON.stringify({ error: e.message, reasons: e.reasons })}\n`,
})) satisfies CliErrorFormatter
```

```text
입력           code · message · details (MextError) · reasons (INVALID_ARGUMENT issues 의 "경로: 메시지", 그 외 [])
               body (mext 기본 --json 오류 본문) · text (mext 기본 사람용 텍스트) · exitCode (mext 기본) · json (--json 여부)
출력           { exitCode?, stderr?, stdout? }. 지정한 필드만 기본값을 대체. undefined 반환 = 전부 기본
적용           고객 CLI (빌드 시 bin.js 에 번들) · 로컬 bin · mext run (로컬, 도입 프로젝트 mext.config.ts)
               고객 CLI · 로컬 bin = 모든 오류 (명령어 실행 · help · login · logout · mcp · <BIN>_URL 형식)
               mext run = 명령어 실행 · help 경로의 오류
               mext CLI 자체 명령 (mext run --url · mext login · mext logout) 은 기본 형식 (도입 프로젝트 formatter 없음)
               <bin> mcp serve 시작 후 출력 = MCP 서버 로그라 대상 아님
내장 명령 code 사용법 오류 · <BIN>_URL 형식 = INVALID_ARGUMENT · login = LOGIN_FAILED · REMOTE_ERROR
               logout = LOGOUT_FAILED · Ctrl-C = INTERRUPTED. 기본 출력 · exit code 는 formatter 없을 때와 같다
예외           formatter 예외 = mext 기본 출력 + stderr 경고 1줄
빌드           파일 없음 = INVALID_CONFIG 빌드 오류
```

## 6. MCP 어댑터

기준: MCP 사양 2026-07-28.

```text
Streamable HTTP    서비스 · 원격 실행. 고객 CLI 와 MCP 클라이언트가 공유
stdio              로컬에서 바로 실행해 보는 용도. 서버 배포 · auth 없음
```

Registry 실행 · help · 노출 방식은 transport 에 의존하지 않는다. transport 는 메시지 송수신 · 취소 신호 · principal 생성만 담당한다.

서버 구현은 `@modelcontextprotocol/server` (TypeScript SDK v2) 를 사용한다.

transport

```text
엔드포인트     POST /mcp 하나. GET · DELETE = 405. 그 외 경로 = routes/ (§12.4), 없으면 404
상태           stateless. initialize · 세션 없음. Mcp-Session-Id · Last-Event-ID 는 무시
버전           요청 _meta 의 io.modelcontextprotocol/protocolVersion 으로 요청별 처리
               미지원 버전 = 400 + UnsupportedProtocolVersionError
discover       server/discover 구현
헤더 검증      MCP-Protocol-Version · Mcp-Method · Mcp-Name 누락 · 본문 불일치 = 400 + -32020 HeaderMismatch
응답           진행률 없는 요청 = application/json, 진행률 있는 요청 = text/event-stream (X-Accel-Buffering: no)
취소           SSE 응답 스트림 종료 = 취소. ctx.signal abort (reason kind disconnected), 이후 메시지 전송 없음
목록           tools/list 에 ttlMs · cacheScope, 정렬 순서 고정. expose 사용 시 cacheScope private (§4 표면별 노출)
서명 키        MRTR requestState 서명 = secret (§12.1). 다중 인스턴스 · 재시작을 넘는 재시도는 secret 공유가 필요
```

보안

```text
Origin         존재하고 허용 목록 밖이면 403. 목록 = mext.config.ts server.allowedOrigins
               미지정 = loopback (localhost · 127.0.0.1 · [::1], http · https, 포트 무관) 만
               지정 = 항목과 origin 이 정확히 일치 (https://app.example.com · chrome-extension://<id>). "*" = 전체
               "loopback" 항목 = 미지정일 때의 loopback 허용을 목록에 포함. 예: ["loopback", "chrome-extension://<id>"]
               http · https 외 scheme (브라우저 확장) = 목록에 같은 문자열이 있거나 "*" 일 때만 통과 (loopback 해당 없음)
               함수 = (origin) => boolean | Promise<boolean>. 요청마다 Origin 원문으로 호출, true 만 통과 (loopback 기본 없음, 함수가 전부 판정)
                      예외 · reject · true 외 반환 = 403 (예외 = onerror 보고). 실행 중 바뀌는 목록 (확장 ID 추가) 용
                      목록 규칙을 함께 쓰려면 함수 안에서 originAllowed(origin, ["loopback"]) (@obov/mext)
               형식 검사 = 문자열 배열 또는 함수. 그 외 = 설정 오류
               적용 = /mcp · routes/ (export origin) · HTTP API (specs/http.md §4.3) 같은 판정
Host           server.allowedHosts 가 있으면 요청 Host 가 목록 밖일 때 403 (DNS rebinding 방어: 같은 출처 GET 은 Origin 이 없어 Origin 검사를 지난다)
               미지정 = 검사 없음 (기본. 기존 배포의 실제 호스트 이름 요청이 그대로 통과)
               범위 = 이 서버의 모든 HTTP 요청: /mcp · routes/ (export 무관, routes/.well-known/ 의 /.well-known/* 포함) · /.well-known/oauth-protected-resource* · /.well-known/oauth-authorization-server* (설정 있을 때) · /.well-known/mext · 없는 경로. 맨 먼저 판정
               항목 = 호스트 이름 (api.example.com = 모든 포트) · 호스트:포트 (api.example.com:8443 = 그 포트만) ·
                      "loopback" (localhost · 127.0.0.1 · [::1], 포트 무관, allowedOrigins 와 같은 키워드) · "*" = 전체
               비교 = 대소문자 무시 · 끝 "." 무시. Host = Host 헤더 (없으면 요청 URL 의 host). 형식 오류 = 403
               403 본문 = /mcp: JSON-RPC 오류 -32000 "Forbidden: host <host> is not allowed.", 그 외 경로: { "error": { code: "REQUEST_REJECTED", message, reason: "host" } }
               프록시 뒤 = 프록시가 mext 로 넘기는 Host 를 적는다 (X-Forwarded-Host 는 보지 않는다)
               터널형 프록시 = Host 를 공개 이름 그대로 넘기면 (예: tailscale serve) 공개 이름과 로컬 접근용 "loopback" 을 함께 적는다: ["<기기>.<tailnet>.ts.net", "loopback"]
               함수 = (host) => boolean | Promise<boolean>. 요청마다 Host 원문 (포트 포함) 으로 호출, true 만 통과
                      예외 · reject · true 외 반환 = 403 (예외 = onerror 보고). 목록 규칙을 함께 쓰려면 hostAllowed(host, [...]) (@obov/mext)
               형식 검사 = 문자열 배열 (항목마다 위 형식) 또는 함수. 그 외 = 설정 오류
               권장 = 배포 서버는 공개 호스트 이름, 로컬 개발은 ["loopback"]
공개 URL        server.publicUrl (선택) = 운영자가 정한 이 서버의 밖 주소. PRM resource · 401 resource_metadata 가 쓴다 (아래 OAuth 절)
               형식 = 절대 URL 의 origin. https 필수 (http 는 localhost · 127.0.0.1 · [::1] 만), path 는 없음 또는 "/" 만, query · fragment · userinfo 금지. 끝 "/" 는 정규화로 지운다
               위반 = 설정 오류 TypeError (키 경로 + 이유 + 고치는 법). createMcpHandler 계열 옵션 server.publicUrl 도 같은 검사
               Host · Origin 판정 (allowedHosts · allowedOrigins) 에는 쓰지 않는다 (자동 파생 · 기본값 변경 없음). 요청 헤더 (X-Forwarded-* · Forwarded) 는 신뢰하지 않는다
바인딩         기본 127.0.0.1
본문 상한      POST /mcp 본문 = server.maxBodyBytes (양의 정수, 기본 4_194_304 = 4 MiB). 넘으면 413 + JSON-RPC 오류 (Content-Length · 스트림 모두)
               stdio = 해당 없음 (줄 단위). routes/ = route 의 export maxBodyBytes (§12.4)
권한           readOnly · destructive · scopes 를 서버가 검사. 클라이언트 표시 (annotations) 에 의존하지 않는다
노출           expose 로 숨긴 표면의 호출 = 없는 명령어 (§4 표면별 노출). 목록 표시에 의존하지 않는다
확인           승인이 필요한 호출 (needsApproval · requiresConfirmation, §4 승인) 은 ask 방식 표면 = InputRequiredResult (elicitation) 응답 후
               재시도에서만 실행, client 방식 표면 = 요청 _meta 의 확인 표시 + human 행위자일 때만 실행
```

OAuth (HTTP 전용, 선택. mext.config.ts oauth)

```text
authorizationServers   인가 서버 issuer URL 배열 (1개 이상, 필수). 보호 자원 메타데이터 (RFC 9728) 의 authorization_servers
scopesSupported        scopes_supported (선택)
resource               토큰 대상 자원 ID (RFC 8707, 선택). 우선순위: oauth.resource > server.publicUrl + /mcp > 요청 URL origin + /mcp
                       실효 공개 URL = server.publicUrl > 요청 URL origin. 프록시 · TLS · Host 재작성 뒤에서는 server.publicUrl 을 지정 (oauth.resource 는 path 까지 바꿀 때)
                       resource_metadata (401 WWW-Authenticate) = 실효 resource 의 origin + /.well-known/oauth-protected-resource + resource 경로 (파생 규칙 현행 그대로)
                       요청 URL origin (publicUrl · resource 미지정): Node · Bun · Deno · workerd · Hono = http://{Host 헤더}, Next = 바인드 주소 + X-Forwarded-Proto (런타임별로 달라 프록시 뒤에서는 틀릴 수 있다)
                       경고 1회 (onerror): oauth.resource origin ≠ server.publicUrl origin (오류 아님)
응답                   GET /.well-known/oauth-protected-resource · /.well-known/oauth-protected-resource/mcp = 보호 자원 메타데이터. 401 WWW-Authenticate 의 resource_metadata 가 가리킨다
authorizationServerMetadata
                       앱 인가 서버 (같은 서버의 routes/oauth/* 등) 의 RFC 8414 §2 메타데이터. 정적 객체, snake_case 그대로. 없음 = 응답하지 않음 (지금 동작)
                       필수: issuer · authorization_endpoint · token_endpoint · response_types_supported (비어 있지 않은 배열) · code_challenge_methods_supported (S256 포함)
                       선택: jwks_uri · registration_endpoint. 그 외 RFC 8414 필드 · 확장 필드 = 검사 없이 그대로 응답
                       검사 (설정 오류 TypeError, 메시지 = 키 경로 + 이유 + 고치는 법. mext dev · build · serve · start 설정 로드 때):
                         issuer 없음 · 절대 URL 아님 · query/fragment 있음 · oauth.authorizationServers 에 없음 (끝 / 무시)
                         authorization_endpoint · token_endpoint 없음 · 엔드포인트 · jwks_uri · registration_endpoint 가 절대 URL 아님
                         response_types_supported 없음 · 빈 배열 · code_challenge_methods_supported 에 S256 없음 (없음 포함. MCP 클라이언트가 PKCE S256 을 요구)
                         URL = https 필수. http 는 loopback 호스트 (localhost · 127.0.0.1 · [::1]) 만
                       응답 경로 (RFC 8414 §3.1): /.well-known/oauth-authorization-server + issuer 경로 (끝 / 제외).
                         issuer https://h · https://h/ = /.well-known/oauth-authorization-server, https://h/tenant = /.well-known/oauth-authorization-server/tenant
                       GET = 설정 객체 JSON, HEAD = 본문 없음, 그 외 405 (Allow: GET, HEAD). 처리 순서 · Host (server.allowedHosts) = 보호 자원 메타와 같다 (§6 보안)
                       경고 1회 (onerror): 비교 대상 (oauth.resource ?? server.publicUrl, 설정값만) 이 있고 origin 이 issuer origin 과 다름. 클라이언트는 issuer origin 에서 메타데이터를 찾는다
충돌                   설정이 있으면 응답 경로를 만드는 routes/.well-known/ route (동적 [name] 포함) = 빌드 오류 ROUTE_CONFLICT (§12.4). 설정 없음 = 예약하지 않는다
```

인가 서버 메타데이터 (/.well-known/oauth-authorization-server) 를 내는 방법. 하나만 쓴다

```text
선택지               쓸 때                                         쓰는 법
외부 인가 서버        Auth0 · Keycloak 등 별도 서버                  authorizationServers 만. mext 는 응답하지 않는다 (인가 서버가 자기 메타데이터를 낸다)
설정 (정적)          앱 인가 서버, 값이 고정                        oauth.authorizationServerMetadata. mext 가 검증 + 응답 (route 파일 없음)
route (동적 · 자유)   값이 요청마다 다름 · 검증 없이 직접 제어          routes/.well-known/oauth-authorization-server.ts (§12.4). 설정과 함께 쓰면 ROUTE_CONFLICT
```

stdio

```text
실행           mext dev --stdio · mext serve --stdio · mext start --stdio. 핸들러를 같은 프로세스에서 실행 (로컬 모드, ctx.principal.kind = local)
메시지         stdin · stdout 줄 단위 JSON-RPC. stdout 에는 MCP 메시지만, 그 외 출력은 stderr
               (console.* · process.stdout.write 모두. Bun 의 console 은 process.stdout.write 를 거치지 않는다)
취소           notifications/cancelled → ctx.signal abort (reason kind cancelled)
종료           stdin EOF = 새 요청 없음. 진행 중 요청은 응답을 쓴 뒤 종료 (아래 종료 줄)
해당 없음      헤더 검증 · Origin · 바인딩 · Authorization
```

서버 선언 · 서버 발신 알림. `mext.config.ts` 의 `mcp`

```ts
mcp: {
  name: "awake",                                            // serverInfo.name. 기본 "mext"
  version: "1.4.0",                                         // serverInfo.version. 기본 §10 버전
  instructions: "…",                                        // initialize · server/discover 결과 instructions
  icons: [{ src: "./assets/icon.svg" }],                   // serverInfo.icons (형식 = §4 아이콘)
  capabilities: { experimental: { "claude/channel": {} } }, // 서버 capabilities 에 병합 (experimental 만)
  onConnect: (conn) => () => {},                            // stdio 전용. 반환 함수 = 연결 종료 시 cleanup
  stdioEra: "legacy",                                       // stdio 전용. 기본 아래 stdioEra 줄
}
```

```text
선언           name · version · instructions · capabilities · icons = 모든 transport (dev · start · HTTP · stdio · handler.js)
version        serverInfo.version. 2025 = initialize 결과 serverInfo, 2026-07-28 = 결과 _meta["io.modelcontextprotocol/serverInfo"]
               (server/discover 포함). 출처 = §10 버전
icons          serverInfo.icons. 2025 = initialize 결과 serverInfo, 2026-07-28 = 결과 _meta["io.modelcontextprotocol/serverInfo"] (server/discover 포함)
onConnect      stdio 연결 하나에 1회. 2025 클라이언트 = notifications/initialized 후, 2026-07-28 = 연결 직후
conn.notify    conn.notify(method, params) = 요청과 무관한 서버 발신 알림 (예: notifications/claude/channel)
               연결 종료 후 호출 = reject
conn.onNotification
               conn.onNotification(method, (params) => …) = 클라이언트 발신 알림 수신
               (예: notifications/claude/channel/permission_request). SDK 가 처리하는 사양 알림은 대상 아님
               반환 = 해제 함수. 같은 method 재등록 = 교체. handler 예외 = stderr 보고
종료           stdin EOF = 새 요청을 받지 않고, 진행 중 요청이 응답을 쓸 때까지 기다린 뒤 cleanup · 종료 (exit 0).
               EOF 부터 5초 안에 끝나지 않은 요청 = abort (응답 없음) · stderr 1줄 · exit 1
               진행 중 = id 있는 요청 중 응답 · notifications/cancelled 가 아직 없는 것
               close() · SIGINT · SIGTERM = 진행 중 요청 즉시 abort (reason kind shutdown). notifications/cancelled = 그 요청 즉시 abort (kind cancelled)
               그 뒤 cleanup 완료 후 종료 (상한 5초). onConnect · cleanup 예외 = stderr 보고, 연결 유지
               대상 = mext dev --stdio · mext serve --stdio · mext start --stdio · <bin> mcp serve
HTTP           stateless 라 서버 발신 경로 없음. onConnect 무시
stdioEra       auto = 2026-07-28 · 2025 모두 (SDK serveStdio 판별). legacy = 2025 만
               legacy: server/discover = -32601 → 클라이언트가 initialize 로 재시도
               Claude Code channel 은 2025 연결에서만 전달 (2026-07-28 연결 = 채널 알림 버림)
               기본 = capabilities.experimental["claude/channel"] 선언 시 legacy, 그 외 auto
```

사용하지 않는 기능 = Roots · Sampling · Logging (2026-07-28 Deprecated). 로그는 stderr · OpenTelemetry (§11).
그 외 2026-07-28 Active 기능 (resources · prompts · completion · subscriptions/listen · outputSchema · URL 모드 elicitation · tasks 확장) = §12.

help 탐색. `command: "help"` + `args.target`.

```text
execute({ command: "help" })                                  네임스페이스 목록
execute({ command: "help", args: { target: "users" } })       users 의 명령어 목록
execute({ command: "help", args: { target: "users.get" } })   설명 · 입력 스키마 · 예시 · 오류 · 권한
```

help 를 거치지 않은 유효한 호출도 실행한다. 검증은 서버가 독립적으로 수행한다.

도구 노출 방식

```text
execute (기본)     도구 1개. 모든 명령어 · help
split              query (readOnly 명령어 · help, readOnlyHint: true) + mutate (그 외, destructiveHint: true)
                   readOnly 아닌 명령어를 query 로 호출하면 PERMISSION_DENIED
command            명령어 1개 = 도구 1개. 도구별 inputSchema · outputSchema · annotations (§12.2)
별도 도구          execute · split 에서 tool: "standalone" 명령어만 명령어별 도구로 더한다 (§12.2 별도 도구). command 노출에는 효과 없음
```

노출 방식은 `mext.config.ts` 에서 고른다.
dispatcher 도구의 `command` 인자에 `x-mcp-header: "Command"` 를 지정해 `Mcp-Param-Command` 헤더로 복사한다.

2025-11-25 이하 클라이언트 요청은 SDK `isLegacyRequest` 로 판별해 stateless 로 응답한다.
2025-11-25 이하 요청 (stdio · HTTP) 의 입력 요청 = `INPUT_UNAVAILABLE`. `requiresConfirmation` 명령어는 핸들러를 실행하지 않고,
`ctx.ask` 는 호출 지점에서 오류가 된다 (그 앞의 핸들러 코드는 실행된다). 입력 요청은 MRTR (2026-07-28 요청 `_meta` 의
`clientCapabilities.elicitation`) 로만 한다. initialize 의 `capabilities.elicitation` 선언은 쓰지 않고, 서버가 보내는 `elicitation/create` 요청은 없다.
client 방식 표면 (§4 승인) 의 확인 표시는 입력 요청이 아니므로 2025-11-25 요청에서도 쓸 수 있다.
오래 걸리는 명령어는 progress 알림을 주기적으로 보내 클라이언트 타임아웃 (TS SDK 60초) 을 넘기지 않는다.
tasks 확장 조건 (§12.6) 이 맞으면 동기 응답 대신 task 로 실행한다.

## 7. Skill

Command 는 Skill 에 의존하지 않는다. Skill 은 CLI · MCP 명령어 ID 를 참조만 한다. CLI · MCP 는 Skill 없이 동작한다.
Skill 은 Command 없이도 배포된다: commands/ 없이 skills/ 와 plugin 설정만 있는 프로젝트 = plugin 전용 (specs/extensions.md §5.3).
묶음에 넣는 파일 · 제외 규칙 (skills.exclude) = specs/extensions.md §5.1 · §2.5.

## 8. examples

`examples/<NN>-<name>/` = 독립 workspace 패키지. 도입 프로젝트와 같은 방식으로 mext 를 의존성으로 사용한다.

```text
01-minimal         명령어 1개. CLI (로컬 · 원격) 와 MCP (HTTP · stdio)
02-namespaces      users/ · orders/ · _index.md · help 탐색
03-auth-confirm    login · 원격 CLI (mext run --url · myapp) 와 MCP 의 같은 auth · scopes 검사 · destructive 명령어 확인 (MRTR) · 고객 CLI 빌드
04-long-running    ctx.progress · ctx.signal 취소 · instrumentation.ts (register · onCommandError)
05-local-bin       cli.local 로컬 bin (사용자 PC 파일 처리) · CommandError · cli.errors · <bin> mcp serve
06-resources       resources · prompts · completion · tools: "command" (outputSchema). stateless
07-stateful        state (memoryState) · tasks · subscriptions/listen · URL 모드 elicitation · routes · URL 승인 (approval url)
08-actions         호출자 맥락 (ctx.caller) · expose · authorize · needsApproval (client 방식 표면) · 감사 · task · 입력 요청 · 폴더 정책 (_policy.ts) 을 한 도메인 (posts) 에서
                   호출자별 데모 토큰 · inspector 프로필 · 시나리오 (specs/inspector.md) · 타입 client (mext.gen.ts) · 데모 실행 (mext dev + mext inspect ui)
09-http-api        HTTP API (specs/http.md): 쿠키 세션 (api.auth · routes/ login) · 버전 2개 (v1 deprecated · v2) · 변환 파일 (versions/v1/) ·
                   OpenAPI · docs · 루트 메타 · 타입 client HTTP 모드 (Commands<"v1"> · schemas 검사) · @obov/mext/action 웹 앱 한 장 (routes/)
10-apps            MCP Apps (specs/apps.md): 화면 명령어 (ui · @modelcontextprotocol/ext-apps App) · 화면 전용 명령어 (authorize) ·
                   도메인 상태 승인 (요청 → 사람 승인 → 실행) · 공식 MCP Inspector --app-info (CI)
11-todo-app        MCP Apps 호스트 실측 (specs/apps.md §10.8): 할 일 화면 · 화면 전용 명령어 2개 (authorize) · needsApproval 경로 ·
                   감사 NDJSON · 요청 기록 프록시 (capabilities · _meta) · 공식 MCP Inspector --app-info (CI)
13-events          MCP Events 운영형 (§11.3): 공유 SQLite EventStore (참조 구현, store.durable) · 명령어 ctx.emit(정의) · 구독 인자 필터 (match) · 수신권 (canReceive) · 외부 표현 (external) ·
                   요청 밖 발행 (createPublisher, 배치 스크립트) · 별도 CLI 프로세스가 낸 이벤트를 서버 worker 가 전달 · 재시작 뒤 미전달 이벤트 전달 ·
                   mext test --target openai events 단계 (CI, 가상 callback 호스트)
14-workers         Cloudflare Workers 최소 배포 (§10.1): 명령어 · route · auth (Bearer) · server.publicUrl (env) · wrangler.jsonc (nodejs_compat) ·
                   MEXT_SECRET (wrangler secret). CI = mext build 산출물을 workerd 로 실행 (wrangler 배포 없음)
```

예제별 README = CLI 실행 예시 · `curl` POST 예시 · MCP 클라이언트 등록 예시.
모든 예제가 CI e2e 테스트 대상. 같은 입력에 CLI `--json` 결과와 MCP `structuredContent` 가 같아야 한다.
예제별 `mext build` · `mext start` 결과 = `mext dev` 결과. 03 의 고객 CLI `--json` 결과 = `mext run --url` 결과.
05 의 로컬 bin (`.mext/bin.js`) `--json` 결과 · 오류 출력 · exit code = `mext run` 결과.
08 의 `inspect/scenarios/` = `mext inspect run` 통과 (agent 단계 = 가짜 Happy 데몬). `npm run demo` = mext dev (포트 3210) + mext inspect ui 를 띄우고 종료 시 자식 프로세스 · `.mext/dev/lock` 을 정리한다
(신호는 스크립트가 띄운 자식의 pid 에만 보낸다. 프로세스 그룹 신호를 쓰지 않는다).
09 의 HTTP API 결과 (v2) = 같은 입력의 MCP `structuredContent` (오류 본문 포함), v1 = 변환 파일을 거친 v1 모양, `mext build` → `mext start` 결과 = `mext dev`.

## 9. 비목표

- 일회성 MCP 서버 스캐폴딩
- 여러 프로젝트 도구의 중앙 MCP 서버 통합
- 임의 코드 실행 셸
- Skill 자동 생성

## 10. 생명주기 · 빌드 산출물

Next.js 의 `next dev` · `next build` · `next start` 와 같은 3단계.

런타임

```text
지원           Node.js >= 22.18 · Bun >= 1.4. 운영자 mext CLI (run · dev · serve · build · start · login · mcp) · server.js ·
               handler.js · 고객 CLI · 로컬 bin 모두. 두 런타임의 동작 · 출력 · exit code 는 같다
TypeScript     dev · run · build 의 .ts 파일 = 런타임이 직접 import (Node 타입 제거 · Bun 내장). 별도 로더 없음
안내 명령      실행 안내 (mext build 의 Start: · mext mcp install 의 stdio 명령) = 현재 런타임 기준.
               Node = node · npx, Bun = bun · bunx
shebang        .mext/cli/bin.js · .mext/bin.js = #!/usr/bin/env node 유지 (npm bin 관례). Bun 만 있는 환경 = bun <파일>
engines        @obov/mext · 고객 CLI package.json engines = { node, bun }
검증           같은 테스트 모음을 두 런타임에서 통과 (npm test · npm run test:bun)
```

명령

```text
mext dev [--stdio]       개발. 런타임 스캔 + 파일 감시. HTTP 기본
mext build               .mext/ 생성. 검증 오류는 모두 모아 한 번에 출력, 성공 시 명령어 표 (ID · 안전성 · scopes · 폴더 정책 (§4). 명령어 0개 = 표 없음)
                         plugin 전용 프로젝트 (commands/ 없음, specs/extensions.md §5.3) = --target 묶음만 (서버 산출물 · 번들 없음)
mext start [--stdio]     운영. .mext/ 만 읽는다. 소스 스캔 · 감시 · TypeScript 없음. .mext/ 없음 = "mext build 먼저" 오류
                         HTTP 포트 · 호스트 = --port · --host > PORT · HOST > mext.config.ts server
mext serve [--stdio]     운영 (빌드 없이). 소스 (commands/ · resources/ · prompts/ · routes/ · mext.config.ts · instrumentation.ts) 를 시작 시 1회 스캔 · import
                         감시 · 재시작 · 잠금 · 감사 tap · 타입 생성 없음. 프로세스 1개. 로드 오류 (빌드 오류 포함) = 시작 실패 (exit 1)
                         HTTP 포트 · 호스트 · secret 경고 = mext start 와 같다. 종료 = SIGINT · SIGTERM (진행 중 요청 · task 정리 후 exit 0)
```

버전 (산출물별, 선택)

```ts
export default defineConfig({
  version: "1.4.0",            // 선택. 세 산출물 공통 기본값
  cli: { version: "2.0.0" },   // 선택. CLI 만
  mcp: { version: "1.4.1" },   // 선택. MCP serverInfo 만
  plugin: { version: "1.4.0" } // 선택. plugin 묶음만 (specs/extensions.md §2.2)
})
```

```text
산출물         고객 CLI · 로컬 bin (--version · clientInfo)      cli.version > version > package.json version > "0.0.0"
               MCP serverInfo.version (HTTP · stdio · dev ·      mcp.version > version > package.json version > mext 버전
                 serve · start · handler.js)
               plugin 묶음 (plugin.json version)                 plugin.version > version > package.json version > 없음
                                                                 (openai target 은 semver 필수, specs/extensions.md §5)
package.json   도입 프로젝트 루트의 version. mext build 시점 값을 .mext/manifest.json projectVersion 에 기록,
               mext start · server.js · handler.js 는 그 값 (실행 위치의 package.json 을 읽지 않는다)
               mext dev · serve · run = 시작 시 프로젝트 루트에서 읽는다
불일치         경고 없음. 세 값이 다른 것은 의도일 수 있다 (예: plugin 만 자주 올린다)
build 출력     각 산출물 줄에 그 버전 (Local bin … bin <name>@<v> · Plugin (…) <name>@<v> · MCP server <name>@<v>)
```

| 선택지 | 결정 | 근거 |
|---|---|---|
| 한 값으로 강제 (package.json 만) | 채택 안 함 | 산출물마다 따로 올리고 싶은 프로젝트를 막는다 |
| 값이 다르면 빌드 경고 | 채택 안 함 | 의도적으로 다른 경우가 경고에 묻힌다. 각 산출물 줄에 버전을 보여 주는 것으로 충분 |
| 산출물별 값 > 최상위 version > package.json | 채택 | 처음엔 아무것도 안 써도 package.json 하나로 맞고, 최상위 version 하나로 맞출 수도, 나중에 산출물별로 나눌 수도 있다 |
| serverInfo.version 기본 = mext 버전 (기존) | package.json 도 없을 때만 | MCP 클라이언트가 보는 서버 식별 값은 도입 프로젝트의 버전이어야 한다 |

```text
              입력          감시 · 재시작   프로세스            잠금 · 감사 tap · 타입 생성   명령어 import         용도
mext dev      소스 스캔     있음 (HTTP)     감독 + 서버 자식    있음 (HTTP)                  시작 시 전부          개발
mext serve    소스 스캔     없음            1개                 없음                         시작 시 전부          빌드 없이 운영 (소스 배포 · 컨테이너 · 사내 서버)
mext start    .mext/ 만     없음            1개                 없음                         호출할 때 그 명령어   빌드 산출물 운영 (TypeScript · 소스 없음)
```

`mext dev`

```text
감시          commandsDir/** · resourcesDir/** · promptsDir/** · routesDir/** · mext.config.ts · instrumentation.ts
              (fs.watch recursive, debounce 100ms)
state         재시작 = 새 자식의 새 state. memoryState 의 실행 중 task · 구독은 유지되지 않는다
재시작        변경 시 서버 자식 프로세스 교체. ESM 모듈 캐시 무효화 대신 프로세스 교체
소켓          부모가 listen 소켓 · HTTP 연결 유지, 요청마다 현재 자식으로 중계. 재시작 중 연결 거부 없음
재시작 중     새 자식 준비까지 요청 대기 후 새 자식이 처리. 진행 중 요청은 이전 자식이 끝까지 처리 후 종료
로드 오류     stderr 출력. 이전 자식이 계속 처리, 이전 자식이 없으면 503 + JSON-RPC 오류. 다음 변경에 재시도
잠금          .mext/dev/lock = { pid, url, startedAt, auditToken }. 실행 중인 dev 가 있으면 두 번째 mext dev = 오류 (URL · PID 안내)
              auditToken = 실행마다 임의 값 (감사 tap 의 endpoint 용). 파일 권한 600 · dev 종료 시 파일 삭제. 로그 · 오류 메시지에 출력하지 않는다
감사 tap      mext dev (HTTP) 만. 서버 자식이 감사 이벤트 (§11.1) 를 감독 프로세스로 넘기고, 감독 프로세스가 dev 전용 endpoint 로 내보낸다
              용도 = mext inspect 의 감사 표시 · 에이전트 검증 (inspector.md §6). 프로젝트 설정 (mext.config.ts) 을 바꾸지 않는다
              mext dev --stdio · mext start · server.js · handler.js · 로컬 bin · 고객 CLI = 없다 (코드 경로 없음)
  endpoint    GET /__mext/dev/audit (감독 프로세스의 주소). 응답 = NDJSON 스트림 (연결 유지): 보관 중인 이벤트 후 새 이벤트
              한 줄 = { "seq": <1부터 증가>, "event": AuditEvent }. ?after=<seq> = 그 뒤 이벤트부터. 15초마다 빈 줄 (keepalive)
              Authorization: Bearer <auditToken> 필수. 없음 · 다름 = 403. Origin 헤더가 있으면 loopback 출처만 (그 외 403). GET 외 = 405
              routes/ 는 이 경로를 만들 수 없다 (`_` 접두 폴더 = private, §12.4) → 충돌 없음
  보관        감독 프로세스 메모리에 최근 200건. 디스크에 쓰지 않는다. 자식 교체 (재시작) 뒤에도 유지, dev 종료 = 소멸
  범위        프로젝트 audit 설정과 무관하게 모든 호출: readOnly 명령어 포함 · expose 로 숨긴 명령어의 호출 시도 포함 (outcome hidden)
  입력        프로젝트 audit 설정이 있으면 그 설정 (audit.input: false = 입력 없음). 설정이 없으면 §11.1 기본값 = 검증된 입력 포함
              명령어의 audit.input (false · 가림 함수) 은 항상 적용. 전제 = dev 전용 · 토큰으로 보호 · 메모리 한정
              이벤트 형식 = AuditEvent 그대로: 토큰 원문 · scopes · claims · 핸들러 반환값은 없다
  프로젝트    tap 유무와 무관하게 같다: 응답 (내용 · 형식), 프로젝트 audit.sink 호출 여부 · 인자 (프로젝트 설정의 includeReadOnly ·
              includeHidden · input 기준), onerror 호출. tap 의 예외는 삼키고, tap 전달을 기다리지 않는다 (응답 · 프로젝트 sink 를 늦추지 않는다)
              명령어의 audit 함수 (target · summary · input) 는 프로젝트가 기록하지 않는 호출 (readOnly · audit 설정 없음) 에도 tap 을 위해 호출된다.
              그 예외는 프로젝트 onerror 로 가지 않는다
이벤트 tap    mext dev (HTTP) 만, events.mcp 가 있을 때 의미가 있다. 감사 tap 과 같은 방식:
              서버 자식이 전달 관측 레코드 (§11.3 '관측') 를 감독 프로세스로 넘기고, 감독 프로세스가 dev 전용 endpoint 로 내보낸다.
              용도 = mext inspect 의 구독 · 전달 표시 (inspector.md §6). 프로젝트 설정 (mext.config.ts) 을 바꾸지 않는다. 코드 경로 없음 = 감사 tap 과 같다
  endpoint    GET /__mext/dev/events. 응답 = NDJSON 스트림: 한 줄 = { "seq": <1부터 증가>, "record": EventObservation }. ?after=<seq> · 15초 keepalive ·
              Bearer auditToken (같은 토큰) · loopback Origin 만 · GET 외 405 · 없음 · 다름 = 403 · 감사 endpoint 와 seq 는 따로 센다
  보관        감독 프로세스 메모리에 최근 200건. 자식 교체 (재시작) 뒤에도 유지, dev 종료 = 소멸. events.mcp 가 없는 프로젝트 = 레코드 없음 (빈 스트림)
  프로젝트    tap 유무와 무관하게 같다: 응답 · 프로젝트 sink · OTel span · onerror. 관측 함수의 예외는 삼키고, 전달을 기다리지 않는다
stdio         감시 없음 (MCP 클라이언트가 프로세스를 재실행)
```

`.mext/` 레이아웃 (mext build)

```text
.mext/
├── manifest.json        schemaVersion · mextVersion · buildId · manifestHash · tools · namespaces · commands
│                        · resources · prompts · routes (+ 모듈 경로)
├── server.js            운영 엔트리. node .mext/server.js [--stdio] = mext start. PORT · HOST 환경변수
├── handler.js           export default { fetch(request, ...rest) } (Web Request → Response). 다른 런타임 · 플랫폼 연결용 (§10.1)
│                        rest 중 waitUntil 함수를 가진 객체 = 응답 후 실행 유지 수단 (tasks, §12.6)
├── config.js            mext.config.ts 번들
├── instrumentation.js   instrumentation.ts 가 있을 때
├── commands/**/*.js     명령어별 모듈. 실행 시 해당 모듈 (+ 적용된 _policy.js, §4 폴더 정책) 만 import
├── resources/**/*.js    자원 · 프롬프트 · 경로 모듈 (같은 방식, §12)
├── prompts/**/*.js
├── routes/**/*.js
├── chunks/              공유 코드
├── cli/                 고객 CLI npm 패키지 (cli 설정이 있을 때, §5)
├── bin.js               로컬 bin (cli.local 일 때 cli/ 대신, §5)
└── cli-errors.js        로컬 bin 의 cli.errors 번들
```

도입 프로젝트 코드 번들 = rolldown. `@obov/mext` 의 선택 peer dependency, `mext build` 에서만 필요 (없으면 설치 안내 오류). 예외 = 화면 (ui.entry) 이 있는 프로젝트의 mext dev · mext serve (화면 번들, specs/apps.md §9). 패키지 import 는 외부로 남기고 도입 프로젝트 `dependencies` 에 없으면 경고 (서버 산출물을 만들지 않는 plugin 전용 빌드 = 번들이 없어 경고 없음).
고객 CLI 만 의존성 전부 번들.
help · tools/list · UNKNOWN_COMMAND · 권한 거부는 manifest 만으로 응답. 명령어 모듈은 실행할 때 import (입력 검증은 모듈의 Zod 스키마).
handler.js 초기화 (manifest 검증 · instrumentation register · config) = 첫 요청에서 1회. 실패 = 500 + JSON-RPC 오류, 다음 요청에서 재시도.
manifest 의 `mextVersion` ≠ 설치된 `@obov/mext` 버전 · `schemaVersion` 불일치 = 시작 오류. 소스 스캔으로 대체하지 않는다.

### 10.1 handler.js 이식성 · Cloudflare Workers

handler.js 는 Node 밖 런타임 (Workers · Deno · Bun 등) 에서 번들러로 묶어 쓰는 엔트리다. 런타임별 분기를 두지 않고, 아래 이식성 규칙을 지키는 것으로 동작한다.

```text
생성 형태        handler.js 가 manifest 와 모듈 표를 정적으로 참조한다 (번들러가 따라갈 수 있는 정적 specifier):
                   import manifest from "./manifest.json" with { type: "json" }
                   export default createFetchHandler(<.mext 폴더 URL | undefined>, { manifest, modules: { "<manifest 모듈 경로>": () => import("./<경로>"), … } })
                 폴더 URL = import.meta.url 이 문자열일 때만 (없는 런타임 = undefined). 모듈 표 키 = manifest 가 쓰는 모듈 경로
                 (commands · policies · resources · prompts · routes · versions · config · instrumentation · openapi · ui)
                 ui = 화면 HTML · 소스맵 (키 "ui/<경로>.html" · "ui/<경로>.html.map") → () => import("./ui/<경로>.html.js" · ".html.map.js").
                 mext build 가 .html · .html.map 옆에 내용 문자열을 default export 하는 JS 모듈을 함께 쓴다 (.html · .html.map 은 그대로).
                 import attributes { type: "text" } 는 Node (22 · 24 · 26) 가 지원하지 않아 쓰지 않는다 (Bun · esbuild 는 지원, 실측 2026-12-12)
모듈 로드        표에 있으면 표의 함수, 없으면 폴더 URL 기준 파일 import (지금 동작). 지연 로딩 유지 = 명령어 모듈은 실행할 때 import
화면 · 소스맵    같은 규칙: 표 우선 (default export 문자열), 없으면 폴더 URL 기준 파일 읽기. 화면 제공 = 폴더 URL 이 있거나 모든 화면이 표에 있을 때.
                 둘 다 없음 = 화면 없음 (UI 자원 목록에 없다, 예전 동작). 소스맵 표 항목 · 파일 없음 = 해석 없음 (지금 동작)
manifest 검증    지금과 같다 (첫 요청 초기화, schemaVersion · mextVersion 비교). manifest.json 이 없으면 handler.js import 시점 실패
버전             설치된 mext 버전 = 패키지에 묶인 상수 (package.json 을 읽지 않는다). 상수 = package.json version (테스트로 고정)
전역 범위        런타임 경로 모듈은 import 시점에 난수 · 타이머 · I/O 를 하지 않는다 (처음 쓸 때 만든다).
                 import.meta.url 은 함수 안에서만 읽는다. 빌드 · dev 전용 모듈도 배럴로 들어오므로 같은 규칙
예전 handler.js  createFetchHandler(폴더 URL) 만 넘기는 예전 산출물 = 그대로 동작 (Node · Bun)
server.js        변경 없음 (Node 전용 엔트리, 파일 import 그대로)
공개 export      HANDLER_JS (예전 handler.js 원문) = deprecated, 값 유지. handlerJs(manifest, files) = 지금 산출물 원문
```

Cloudflare Workers (공식 지원 대상)

```text
배포             wrangler 의 main = .mext/handler.js. wrangler (esbuild) 가 @obov/mext · 의존성을 함께 번들한다. 예제 = examples/14-workers
필요 설정        compatibility_flags = ["nodejs_compat"] (mext 가 node 내장 모듈을 쓴다). compatibility_date 하한을 코드로 강제하지 않는다
공식 지원 기준  compatibility_date 2025-04-01 이상 + nodejs_compat. 예제 · 권장 = 2026-12-09
검증한 날짜      workerd 1.20261209.1 (테스트 고정): 2025-04-01 · 2025-09-15 · 2026-01-31 · 2026-12-09 = 아래 표 전 항목 통과
                 (2025-08-14 · 2025-08-31 도 1회 통과). 2025-03-31 = process.env 에 텍스트 바인딩이 없어 PUBLIC_URL · MEXT_SECRET 을
                 못 읽는다 (publicUrl · isolate 간 MRTR · Feedback 실패) → 지원 밖. 번들 = wrangler 4.173.1 설정 (esbuild 0.28.2 ·
                 @cloudflare/unenv-preset 2.16.2). wrangler dev --local 4.62 · 4.173.1 로 예제 실행 확인. 실제 Cloudflare 엣지 = 미검증
                 (MYA-263 실측). wrangler 4.173 은 node >=22.19 필요 (mext 최소 22.18 보다 높다, 배포 도구 요건)
import.meta.url  2026-11-17 이후 = file:///bundle/<모듈> (새 module registry), 이전 = 없음. 둘 다 테스트
비밀             MEXT_SECRET = Workers secret (wrangler secret put) 또는 vars. process.env 로 읽힌다
                 (nodejs_compat + compatibility_date ≥ 2025-04-01 = nodejs_compat_populate_process_env 기본, 텍스트 바인딩만).
                 workerd 테스트로 확인: 바인딩을 준 isolate 만 process.env.MEXT_SECRET 이 있다. 로컬 wrangler dev = .dev.vars.
                 요청 안에서 읽힌다 (전역 범위에서 읽지 않음). 다른 isolate 가 같은 키를 쓰려면 필수 (아래 표)
isolate          요청마다 다른 isolate 일 수 있다. 메모리 상태 · 타이머는 isolate 안에서만 유효. 응답 뒤 실행 = waitUntil (약 30초)
한도 (참고)      스크립트 64 MiB · 시작 (전역 실행) CPU 1초 · 메모리 128MB · 요청 CPU Free 10ms · Paid 기본 30초 (Cloudflare 문서, 2026-12 기준)
```

기능별 지원 (공식 지원 = workerd 테스트 (위 날짜 4개, isolate 두 개 포함) 로 검증한 항목만)

```text
MCP              initialize · server/discover · tools/list · tools/call (execute · help)             지원
HTTP             routes · HTTP API (GET · POST, 인증 포함)                                           지원
인증             auth · OAuth PRM · 401 resource_metadata · server.publicUrl (env) · ctx.publicUrl   지원 (X-Forwarded-* · Forwarded 위조 무시 검증)
MRTR             ctx.ask 2라운드 이상                                                                지원, isolate 간 = MEXT_SECRET 필수
                 (없으면: 같은 isolate 안 = 성공, 다른 isolate 로 간 재시도 = INVALID_ARGUMENT, issues[0].path = requestState)
Feedback         feedback 명령어 · ref 영수증                                                        지원, MEXT_SECRET 권장
                 (없으면 다른 isolate 의 ref = status recorded 이지만 실패 정보 연결 없음. 오류는 아니다. rate limit 은 isolate 별)
화면 · 소스맵    UI 자원 (ui://) resources/read · feedback.view 소스맵 해석 (frames)                  지원 (handler.js 모듈 표, 폴더 URL 무관)
URL 승인         isolate A 의 대기 요청 → isolate B 승인 페이지 grant → 재시도 실행. grant 는 1회만 소비   지원, 원자적 take 를 가진 외부 store 필수
                 (같은 grant 를 노린 동시 재시도 = 하나만 실행, 나머지 = 다시 승인 요청)
Tasks            짧은 task (waitUntil 안에서 끝남): isolate A 에서 생성 → isolate B 의 tasks/get · 결과       지원, 외부 store 필수
외부 store       state.store = 도입 프로젝트의 MextStore (§12.1). Workers 예 = Durable Objects (RPC 메서드 get · set · delete · take,
                 DO 안 저장 = 단일 스레드라 take 가 원자적). 바인딩 = mext.config.ts 에서 import("cloudflare:workers") 의 env
                 (mext 코드 분기 없음. Node 등 다른 런타임 = import 실패 → store 없음). 시험 = tests/fixtures/workerd/do-store.ts
                 (DO 클래스 = state-object.ts, 별도 서비스 + cross-script 바인딩. main 모듈에서 export 하는 배치 = 검증 전)
                 mext build = "cloudflare:workers" 에 UNDECLARED_DEPENDENCY 경고 1줄 (외부로 남아 wrangler 가 처리, 동작 무관)
검증 전 (공식 지원 아님, 동작할 수 있음)
                 progress SSE · listen ack · OpenAPI 문서 · approval ask/client (MRTR 과 같은 requestState 경로)

초기 미지원 (동작 · 제약)
state 없음       tasks 확장 미선언 → task 명령어 = 동기 실행 (§12.6). URL 승인 = 설정 오류 (store.take 필요, §4)
memoryState      isolate 별 저장 → 다른 isolate 에서 URL 승인의 대기 요청 · grant 를 못 찾고 (다시 승인 요청), task 조회 = 없는 task (-32602).
                 위 외부 store 로 해결. KV 는 부적합 (최종 일관성 · take 없음). D1 = 검증 전
긴 Tasks         waitUntil 이 약 30초 뒤 끝난다 → 그보다 긴 task 는 중단. 외부 store = 마지막 heartbeat 30초 뒤 tasks/get failed (TASK_LOST),
                 레코드 TTL (ttlMs + 30초) 만료 뒤 = 없는 task (-32602). memoryState = 다른 isolate 조회부터 없는 task (-32602).
                 긴 작업 = 앱이 외부 job (Queues · Workflows 등) 에 맡긴다 (§12.6 재시작 규칙과 같다)
자원 갱신 구독   bus 없음 = 같은 isolate 의 listen 만. 다른 isolate 미전달. 조사 (researches/workers/subs-events.md, 로컬 workerd PoC):
                 bus 를 DO 허브로 주입 (mext 그대로) = 조건부. bus 구독이 완료된 isolate 에서는 다른 isolate 발행이 동시 listen 모두에
                 전달된다 (mext 직접 관찰). PoC 의 한 isolate 에서는 원인 미확인으로 구독이 완료되지 않았고, HTTP 에 재구독 경로가 없어
                 그 isolate 의 listen 은 전부 0건이다. 구독을 연 요청이 끝난 뒤의 WebSocket 수신 = 로컬 관찰 (실제 Workers 보장 = 검증 전).
                 listen 요청마다 자기 컨텍스트에서 구독 (DO 허브 WebSocket Hibernation · seq 커서 폴링) 은 mext 없는 재현에서 동작한다
                 → 권장 = 허브의 listen 별 구독 (MextBus 타입 불변. subscribe 호출 수 · 수명은 지금 계약에 없음 → 함께 명시)
MCP Events       callback 전달 = pinnedPost (node:http(s) + lookup 주소 고정) 가 workerd 에서 예외 (lookup 미구현 · 이전 date = http.request 미구현).
                 fetch 대체 = 주소 고정 상실 (재해석 · 사설 대역 차단이 공식 문서에 없음) → 보안 정책 변경, 사용자 결정 대상.
                 cloudflare:sockets 주소 직접 연결 = 평문 동작, TLS 이름 검증 = 검증 전. 전달 worker = 첫 요청의 setInterval (응답 뒤 보장 없음)
                 → 외부 구동 (DO alarm 로컬 동작 · Cron · Queues = 문서 근거) 에 tick 공개 진입점 필요. 기본 store = isolate 메모리,
                 DO 기반 EventStore (공개 인터페이스 · conformance) = 검증 전 (researches/workers/subs-events.md)
OTel span        mext 의 @opentelemetry/api 연결 = 변수 specifier 동적 import (선택 peer, 번들러 미포함) → 번들에 없어 import 실패
                 = mext.command span 없음 (no-op, 오류 로그 없음). instrumentation.ts register() 는 실행된다 (모듈 표).
                 조사 (researches/workers/otel.md, workerd PoC): 표에 정적 specifier 항목 (해석될 때만) 으로 api 를 넘기면 span 동작.
                 리터럴 specifier · 무조건 항목 = api 미설치 프로젝트 (MCP SDK 2.4.x 고정, MYA-365) 번들 실패. 내보내기 = 요청 끝 ctx.waitUntil(provider.forceFlush())
                 필수 (없으면 Simple · Batch 모두 0건). handler.js 에 flush 자리가 없어 도입 프로젝트가 Worker main 래퍼에서
                 같은 .mext/instrumentation.js 를 import 해 부른다 (원본 instrumentation.ts = 다른 모듈 인스턴스). 앱 span 부모 연결 = AsyncLocalStorageContextManager. Workers 내장 tracing
                 (observability.traces) = 플랫폼 자동 span 만 (mext span 아님, traceparent 전파 없음, 로컬 workerd no-op)
대상 아님        stdio · mext start · dev · inspect · server.js (Node 전용)
```

시험: tests/workerd.test.ts = 실제 `mext build` 산출물 (npm pack 한 패키지 설치) 을 wrangler 와 같은 설정으로 번들해 workerd 바이너리
(devDependency, 버전 고정) 로 실행. 서비스 하나 = isolate 하나 (secret 공유 · 미공유 서비스로 isolate 간 동작 검증). examples/14-workers 도 같은 경로.
화면 · 소스맵 = 같은 .mext 의 handler.js 를 Node 에서 띄운 결과 (UI 자원 목록 · read · feedback.view frames) 와 같아야 한다.
workerd 비교 기준 = 새 handler.js (표 경로). 폴더 URL 경로 (예전 handler.js · server.js) 와의 동일성 = tests/feedback-view.test.ts.
npm run check 에 포함, 단독 실행 = npm run test:workerd. CI = setup-node npm 캐시. 예전 · 새 handler.js 산출물 모두 Node 회귀 테스트.

app 시작 · 종료 hook. `mext.config.ts` 의 `onStart` · `onClose`

```ts
export default defineConfig({
  app: () => ({ db: createPool(), queue: createQueue() }),
  onStart: async (app, { transport }) => {                  // 요청을 받기 전
    await app.db.migrate()
    if (transport !== "local") app.queue.start()             // 서버만 (CLI 실행 제외)
  },
  onClose: async (app) => { await app.queue.stop(); await app.db.end() },   // 종료 신호 뒤, 서버 정리 후
})
```

```text
없음            지금 동작. ctx.app = 첫 요청에서 app() 1회 (실패 = 그 요청 실패, 다음 요청에서 재시도)
있음            onStart · onClose 중 하나라도 있으면 app 을 시작 시 만든다: app() → onStart(app, info) → 요청 수신.
                ctx.app = 그 인스턴스 (명령어 · 자원 · 프롬프트 · route · HTTP API 공유). app 없음 = {}
info            { transport }: "http" (mext dev · serve · start · server.js · handler.js) · "stdio" (--stdio · <bin> mcp serve) ·
                "local" (mext run · 로컬 bin · 코드로 조립한 CLI). onClose 도 같은 값
onStart 실패    app() · onStart 예외 = 시작 실패 (아래 표). onClose 호출 없음
onClose         onStart 가 끝난 프로세스 · 실행에서 끝나기 전 1회. 서버 정리 (진행 중 요청 · task · listen 스트림) 뒤.
                시작 뒤 단계 (listen 등) 실패로 끝날 때도 호출. 상한 5초 (넘으면 stderr 보고 후 종료 진행)
                예외 = stderr 보고. exit code 불변
형식 검사       onStart · onClose = 함수. 그 외 = 설정 오류
```

```text
                         onStart 시점                         onStart 실패                         onClose 시점
mext serve · mext start  로드 후 listen 전                    시작 실패 (stderr, exit 1)            SIGINT · SIGTERM → 서버 close 후
  (HTTP · server.js)
--stdio (dev · serve ·   로드 후 stdin 읽기 전                 시작 실패 (stderr, exit 1)            stdin EOF (진행 중 요청 응답 뒤) · SIGINT · SIGTERM → 연결 cleanup (mcp.onConnect) 후
  start · <bin> mcp serve)
mext dev (HTTP)          서버 자식마다. 로드 후 ready 전       로드 오류 (이전 자식이 계속 처리,      자식 종료 (교체 · mext dev 종료) 때 진행 중 요청이 끝난 뒤
                                                              없으면 요청 오류)
                         교체 순서 = 새 자식 onStart → 요청 전환 → 이전 자식 onClose (두 인스턴스가 잠시 겹친다)
                         감독 프로세스 비정상 종료 (IPC 끊김) = onClose 없이 종료. 자식 종료 대기 상한 = 3초 + onClose 5초
handler.js               첫 요청의 초기화 안 (config 뒤)       그 요청 500, 다음 요청에서 재시도      호출 없음 (플랫폼 종료 신호 없음)
                                                              (app 새로 생성)
mext run · 로컬 bin ·    명령어 실행마다 app() 뒤 핸들러 전     실행 오류 (exit 1, cli.errors 적용)   핸들러 뒤 (성공 · 실패 · Ctrl-C 모두), 반환 전
  코드로 조립한 CLI       help · 경로 · 입력 오류 = app 을 만들지 않아 hook 없음
```

## 11. 관측

`instrumentation.ts` (프로젝트 루트, 선택). Next.js `instrumentation.ts` 와 같은 역할.

```ts
export function register() {}                 // 프로세스당 1회, 첫 명령어 실행 전 (dev · start · mext run · stdio)
export function onCommandError(error, info) {} // 핸들러 오류. info = { command, transport, principal: { id, kind } }
```

register 는 설정 · 명령어 모듈 import 전에 await. 핸들러 오류 = 핸들러가 던진 MextError · CommandError 외 예외 (응답 `EXECUTION_ERROR`). 검증 · 권한 등 MextError · 취소 · MRTR 입력 대기는 보고하지 않는다. onCommandError 는 응답 전에 await, 그 자체의 예외는 stderr 출력만 (응답 불변).
span = `@opentelemetry/api` (선택 peer) 가 있으면 명령어 실행마다 `mext.command <id>`. 속성 `mext.command.id` · `mext.transport` (http · stdio · local) · `mext.principal.kind`. 인자 · 결과 · 토큰은 기록하지 않는다. 없으면 no-op. OpenTelemetry SDK 설정은 `register()` 에서 도입 프로젝트가 한다.
실패 span = status ERROR + `mext.error.code` (MextError · CommandError code · `EXECUTION_ERROR`). exception 이벤트는 핸들러 오류만. MCP `params._meta` 의 `traceparent` · `tracestate` = 부모 trace context (등록된 propagator 로 해석).

### 11.1 감사 (audit)

누가 어느 표면으로 무엇을 바꿨는지의 기록. 도입 프로젝트가 주입한 sink 로 호출 1건마다 이벤트 1건을 넘긴다.
mext 는 저장소에 의존하지 않는다 (저장 · 조회 = 도입 프로젝트). span (§11) 은 표본 관측, 감사는 빠짐없는 기록.

```ts
// mext.config.ts
audit: {
  sink: async (event) => { await db.insert("audit_log", event) },   // 필수
  includeReadOnly: false,   // 선택. 기본 false = readOnly 명령어는 기록하지 않는다
  includeHidden: false,     // 선택. true = expose (§4) 로 숨긴 명령어의 호출 시도를 outcome "hidden" 으로 기록
  input: true,              // 선택. false = 입력을 기록하지 않는다
  onerror: (error) => {},   // 선택. sink · target · summary · input 함수의 예외 보고. 기본 stderr 1줄
}
```

```ts
// commands/posts/publish.ts
export default defineCommand({
  description: "Publish a post",
  input: z.object({ id: z.string(), versionHash: z.string(), note: z.string().optional() }),
  audit: {
    target: (input, result) => ({ type: "post", id: input.id, version: input.versionHash }),
    summary: (input) => `Published post ${input.id}`,       // 문자열도 가능
    input: (input) => ({ ...input, note: "[redacted]" }),   // false = 이 명령어의 입력을 기록하지 않는다
  },
  async execute(input, ctx) { /* … */ },
})
```

```ts
interface AuditEvent {
  command: string                    // 정식 ID
  readOnly: boolean
  at: string                         // 시작 시각 (ISO 8601)
  durationMs: number                 // 종료까지. task = 분리 실행 종료까지
  surface: string                    // ctx.caller 와 같은 값 (§4)
  transport: "local" | "http" | "stdio"
  actor?: Actor
  client?: ReportedClient            // 자가 신고
  principal: { id: string; kind: "local" | "token" | "anonymous" }
  outcome: "success" | "error" | "denied" | "hidden"
  error?: { code: string; message: string }   // error · denied
  approval?: {                       // 승인 대상 명령어 (§4 승인) 의 승인 판정까지 간 호출
    required: boolean                //   이번 호출에 승인이 필요했는지 (조건식 결과)
    method?: "ask" | "client" | "url"  // required: 그 표면의 확인 방식
    confirmed?: boolean              //   required: 확인됨 (ask 승인 · client 확인 표시 인정 · url grant 소비)
    approvalId?: string              //   url: 승인 요청 id
    approver?: string                //   url: grant 의 principalId (confirmed 일 때)
  }
  input?: unknown                    // 검증된 입력 (가림 후)
  target?: AuditTarget
  summary?: string
  traceId?: string
  spanId?: string
  taskId?: string
}
interface AuditTarget {              // 종류 · ID 외 값 (버전 해시 등) 을 자유롭게 싣는다
  type: string
  id?: string
  [key: string]: unknown
}
```

```text
위치          invoke 경계. 모든 어댑터 (mext run · 로컬 bin · HTTP · stdio) 가 같은 이벤트
              sink 미설정 = 이벤트를 만들지 않는다 (감사 없는 동작과 같다)
대상          readOnly 가 아닌 명령어. includeReadOnly: true = 전부
outcome       success = 핸들러 반환 (output 검증 통과)
              denied  = PERMISSION_DENIED (scopes · anonymous · split query · authorize 가드) · INPUT_DECLINED (확인 · 입력 요청 거절) ·
                        APPROVAL_REQUIRED (승인 부족, §4 승인)
              error   = 그 외. CommandError code · EXECUTION_ERROR · INPUT_UNAVAILABLE · INTERRUPTED (ctx.signal 취소 후 예외)
기록 없음     UNKNOWN_COMMAND (명령어가 정해지지 않는다). expose 로 숨긴 명령어 = 아래 숨긴 명령어
              명령어 입력 검증 실패 INVALID_ARGUMENT (실행 전. 검증되지 않은 입력에는 가림 규칙을 적용할 수 없다)
              dispatcher 인자 오류 · help
              MRTR 입력 대기 라운드 (InputRequiredResult). 답을 받아 끝난 라운드가 1건
input         입력 검증을 통과한 값. 그 전 거부 (scopes) = 없음
              명령어 audit.input 함수 = 그 반환값 (실행 전에 계산), false = 없음. 설정 audit.input: false = 전체 없음
target · summary
              명령어 audit.target(input, result) · audit.summary (문자열 또는 (input, result) 함수)
              result = 핸들러 반환값 (output 파싱 후, 타입 unknown). 실패 · 거부 = undefined
              입력 검증 전 거부 = 호출하지 않는다
approval      승인 대상 명령어 (needsApproval · requiresConfirmation) 만. 누가 · 어느 표면 = 같은 이벤트의 actor · principal · surface
              승인 불필요 (조건식 false) = { required: false }
              확인됨 = { required: true, method, confirmed: true }. ask 는 프롬프트 · --yes · MRTR accept 를 구분하지 않는다
              거부 · 미확인 = confirmed: false (APPROVAL_REQUIRED · INPUT_DECLINED = denied, INPUT_UNAVAILABLE = error 그대로)
              승인 판정 전에 끝난 호출 (scopes · authorize 거부) · 승인 대상이 아닌 명령어 = 필드 없음
task          분리 실행 (§12.6) = 실제 종료 시점에 1건 + taskId. tasks/cancel 로 끝난 실행 = error INTERRUPTED
trace         span 이 있으면 그 traceId · spanId (§11). 없으면 요청 traceparent 의 traceId
시점          응답 전에 sink 를 await. task = 결과 기록 (completed) 전. hidden = 아래 숨긴 명령어
숨긴 명령어   includeHidden: true = expose 로 숨긴 명령어를 그 표면에서 호출하려 한 시도 1건. outcome hidden (denied 와 구분)
              필드 = command (정식 ID. 별칭으로 불러도) · readOnly · at · durationMs 0 · surface · transport · actor · client · principal ·
              traceId (요청 traceparent). input · error · target · summary 없음 (검증 전 입력에는 가림 규칙을 적용할 수 없다)
              readOnly 명령어도 기록 (includeReadOnly 와 무관). 실제로 없는 ID · help 의 대상 조회 = 기록 없음
              응답 = 기록 여부와 무관하게 없는 명령어와 같다 (본문 · 형식). 응답 시간으로도 드러나지 않게 MCP 어댑터는 sink 호출을
              응답 처리 뒤로 미루고 기다리지 않는다 (handler.js = 요청의 waitUntil 에 넘긴다). mext run · 로컬 bin = 종료 전에 await
              기록 지점 = invoke (execute · split 도구, stdio 포함) · HTTP 어댑터 (tools: "command" · 별도 도구 (§12.2) 의 tools/call) · mext run 의 경로 해석
              제약: tools: "command" + stdio · 별도 도구 + stdio = 기록 없음. SDK 가 등록되지 않은 도구를 mext 코드 호출 없이 거부한다
              (HTTP 는 mext 어댑터가 요청 본문을 SDK 에 넘기기 전에 본다. stdio 는 SDK 가 직접 읽는다)
              원격 CLI (고객 CLI · mext run --url) = 기록 없음. 경로를 서버 help 로 로컬에서 해석해 숨긴 명령어를 tools/call 없이
              UNKNOWN_COMMAND 로 끝낸다 (서버가 시도를 받지 않는다). 호출 시도 기록의 대상 = 에이전트 (MCP) · 서버에 닿는 호출
              includeHidden 없음 = 숨긴 명령어를 찾지 않는다 (지금과 같은 동작 · 비용)
예외          sink · target · summary · input 함수의 예외 = onerror (기본 stderr 1줄), 응답 불변 (onCommandError 와 같은 원칙)
              input 함수 예외 = 입력 없이 기록 (가리지 않은 값으로 대체하지 않는다)
제외          토큰 원문 · claims · scopes · 핸들러 반환값
sink 실패     응답을 바꾸지 않는다 (결정). sink 예외는 onerror 로 받는다 (기본 stderr 1줄). 재시도 · 대체 저장 · 알림은 sink · onerror 안에서
              도입 프로젝트가 한다
기록 보장     mext 감사 = 실행 후 기록 (핸들러가 끝난 뒤 sink 호출). sink 가 실패하면 실행은 됐고 기록만 없다
              기록이 반드시 남아야 하는 action 은 도입 프로젝트가 핸들러 안에서 자체 저장소에 먼저 기록한다 (실행 전 기록 · 같은 트랜잭션)
```

### 11.2 이벤트 (events)

명령어가 낸 도메인 이벤트 (`post.published` 등) 를 외부 시스템 (webhook · 큐) 으로 넘긴다. 명령어가 이름 · 페이로드 스키마를 선언하고
핸들러가 `ctx.emit` 으로 내면, 호출이 성공했을 때만 config.events.sink 로 전달한다. 모양은 감사 (§11.1) 의 sink 와 같다.

```ts
// commands/posts/publish.ts
export default defineCommand({
  description: "Publish a post",
  input: z.object({ id: z.string() }),
  events: { "post.published": z.object({ id: z.string(), url: z.string() }) },
  async execute({ id }, ctx) {
    const post = await ctx.app.db.posts.publish(id)
    ctx.emit("post.published", { id, url: post.url })   // 이름 · 페이로드 타입 = events 선언
    return post
  },
})

// mext.config.ts
import { webhookSink } from "@obov/mext"
events: {
  sink: webhookSink({ url: "https://hooks.example.com/mext", secret: process.env.WEBHOOK_SECRET! }),   // 필수. 함수 (event) => unknown
  onerror: (error) => {},   // 선택. sink 예외 보고. 기본 stderr 1줄
}
```

```ts
interface MextEvent {
  id: string                         // "evt_<uuid>". 이벤트마다 새 값 (webhook-id)
  name: string                       // 선언한 이름
  payload: unknown                   // 스키마로 파싱한 값 (output)
  command: string                    // 정식 ID (별칭으로 불러도)
  at: string                         // emit 시각 (ISO 8601)
  surface: string                    // 감사 이벤트와 같은 호출자 필드 (§11.1)
  transport: "local" | "http" | "stdio"
  actor?: Actor
  client?: ReportedClient            // 자가 신고
  principal: { id: string; kind: "local" | "token" | "anonymous" }
  traceId?: string                   // 요청 traceparent 의 traceId
  taskId?: string                    // 분리 실행 (§12.6)
  apiVersion?: string                // HTTP API 요청 경로 버전
}
```

```text
선언          defineCommand events = { "<이름>": Zod 스키마 }. 이름 = 소문자 · 숫자 · - · _ 세그먼트를 . 으로 잇는다 (post.published), 128자 이하
              형식 오류 (이름 · 스키마 아님) = defineCommand TypeError. JSON Schema 로 표현할 수 없는 스키마 = 빌드 오류 SCHEMA_UNREPRESENTABLE
manifest      commands[].events = { "<이름>": JSON Schema 2020-12 (io output) }. 선언 없음 = 필드 없음
              manifestHash 입력이 아니다 (outputSchema 와 같은 이유: 호출 계약 · help 캐시 · 플래그 파싱에 영향 없음) (결정)
ctx.emit      동기. 선언하지 않은 이름 · 스키마 불일치 = TypeError (핸들러가 잡지 않으면 실행 오류 EXECUTION_ERROR)
              ctx.emit(name, payload) 와 ctx.emit(정의 객체, payload) (§11.3 defineEvent 결과). 정의 = 이름 형태와 같은 이벤트 (name · payload · 검사 · 전달)
              스키마 safeParse (동기). 비동기 refine 스키마 = 불일치와 같다. 실릴 값 = 파싱 결과
              config.events 가 없어도 검사한다 (전달만 없다)
전달          핸들러 성공 (output 검증 통과) 뒤, 응답 전에 emit 순서대로 sink 를 1건씩 await. task = 분리 실행이 성공으로 끝날 때 (결과 기록 전)
버림          핸들러 예외 · output 검증 실패 · 취소 (ctx.signal abort, 반환했어도) · MRTR 입력 대기 라운드 (결과를 버리는 라운드) = 그 호출의
              이벤트를 전부 버린다. 끝난 호출의 ctx.emit (핸들러가 기다리지 않은 비동기 작업) = 버린다
대상          모든 어댑터 (mext run · 로컬 bin · HTTP · stdio · HTTP API). readOnly 명령어도 낼 수 있다
sink 실패     응답을 바꾸지 않는다. 예외 = onerror (기본 stderr "mext: events threw: …"), 다음 이벤트는 계속 전달 (감사 sink 와 같은 원칙)
재시도 · 저장 sink = 1회 전달만 (결정). 재시도 · 큐 · 영속 = sink 안에서 도입 프로젝트가 한다. MCP Events 경로의 저장 · 재시도 = §11.3 (EventStore)
              앱 데이터 변경과 이벤트 저장의 원자성 = 보장하지 않는다 (Transactional outbox = 후속, 공개 API 에 트랜잭션 핸들 없음)
참조 선언     events: [defineEvent 결과, …] (§11.3) = { [def.name]: def.payload } 와 같다. 인라인 선언과 섞지 않는다 (배열 또는 객체)
origin        명령 이벤트 (MextEvent) 에는 origin 필드가 없다 (MextEvent 를 통째로 비교하는 기존 테스트 · 엄격한 수신자 호환).
              요청 밖 이벤트 (§11.3) 만 origin: "server" 를 갖는다 (판별 = origin 유무). sink 로 자동 전달하지 않는다
sink          config.events.sink = 선택 (events.mcp 만 쓰는 경우). sink · mcp 둘 다 없으면 = 설정 오류
구분          감사 (§11.1) = 누가 무엇을 바꿨는지의 기록 (모든 호출, 실패 포함, mext 가 만든 필드)
              resourceUpdated (§12.5) = 구독 중인 MCP 클라이언트에 자원 갱신 알림 (uri 만, MCP 세션 안)
              events = 명령어가 선언한 도메인 이벤트를 외부 시스템으로 (성공한 호출만, 선언한 페이로드)
              셋은 서로 대체하지 않고 독립이다 (한 호출이 셋 다 낼 수 있다)
```

webhookSink (Standard Webhooks)

```text
형식          webhookSink({ url, secret, headers?, timeoutMs?, fetch? }) → sink. 이벤트 1건 = POST 1회
              서명 규약 = Standard Webhooks (standardwebhooks.com) (결정: 검증 라이브러리가 여러 언어에 있다)
본문          JSON.stringify(event) (MextEvent 그대로). Content-Type application/json
헤더          webhook-id = event.id · webhook-timestamp = 전송 시각 (초, 정수) ·
              webhook-signature = "v1," + base64(HMAC-SHA256(key, `${id}.${timestamp}.${body}`))
secret        "whsec_" + base64. key = base64 디코드한 바이트, 24–64 바이트. 그 외 = TypeError (생성 시)
url           https. http = 루프백 (localhost · 127.0.0.1 · [::1]) 만. 그 외 = TypeError (생성 시)
응답          2xx = 성공. 그 외 상태 · 네트워크 오류 · 시간 초과 (기본 10초) = 예외 (→ onerror). 리디렉션은 따르지 않는다 (예외)
재시도        없음 (위 재시도 · 저장)
```

### 11.3 MCP Events

MCP 클라이언트 (ChatGPT 등) 가 도메인 이벤트를 발견 (`events/list`) · 구독 (`events/subscribe`) 하고 webhook 으로 받는다. 정의 · 발행은 §11.2 와
하나이고, 어느 이벤트를 MCP 로 내보낼지 · 누가 구독 · 수신하는지 · 무엇을 밖으로 보내는지만 이 절이 정한다.
결정 근거 = Linear 문서 "MCP Events 이벤트 아키텍처 · Storage 계약 기술 검토 (v2.1)" (소유자 승인 2026-12-09, MYA-55 · MYA-56).
T1 실험 (`config.experimental.mcpEvents`) 은 이 절로 대체했다 (실험 설정 제거). 구현 완료 (실제 호스트 실측 = T9, MYA-65).

정의 (`defineEvent`, 경로 중립)

```ts
// events/todo.created.ts (위치는 관례. 스캔하지 않는다: 명령어 · config 가 import 로 참조)
import { defineEvent } from "@obov/mext"
export const todoCreated = defineEvent({
  name: "todo.created",                                   // §11.2 이름 규칙
  description: "할 일이 추가되면",                         // events/list 설명 (MCP 로 내보낼 때 필수)
  title: "할 일 추가",                                      // 선택
  payload: z.object({ id: z.string(), owner: z.string(), text: z.string() }),
  arguments: z.object({ keyword: z.string().optional() }), // 선택. 구독 인자 (→ inputSchema). 없음 = 인자 없음
  match: (args, payload) => !args.keyword || payload.text.includes(args.keyword),   // 선택. 구독 필터
  scopes: ["todos:read"],                                  // 선택. 구독권 (구독 · 갱신 때)
  canSubscribe: async (args, principal) => true,           // 선택. 구독권: 인자가 가리키는 자원에 접근할 수 있는가
  canReceive: async (payload, subscriber) => payload.owner === subscriber.id,   // 수신권 (외부로 내보내면 필수)
  external: {                                              // 선택. 외부 표현 (없음 = payload 그대로, payloadSchema = payload)
    schema: z.object({ id: z.string(), text: z.string() }),
    data: (payload, subscriber) => ({ id: payload.id, text: payload.text }),
  },
})

// commands/todos/add.ts — 이벤트 참조 = 정의 객체 (타입 = payload). 인라인 { "<이름>": 스키마 } 도 계속 된다 (§11.2)
export default defineCommand({ events: [todoCreated], async execute(input, ctx) { …; ctx.emit(todoCreated, { … }) } })   // ctx.emit("todo.created", { … }) 도 같다

// mext.config.ts — 경로별 opt-in · 정책
events: {
  sink?: (event) => …,                                     // §11.2 (이제 선택)
  store?: EventStore,                                      // 없음 = 서버 프로세스 메모리 (durable: false)
  mcp: {
    expose: [todoCreated],                                 // 필수 · 비어 있으면 안 된다. 여기 없는 이벤트 = MCP 에 없음
    callbackHosts: ["connectors.api.openai.com"],          // 필수. callback 호스트 allowlist (정확히 일치)
    ttl?: { defaultMs: 900_000, minMs: 60_000, maxMs: 86_400_000 },
    retry?: { maxAttempts: 10, maxAgeMs: 86_400_000 },
  },
}
```

```text
defineEvent      형식 오류 (이름 · payload 가 zod 아님 · 함수 자리에 함수 아님) = TypeError. 반환 = 동결 객체 (EventDef<Name, Payload, Args>)
                 경로 정책 (TTL · 재시도 · 프로필 · callback) 은 정의에 두지 않는다 (경로 추가가 정의를 바꾸지 않는다)
명령어 참조      events: [todoCreated, …] = 내부적으로 { [def.name]: def.payload } 와 같다 (manifest · ctx.emit 검사 · 타입 동일). 같은 이름 둘 = TypeError
ctx.emit(def)    정의 객체를 그대로 넘긴다: ctx.emit(todoCreated, payload) = ctx.emit("todo.created", payload) (이름 중복 입력 · 오타 없음, 페이로드 타입 = def.payload).
                 선언 판정 = 명령어 events 에 같은 이름이고 payload 스키마 객체가 같은 정의. 아니면 (이름만 같은 다른 정의 포함) TypeError (이름 형태와 같은 메시지 형식), 타입 오류
expose 검사      시작 시: expose 의 각 항목 = defineEvent 결과 · 이름 중복 없음 · description 있음 · canReceive 있음 (없으면 시작 오류)
                 명령어 events 와 이름은 같지만 다른 정의 객체 (payload 스키마 다름) = 시작 오류
```

권한 (구독권 · 수신권 · 외부 범위)

```text
구독권           events/subscribe · 갱신마다: 인증 필수 (anonymous = -32024) → scopes → canSubscribe(args, principal).
                 false = -32024 Forbidden. throw = 요청 오류 (-32603, 메시지에 원인 없음, onerror 보고). 저장 · 검증 전에 판정
수신권           전송 시도마다 (재시도 포함), 외부 전송 직전: canReceive(payload, subscriber).
                 subscriber = 구독 · 갱신 때 저장한 principal 스냅숏 (id · kind · scopes · claims). 발행자 (event.principal) 와 무관
                 true = 다음 단계 · false = cancelled(denied) · throw · 시간 초과 (5초) = 일반 전송 실패와 같은 재시도 (한도 = failed(authz_error))
외부 범위        external.data(payload, subscriber) → external.schema 검증. data throw = 재시도 (위와 같음) · schema 불일치 = failed(external_invalid)
                 events/list 의 payloadSchema = external.schema (없으면 payload)
원칙             판정이 끝나기 전에는 외부로 보내지 않는다 (fail-closed). 매칭 (match) = fanout 때 · canReceive · data = 전송 때
                 hook 오류는 시도마다 onerror · OTel 에 남긴다 (payload · secret 없음)
멀티테넌트       구독 키에 principal 이 들어가 구독은 사용자끼리 섞이지 않는다. 이벤트 → 구독 수신 판정 = canReceive
```

전달 보장 (Durable 시작점)

```text
앱 데이터 변경         mext 보장 밖. Transactional outbox 없이는 앱 데이터 변경과 이벤트 저장의 원자성을 보장하지 않는다
ctx.emit / publish     메모리 버퍼 (§11.2 버림 규칙 그대로)
persisted              store.appendEvent 성공. Durable 보장은 여기서 시작한다 (store.durable = true 일 때)
enqueued               fanout 완료 (구독마다 Delivery 1건). 중간 장애 = pendingFanouts 로 재실행
received               호스트 2xx. mext 가 아는 마지막 단계. agent 실행 · 완료는 보장 · 관측 대상이 아니다
보장하지 않음          exactly-once · 순서 · 전달 성공 · agent 실행. 수신자는 webhook-id 로 중복을 거른다
```

```text
저장 실패 (ctx.emit)   명령 결과는 바꾸지 않는다 (성공 유지: 명령을 실패시키면 호출자 재시도로 데이터가 중복 변경된다). 그 이벤트 = 유실.
                       기록: events.onerror (기본 stderr) · 감사 이벤트 eventsNotPersisted (eventId 목록, 감사 sink 가 있을 때) ·
                       OTel 명령 span 의 예외 이벤트 (mext.event.id · mext.event.name). payload 는 싣지 않는다
저장 실패 (publish)    reject (성공 = persisted). §11.3 '요청 밖 발행'
sink 와 store          서로 독립: 한쪽 실패가 다른 쪽에 영향 없음. 순서 = store 먼저, 그다음 sink
store 없음             서버 프로세스 메모리 (memoryEventStore, durable: false). 재시작 = 구독 · 미전달 이벤트 유실 (호스트 재구독으로 구독만 복구)
수집 위치              events.mcp 가 있는 프로세스의 모든 어댑터. store 가 메모리면 MCP 서버 프로세스의 호출만 의미가 있다
                       (CLI 프로세스의 메모리 store 는 전달 worker 가 없다). durable store 를 공유하면 CLI 호출의 이벤트도 서버 worker 가 보낸다
```

Fan-out 대상 (시간 범위)

```text
대상             이벤트 E (at = emit 시각) 의 Delivery = name 이 같고 createdAt ≤ E.at 이고 E.at 에 만료되지 않은 구독 (match 통과)
전송 직전 재검사  구독 존재 · 만료 안 됨 · createdAt ≤ E.at · canReceive. 하나라도 아니면 cancelled
갱신 · 재구독     만료 전 같은 키 = refreshed (createdAt 유지, 과거 이벤트 계속 대상). 만료 뒤 같은 키 = created (같은 id, createdAt 새 값 →
                 그 전 이벤트 미전달. 옛 세대의 남은 Delivery 도 전송 직전 검사로 걸러진다)
복구 중 해제      fanout 재실행 시점에 없어진 구독 = 대상 아님. 이미 만든 Delivery = 전송 직전 검사로 cancelled
한계 (문서)       E.at 과 createdAt 이 서로 다른 인스턴스 시계면 시계 오차 안에서 경계가 흐려진다 (구독과 동시에 난 이벤트는 받을 수도 안 받을 수도 있다)
                 과거 이벤트 replay · 구독 이력은 범위 밖
```

전달 (delivery worker)

```text
상태             pending (nextAt) → processing (lease) → delivered | failed | cancelled(reason). 재시도 대기 = pending + nextAt > now
                 reason = denied · expired · unsubscribed · gone (410) · authz_error · external_invalid · too_large · exhausted · rejected (4xx)
claim            pending ∧ nextAt ≤ now 또는 processing ∧ lease 만료. 유효 lease 보유자 = 1. claim = token 발급
처리 순서        구독 · 이벤트 읽기 → 재검사 (존재 · 만료 · createdAt) → canReceive → external → 본문 (256 KiB 초과 = failed(too_large)) →
                 callback 재검사 (allowlist · 공개 IP) → 서명 (그 시점 구독의 secret) → POST (10초) → settle(token)
재시도           5xx · 408 · 425 · 429 · 401 · 403 · 네트워크 · timeout · hook throw = pending (지수 backoff 1s × 2^n, 최대 10분, jitter).
                 maxAttempts (기본 10) · maxAgeMs (기본 24h, emit 기준) 중 먼저 닿으면 failed(exhausted). 401 · 403 재시도 = secret 교체
                 경쟁 대비 (SEP 호스트용으로 유지. T9: ChatGPT 는 같은 구독의 secret 을 바꾸지 않아 401 은 소진까지 실패한다). 410 = 구독 삭제 + 대기 Delivery cancelled(gone) · 413 = failed(too_large) · 그 밖 4xx = failed(rejected)
lease            leaseMs (기본 60초) ≥ hook 2개 (5초 × 2) + DNS · POST (10초) + 상태 기록 여유. 시작 시 검사 (짧으면 시작 오류)
fencing          processing 행의 모든 상태 변경 (delivered · 재시도 · failed · cancelled) = 현재 token 일치일 때만. 늦은 worker 의 settle = false (무시)
                 fencing 은 store 상태의 일관성만 지킨다. 외부 webhook 중복 전송은 막지 못한다 (lease 만료 뒤 늦은 POST 는 이미 나갔다)
알려진 중복       2xx 수신 → settle 전 장애 → lease 만료 → 같은 이벤트 재전송 (같은 eventId · OpenAI webhook-id 같음)
해제 · 철회       해제 · 410 = 구독 삭제 + pending Delivery cancelled. 해제가 store 에 기록된 뒤 시작하는 시도는 나가지 않는다.
                 그 시점에 이미 전송 단계에 들어간 시도는 나갈 수 있다 (건수 상한은 약속하지 않는다)
실행 위치         events.mcp 가 있는 MCP 서버 프로세스 (HTTP · stdio). 시작 = 서버 시작, 종료 = 진행 중 시도 마무리 후 멈춤 (lease 로 회수 가능)
                 같은 프로세스의 append (ctx.emit · publish) = worker 를 바로 깨운다. 그 밖 = 1초 주기 확인. purge = 1시간마다 (보존 7일)
처리 단위         구독끼리 병렬, 한 구독 안은 claim 순서대로 (410 · 해제 뒤의 다음 시도는 전송 직전 검사에서 멈춘다)
시간 상한         canReceive · external.data 5초 · callback 이름 해석 5초 · POST 10초. 이름 해석 실패 · 사설 IP = 재시도, allowlist 밖 = failed(rejected)
webhook-id       어댑터 규칙 (OpenAI = eventId, SEP = 메시지별, 재시도에 같은 값: msg_ + HMAC(구독 secret, Delivery id). eventId 에서 만들지 않는다)
관측 (OTel)       config.instrumentation 이 있으면 span 2종 (MYA-96). payload · secret · URL 은 싣지 않는다
                 mext.event.fanout   = mext.event.id · name · mext.fanout.candidates · targets · filtered (match 불일치 · match throw 수)
                 mext.event.delivery = mext.event.id · mext.subscription.id · mext.delivery.id · attempt (1부터) ·
                                       mext.delivery.outcome (delivered · pending (재시도 대기) · failed · cancelled) · reason ·
                                       http.response.status_code (POST 했을 때) · error (고정 원인 요약: timeout 503 등). failed = span status ERROR
                 판정 구분 = 필터 불일치 (filtered) · 수신권 차단 (cancelled/denied) · 해제 · 만료 (cancelled/unsubscribed · expired) ·
                 전송 실패 (pending + status · attempt) · 소진 (failed/exhausted) · 수신 (delivered + 2xx). 명령 실패 = 이벤트 저장 없음 (§11.2)
관측 (dev tap)   mext dev 의 이벤트 tap (§10) 으로 같은 지점의 레코드를 내보낸다 (span 설정과 무관). payload · secret · callback URL · 서명 없음
                 EventObservation = { type, at (ms), ... }
                 subscription = id · name · principalId · principalKind · createdAt · expiresAt · change (created · renewed · unsubscribed · gone)
                                생성 · 갱신 (events/subscribe 성공) · 해제 (events/unsubscribe 로 실제 삭제) · 410 삭제. 해제 · gone 은 삭제한 구독의 값
                 fanout       = eventId · name · candidates · targets · filtered (mext.event.fanout span 과 같은 시점 · 값)
                 delivery     = eventId · subscriptionId · deliveryId · attempt · outcome · reason? · status? · error? · nextAt? · settled
                                (mext.event.delivery span 과 같은 시점 · 값. pending = 재시도 예약, nextAt = 다음 시도 시각 ms)
                 해제 · 410 으로 cancelPending 이 취소한 대기 Delivery = worker 를 거치지 않으므로, 그 프로세스가 pending 으로 본 Delivery 마다
                 delivery(cancelled, reason = unsubscribed · gone, status 없음) 를 해제 시점에 낸다 (store 조회 없음).
                 fan-out 뒤 첫 시도 전 건 = attempt 0 (Delivery id 는 결정적), 시도가 시작 (claim) 된 건은 낸 뒤 정산에서 한 번만 나온다.
                 재시작 전에 예약된 대기 건 · 다른 인스턴스의 건은 알 수 없다 (관측 한계)
```

EventStore 계약 (행위 계약, 특정 DB · ORM 강제 없음)

```ts
interface EventStore {
  readonly durable: boolean
  upsertSubscription(sub: StoredSubscription, now: number): Promise<{ status: "created" | "refreshed"; createdAt: number }>
  getSubscription(id: string): Promise<StoredSubscription | undefined>
  removeSubscription(id: string): Promise<boolean>
  countSubscriptions(owner: string, now: number): Promise<number>
  findSubscriptions(name: string, at: number): Promise<StoredSubscription[]>          // createdAt ≤ at < expiresAt
  appendEvent(event: StoredEvent, now: number): Promise<"appended" | "duplicate" | "conflict">
  getEvent(id: string): Promise<StoredEvent | undefined>
  fanout(eventId: string, subscriptionIds: readonly string[], now: number): Promise<void>
  pendingFanouts(limit: number): Promise<StoredEvent[]>
  claim(limit: number, now: number, leaseMs: number): Promise<Lease[]>               // Lease = { delivery, token }
  settle(token: string, outcome: Outcome, now: number): Promise<boolean>
  cancelPending(subscriptionId: string, reason: string, now: number): Promise<void>
  purge(now: number, policy: { retentionMs: number; dedupWindowMs: number }): Promise<void>
}
```

```text
G1 구독 upsert   같은 id (= 키에서 결정) 동시 upsert → 레코드 1개. 만료 전 = refreshed (createdAt 유지), 없음 · 만료 = created (createdAt = now).
                 expiresAt · secret · principal 스냅숏 · delivery 를 한 번에 바꾼다 (부분 갱신 없음)
G2 소유권        id = hash(principal, url, name, canonical arguments). 다른 주체는 같은 id 를 만들 수 없다 (mext 가 호출자 principal 로 계산)
G3 Delivery 유일 Delivery id = (eventId, subscriptionId). 같은 쌍의 fanout 반복 = 1건
G4 복구 가능     appendEvent (fanout 미완료) → fanout (완료 표시). 중간 장애 = pendingFanouts 재실행 (G3 으로 중복 없음). 원자성 대신 복구 가능성
G5 claim         여러 인스턴스 동시 claim → 유효 lease 보유자 1
G6 fencing       settle = token 이 현재 lease 와 같을 때만 (모든 outcome). cancelPending = pending 과 lease 만료 processing 만 바꾼다
G7 종료          maxAttempts · maxAgeMs 로 끝난다 (worker 가 판정, store 는 outcome 기록)
G8 정리          구독 만료 (TTL) · Delivery 종결 · 이벤트 보존 (retentionMs, 기본 7일) · dedupWindow 는 서로 다른 시계.
                 purge = 만료 구독 · 종결 Delivery (retention 뒤) · 살아 있는 Delivery 가 없는 이벤트 본문 (retention 뒤)
G9 secret        저장은 하되 mext 는 로그 · 오류 · 감사에 싣지 않는다. 서명 = 전송 시점 구독의 secret (Delivery 에 복사하지 않는다).
                 저장 시 암호화 = 어댑터 책임 (가이드)
G10 동시성       durable: true = G1 · G3 · G5 · G6 · G11 이 여러 프로세스에서 성립 (conformance durable 시나리오 통과)
G11 이벤트 멱등  eventId 유일 (store 전체 범위, 테넌트 구분 없음). 같은 id · 같은 내용 (hash = sha256(canonical(name, payload))) = duplicate
                 (아무것도 만들지 않음) · 같은 id · 다른 내용 = conflict (아무것도 만들지 않음). 본문 purge 뒤에도 (id, hash) 를
                 dedupWindowMs (기본 = 7일, ≥ maxAgeMs) 동안 유지. 그 뒤 같은 id = 새 이벤트 (호스트가 webhook-id 로 거를 수 있어 재사용 금지 권장)
G12 lease 길이   위 '전달 lease'. worker 가 보장 (store 는 받은 leaseMs 를 그대로 쓴다)
검증 캐시        callback 검증 (principal, url) 캐시 = MextState.store (키 mext:events:verified:<hash>, TTL). state 없음 = 프로세스 메모리
MextState 관계   EventStore 는 MextStore 와 별도 인터페이스 (MextStore 에 CAS · 범위 조회가 없다, §12.1). 같은 DB 공유 = 자유. 기존 state 사용자 변경 없음
```

Conformance (`@obov/mext/testing`)

```text
eventStoreConformance(createStore, { durable?: boolean }) → { name, run(): Promise<void> }[]  (실행기 무관: 각 run 이 실패 시 throw)
createStore(name?)  같은 name = 같은 저장소를 가리키는 새 인스턴스 (재시작 · 다중 인스턴스 흉내). memory 는 name 무시 (durable 시나리오 생략)
시나리오          G1 동시 upsert · 만료 뒤 created · refreshed createdAt 유지 / G2 격리 / G3 · G4 fanout 일부 후 재실행 / G5 동시 claim /
                 G6 lease 만료 뒤 이전 token 의 모든 outcome 거부 · cancelPending 이 유효 lease 를 건드리지 않음 / G8 · G11 purge 뒤 dedupWindow 안
                 duplicate · conflict · 창 뒤 appended / findSubscriptions 시간 범위 / durable: 새 인스턴스에서 구독 · 미완료 fanout · pending 복구,
                 두 인스턴스 동시 claim · upsert
memoryEventStore()  durable: false. 단일 프로세스 시나리오 통과
SQLite 참조 구현    tests 전용 (공식 패키지 아님). durable 시나리오 통과로 계약이 영속 구현에서 성립함을 보인다
```

요청 밖 발행 (MYA-63, T8)

```text
MextEvent        변경 없음 (origin 필드를 더하지 않는다: 런타임 필드 추가 = 이벤트를 통째로 비교하는 기존 테스트 · 엄격한 sink 수신자가 깨진다)
요청 밖 이벤트    별도 타입 (origin: "server" · source · id · name · payload · at · principal? · traceId?). 기존 sink 로 자동 전달하지 않는다
                 (opt-in 형태 = T8 에서). principal = 발행 기록일 뿐 수신 권한과 무관
publish          publish(def, payload, { source, principal?, id? }) → { id, status: "appended" | "duplicate" }. 저장 실패 · conflict = reject.
                 id 를 넘기면 재시도해도 1건 (G11). id 생략 = evt_<uuid>, 상한 200자. payload = def.payload 통과 값 (불일치 = TypeError)
핸들             createPublisher(store) → publish (@obov/mext). store = config.events.store 와 같은 EventStore (서버 worker 가 읽는 것).
                 config 에 묶인 별도 핸들은 두지 않는다 (API 최소). 요청 밖 발행 = events.store 를 명시한다 (메모리면 memoryEventStore() 를 직접 만들어 둘 다에 넘긴다)
저장 형태        StoredEvent.meta = { origin: "server", source, principal? }. hash = sha256(canonical([name, payload])).
                 fan-out · 전달 = 전달 worker (명령 이벤트와 같은 경로)
```

프로토콜 (어댑터 안. 정의 · 발행 · 권한 코드는 규격을 모른다)

기준 규격 두 개 (2026-12-08 확인. SEP 저장소 a96103e = 이벤트 title 추가까지)

```text
항목              OpenAI MCP Events (ChatGPT)                     SEP-3415 (io.modelcontextprotocol/events, Beta)
광고              capabilities.events = {} (initialize · discover) capabilities.extensions["io.modelcontextprotocol/events"] = { listChanged? }
프로토콜          2025 initialize (Streamable HTTP) · 2026-07-28    2026-07-28 이상만 (클라이언트 요청별 선언 가능)
전달 방식         webhook 만                                       poll · push · webhook (이벤트별 부분집합)
webhook-id        = eventId                                        메시지별 무작위 (eventId 에서 만들면 안 된다, 재시도에 같은 값)
callback 실패     -32015 CallbackEndpointError                     -32027 CallbackEndpointError
없는 구독 해제    {} (멱등)                                        -32023 NotFound (data.kind "subscription")
제어 본문         verification 만 (gap · terminated 미지원)         verification · gap · terminated
인증              "도구와 같은 인증된 엔드포인트" (방식 미정)       webhook = 인증된 principal 필수 (없으면 -32024 Forbidden)
공통              events/list (name · title? · description · delivery · inputSchema · payloadSchema · nextCursor)
                  events/subscribe { name, arguments, delivery { mode "webhook", url, secret }, cursor, ttlMs } →
                    { id, refreshBefore, cursor, truncated, deliveryStatus? }. id = (principal, url, name, arguments) 결정적,
                    arguments = canonical JSON 비교, 같은 키 = 갱신 (secret 교체 · TTL 재부여). ttlMs 생략 = 서버 기본, null = 무기한 요청
                  events/unsubscribe { name, arguments, delivery { mode?, url } } → {}
                  envelope { eventId, name, timestamp, data, cursor }. 서명 = Standard Webhooks v1 (webhookSink 와 같다) + X-MCP-Subscription-Id
                  secret = whsec_ + base64 24–64 바이트 (클라이언트가 만든다). 본문 ≤ 256 KiB. 410 · 413 = 재시도 금지
                  callback = https · 사설 IP 차단 (전달 시점에도) · 리디렉션 금지 · 시작 전 의도 확인 (challenge 응답 { challenge })
                  replay 없는 이벤트 = cursor null
```

```text
SDK               @modelcontextprotocol/server 2.4.0 에 events 없음 → mext 가 events/* 를 직접 등록 (tasks 확장과 같은 방식)
adapter 경계      규격 차이 = 응답 프로필 하나로 모은다. 프로필 = 요청이 io.modelcontextprotocol/events 를 선언했으면 sep, 아니면 openai.
                  구독이 만든 프로필을 기억하고 전달 (webhook-id) 에 쓴다. 광고는 두 위치 모두 (capabilities.events · extensions)
```

```text
구독              인증 필수: anonymous = Forbidden (-32024). scopes 부족 = Forbidden. 없는 이름 = -32023 (data.kind "event")
                  arguments = 스키마 불일치 · delivery.mode ≠ webhook · url (https 아님 · 자격 증명 · fragment · allowlist 밖 · 사설 IP) ·
                  secret 형식 = -32602. 주체별 구독 상한 100 = -32025 (data.limit "subscriptions")
검증              (principal, url) 마다 처음 1회 verification 본문 POST → 2xx + 같은 challenge (상수 시간 비교) 일 때만 활성. 결과 캐시 = MextState ·
                  TTL 한정. 실패 = CallbackEndpointError (프로필별 코드) data.reason = challenge_failed · timeout · connection_refused · tls_error ·
                  http_4xx · http_5xx. 응답 본문 · 헤더는 오류에 싣지 않는다
TTL               refreshBefore = min(max(ttlMs, minMs), maxMs) 뒤. 생략 = defaultMs. null (무기한) = maxMs 로 부여 (무기한 미지원)
전달              위 '전달 (delivery worker)'. envelope data = external 결과 (없으면 payload) · eventId = event.id · timestamp = event.at · cursor = null
비밀값            secret · Authorization 은 로그 · 오류 · 감사에 싣지 않는다
고정 연결         (T6, MYA-62) 구독 검증 · 전달 POST = 검사한 주소로만 연결 (검사 뒤 이름 해석을 다시 하지 않는다: DNS rebinding 방지).
                  해석 결과 중 하나라도 사설 = 거부, 연결 = 첫 주소. TLS 인증서 검증 · SNI · Host = 원래 호스트 이름. 응답 본문 읽기 64 KiB 상한
제외              poll · push · gap · terminated · list_changed · replay
```

ChatGPT 실측 (T1-C, 2026-12-09. Work · dots, 커넥터 No authentication + 단일 실험 주체):

```text
인증 선택지        OAuth · No authentication · OAuth or no authentication. 정적 bearer 없음 → 주체별 구독 = OAuth 필요
발견              연결 시 server/discover → tools/list → events/list. 요청 헤더 MCP-Protocol-Version 2026-07-28 · Mcp-Method · Mcp-Name
프로필            OpenAI (clientCapabilities 에 io.modelcontextprotocol/events 없음). callback 호스트 = connectors.api.openai.com
구독 = Task       "<이벤트> 이면 알려줘" → ChatGPT Task (트리거 = 커넥터, 이벤트 = 이름, arguments 는 UI 에 숨김). 결과 = 원래 대화에 붙는다
                  Work · dots 각각 별개 구독 (callback url 다름) → 이벤트 1건 = 구독마다 1회
구독 요청          delivery { mode, url, secret } · ttlMs 생략 (서버 기본). secret = 50자 (whsec_ + 32바이트)
검증 · 전달        challenge 통과 · Standard Webhooks 서명 · envelope 수용. 서버 arguments 필터로 불일치 이벤트 미전달
갱신              refreshBefore 약 40초 전 (TTL 3분 기준 약 78%) 같은 키로 events/subscribe 재호출 (백그라운드). 중복 전달 없음
수명주기          Task 일시 중지 · 삭제 → 즉시 events/unsubscribe. 재개 → 즉시 events/subscribe. 삭제 뒤 갱신 없음
실패 처리          subscribe 오류 → 같은 url 로 events/unsubscribe (정리) 후 재시도 1회, 사용자에게 "등록 서비스 오류"
```

ChatGPT 실측 (T9 단일 주체, 2026-12-09. Work, 커넥터 No authentication, todo-app 에 SQLite 참조 store 를 임시로 연결, TTL 3분):

```text
정식 구현 회귀    구독 → 저장 → fanout → 전달 (2xx) → agent 실행 (원래 대화에 결과). 요청 밖 발행 (다른 프로세스의 publish) 도 같다
갱신              만료 약 35초 전 같은 키로 재구독. secret · callback url 같음, createdAt 유지 (refreshed)
재시작 복구       구독 = durable store 에 남아 재구독 없이 계속. 서버 중단 중 발행된 이벤트 = 재시작 직후 fanout · 전달
장애 (서버 다운)  갱신 실패 → 2회씩 재시도, 간격 약 2배 (34초 · 63초 · 124초 · 244초 …). 만료 뒤 복구되면 같은 키로 재구독 (created, 같은 secret · url).
                  만료 중 이벤트 = 대상 없음 (설계대로 미전달)
중복              같은 webhook-id 재전송 = 200, agent 는 1번만 실행 (호스트가 webhook-id 로 거른다)
callback 응답     서명 불일치 · 오래된 timestamp = 401 "Invalid MCP webhook signature or body". x-mcp-subscription-id 없음 = 400.
                  Task 일시 중지 (unsubscribe 뒤) = 200 이지만 agent 미실행. 재개 = 새 callback url · 새 secret (새 구독 id) 으로 subscribe,
                  옛 url = 404. 410 은 관측되지 않음 (해제는 호스트가 events/unsubscribe 로 알린다)
secret 교체       갱신 · 장애 뒤 재구독 = 교체 없음. 교체 = 일시 중지 → 재개 (새 url · secret). mext 처리 = 새 구독 (기존 구독은 unsubscribe 로 삭제)
Cloudflare        callback 앞단이 일부 User-Agent 를 1010 으로 막는다 (Python urllib). mext (node http, UA 없음) 는 통과
```

ChatGPT 실측 (T9 OAuth 2명, 2026-12-09. Work, 커넥터 2개 = 같은 URL · OAuth, 실측 전용 인가 서버 (examples/11-todo-app/oauth-dev.ts,
access 300초 · refresh 회전), 메모리 store, TTL 3분, 관측 = mext.event.* span):

```text
연결              PRM → 인가 서버 메타 → 동적 등록 → authorize (PKCE) → token. 승인 직후 1회 refresh 뒤 server/discover · tools/list · events/list
격리              alice 의 todo.created = alice 구독 delivered (200) · bob 구독 cancelled (denied). bob 쪽도 반대로 같다 (canReceive = owner)
토큰 갱신         재구독 (만료 약 35초 전) 직전마다 refresh_token 으로 새 access token → 새 토큰으로 events/subscribe. 같은 구독 id (결정적 키)
권한 철회         인가 서버가 bob refresh 폐기 → 다음 갱신 refresh 거부 → bob 재구독 없음 → 구독 만료 (최대 TTL) 뒤 bob 이벤트 = 대상 없음.
                  철회부터 전달 중단까지 상한 = 남은 구독 TTL (access token 은 무상태라 철회와 무관하게 만료까지 유효). ChatGPT 화면은 Task 를
                  "항상 켜기" 로 그대로 둔다 (철회 표시 없음)
해제              Task 삭제 = token refresh → events/unsubscribe. 토큰을 못 얻는 주체 (bob) 는 unsubscribe 없이 끝 (구독은 TTL 로 만료)
agent 실행        OAuth 커넥터의 Task 는 2xx 전달 뒤에도 실행 기록 없음 (10분 이상 관찰, 대화 · Task 화면 모두). 인증 없는 커넥터는 실행됐다.
                  호스트 동작 (mext 관측 밖, '전달 보장' 의 2xx ≠ agent 실행). 원인 미확인
```

미결 (T9): OAuth 커넥터 Task 의 agent 미실행 (ChatGPT 쪽, 재현 · 문의 대상). mext 쪽 격리 · 갱신 · 철회 동작은 확인됨

호스트 · 인증 방식별 판정 (Implemented · Spec Verified · Host Verified) = specs/apps.md §11.1 지원표 (행 5 ~ 9 = MCP Events).

## 12. 상태 · MCP 확장 기능

기준: MCP 2026-07-28 의 Active 기능 전부. Deprecated (Roots · Sampling · Logging) 는 제외 (§6).

```text
기능                        필요 조건                                  조건 없음
tools · MRTR (form · url)   없음. 다중 인스턴스 = secret 공유          -
resources · prompts         resources/ · prompts/ 파일                capability 미선언
completion                  complete 를 가진 프롬프트 · 자원 템플릿     capability 미선언
outputSchema                tools: "command" + output                 미선언
subscriptions/listen        없음                                      -
  resourceSubscriptions     state + subscribe: true 자원              ack 에서 제외
tasks 확장                  state.store + task 명령어                 동기 실행 (progress keepalive)
MCP Apps (ui 확장)          ui 명령어 (specs/apps.md)                 미선언 · UI 자원 없음
```

resources · prompts · completion · routes = MCP · HTTP 전용. CLI 에는 노출하지 않는다.

### 12.1 상태 (State)

```text
기본       stateless. 서버 메모리 · 저장소 없이 어느 인스턴스든 같은 요청에 같은 응답
           다중 인스턴스 · 재시작 = secret 공유만 필요
stateful   mext.config.ts 의 state 에 도입 프로젝트가 만든 store · bus 를 주입
           mext 는 인터페이스와 memoryState() (단일 프로세스용) 만 제공. Redis · DB 어댑터는 도입 프로젝트가 구현
           mext 는 저장소 패키지에 의존하지 않는다
```

```ts
// mext.config.ts
secret: process.env.APP_SECRET,               // 선택. 32바이트 이상
state: memoryState(),                         // 단일 프로세스 (dev · stdio · 인스턴스 1개)
state: { store: redisStore, bus: redisBus },  // 다중 인스턴스 (도입 프로젝트 구현)
```

```ts
interface MextStore {
  get(key: string): Promise<string | undefined>
  set(key: string, value: string, options: { ttlMs: number }): Promise<void>   // ttlMs 후 만료
  delete(key: string): Promise<void>
  take?(key: string): Promise<string | undefined>   // 선택. 원자적 get + delete (Redis GETDEL). URL 승인 (§4) 에 필수
}

interface MextBus {   // 선택
  publish(channel: string, message: string): Promise<void>
  subscribe(channel: string, onMessage: (message: string) => void): Promise<() => Promise<void>>   // 반환 = 해제
}
```

```text
secret      config.secret > MEXT_SECRET 환경변수 > 프로세스별 임의 키. 용도 = MRTR requestState 서명
            mext start (HTTP) 에서 임의 키 = 시작 시 stderr 경고 1줄 (다중 인스턴스 · 재시작 시 2번째 이후 ask 재시도 실패)
값          문자열. mext 가 JSON 직렬화. 키 접두 "mext:" (도입 프로젝트 키와 분리)
동시성      키마다 writer 하나 (task 상태 = 실행 프로세스, 답 · 취소 = 요청을 받은 프로세스). compare-and-set 불필요
take        선택. URL 승인 (§4) 의 grant 소비 = 같은 키를 여러 호출이 노린다 → 원자적 get + delete 가 필요. memoryState() 는 구현
            approval.surfaces 에 "url" 이 있는데 take 없음 = 설정 오류
bus 없음    인스턴스 간 즉시 전달 대신 store 폴링 (1초). resourceSubscriptions = 같은 프로세스 스트림만
Workers     isolate 간 공유 = 외부 store (Durable Objects 등, 도입 프로젝트 구현). Tasks = get · set · delete 로 충분,
            URL 승인 = 원자적 take 추가 필수. 바인딩 · 검증 범위 = §10.1
검증        state 형식 (store 의 get · set · delete, bus 의 publish · subscribe 함수) = 설정 로드 시 검사, 틀리면 설정 오류
store 예외  그 요청 실패 (JSON-RPC -32603) + stderr 1줄
```

### 12.2 명령어별 도구 (outputSchema)

`tools: "command"` = 명령어 1개 = 도구 1개.

```text
도구 이름      명령어 ID (users.get). 별칭은 도구가 아님
inputSchema    input 의 JSON Schema 2020-12
outputSchema   output 이 있을 때. structuredContent = output 으로 파싱한 값 (스키마 밖 키 제거 · transform 적용)
annotations    title · readOnlyHint · destructiveHint 를 명령어별로 (dispatcher 와 같은 계산)
title          도구 title · annotations.title = 명령어 title, 없으면 명령어 ID (§4)
icons          명령어 icons 가 있을 때만 도구 icons (Tool.icons, 2025-11-25 · 2026-07-28 같은 위치). 상대 경로 = 인라인 data: URI
help           도구 없음. tools/list 가 목록 · 스키마 · 설명
x-mcp-header   없음 (도구 이름이 Mcp-Name 으로 전달)
_meta          도구별 _meta["dev.mext/command"] = 별칭 · positional · 안전성 · scopes · examples (CLI 원격의 별칭 · positional 용)
output 검증    output 이 있으면 모든 어댑터 · 노출 방식에서 반환값 safeParse. 실패 = EXECUTION_ERROR (onCommandError 보고)
               오류 결과 (isError) 는 검증하지 않는다
CLI 원격       도구 이름 = 명령어 ID 로 호출. help · 플래그 파싱 = 번들 manifest 또는 tools/list
manifest       tools (노출 방식) 기록. server/discover _meta["dev.mext/tools"] 로 전달
```

별도 도구 (hybrid). `tool: "standalone"` 명령어는 execute · split 노출에서도 자기 도구를 가진다.
목적 = 클라이언트의 도구별 허용 · 거부 (Claude Code permissions 등) 를 그 명령어에 쓸 수 있게. 권한 판정은 서버가 노출 방식과 무관하게 같다 (§4).

```ts
// commands/projects/delete.ts
export default defineCommand({
  description: "Delete a project",
  input: z.object({ id: z.string() }),
  destructive: true,
  tool: "standalone",
  async execute({ id }, ctx) { /* … */ },
})
```

```text
값             "standalone" 만. 그 외 = defineCommand TypeError. 없음 = 지금 동작 (dispatcher 경로)
도구           위 명령어별 도구와 같은 계산: 이름 = 명령어 ID, inputSchema · outputSchema · annotations · title · icons · _meta["dev.mext/command"]
목록 순서      dispatcher (execute · query, mutate) 뒤에 명령어 ID 순. ui 명령어의 더한 도구 (specs/apps.md §5) 와 같은 줄에 ID 순
dispatcher     execute · query · mutate 로 그 명령어 (ID · 별칭) 를 부르면 UNKNOWN_COMMAND. 본문 = { command (정식 ID), suggested: [], usage: "help <id>", tool: "<id>" },
               message = 'Command "<id>" is a separate tool. Call the "<id>" tool directly.'. 감사 이벤트 없음 (UNKNOWN_COMMAND 와 같다)
               dispatcher 도구 설명의 명령어 목록에서 빠진다. execute 의 annotations (readOnlyHint · destructiveHint) 계산에서도 빠진다
               split: readOnly 명령어도 query 에서 빠진다
help           목록 · 대상 모두 있다 (dispatcher help 로 스키마를 볼 수 있다). 명령어 요약 · 상세의 tool = 명령어 ID,
               사람용 텍스트 = "(separate tool)" · "Tool: <id> (separate tool)"
manifest       명령어 standalone: true (help · 도구 _meta["dev.mext/command"] · 고객 CLI 내장 manifest 같은 값). 없음 = 별도 도구 아님
manifestHash   standalone: true 명령어만 값이 바뀐다 (입력에 포함, 호출 도구가 바뀌므로). 그 외 명령어는 같은 값
ui 명령어      별도 도구 하나 (_meta.ui 포함). 더한 도구를 따로 만들지 않는다. MCP Apps 미지원 클라이언트 = 도구는 남기고 _meta.ui 만 뺀다
               화면 전용 (visibility 에 model 없음) = 지금처럼 미지원 클라이언트 목록에서 뺀다
expose         숨긴 표면 = 별도 도구도 목록에 없음. 이름으로 부르면 등록되지 않은 도구 (SDK 오류)
감사           HTTP 의 숨긴 별도 도구 호출 = includeHidden 기록 (tools: "command" 와 같은 지점, §11.1). stdio = 기록 없음 (같은 제약)
원격 CLI       help · 내장 manifest 의 standalone: true = 명령어 ID 도구로 호출 (인자 = input). 그 외 = dispatcher 그대로
타입 client    split = help 의 standalone, execute = dispatcher 의 UNKNOWN_COMMAND details.tool 을 배워 그 도구로 1회 다시 부르고 이후 바로 그 도구
               (execute 의 호출당 요청 1회 유지, specs/client.md §2.2)
command 노출   효과 없음 (모든 명령어가 이미 도구). manifest 의 standalone 표시는 그대로 싣는다
```

### 12.3 Resources · Prompts · Completion

파일 규칙

```text
resources/**/*.ts   파일 하나 = 자원 하나 (defineResource). 식별자 = uri. 폴더 = 정리용
prompts/**/*.ts     파일 하나 = 프롬프트 하나 (definePrompt). 이름 = 점 구분 경로 (prompts/github/review.ts → github.review)
공통               private · 제외 · kebab-case 세그먼트 · 최상위 부수효과 금지 = §3 과 같음
폴더 설정          resourcesDir · promptsDir. 기본 "resources" · "prompts". 폴더 없음 = 기능 없음
중복               같은 uri · 같은 템플릿 · 같은 프롬프트 이름 = 빌드 오류
```

```ts
// resources/users/profile.ts
import { defineResource } from "@obov/mext"

export default defineResource({
  uri: "users://{id}/profile",          // 고정 URI 또는 RFC 6570 level 1 템플릿 ({var})
  title: "User profile",                // 선택
  description: "User profile as JSON",
  mimeType: "application/json",         // 선택
  scopes: ["users:read"],               // 선택. 명령어 scopes 와 같은 검사
  subscribe: true,                      // 선택. resourceSubscriptions 대상 (§12.5)
  list: async (ctx) => [{ uri: "users://usr_1/profile", name: "usr_1" }],   // 선택. 템플릿의 구체 URI → resources/list
  complete: { id: async (value, ctx) => ["usr_1", "usr_2"] },               // 선택. completion/complete
  async read({ id }, ctx) {
    return ctx.app.db.users.findById(id)
  },
})
```

```ts
// prompts/github/review.ts → github.review
import { z } from "zod"
import { definePrompt } from "@obov/mext"

export default definePrompt({
  title: "Review PR",                   // 선택
  description: "Review a pull request",
  args: z.object({ pr: z.string().describe("PR number"), focus: z.string().optional() }),   // 문자열 필드만
  complete: { pr: async (value, ctx) => ["101", "102"] },   // 선택
  scopes: ["repo:read"],                // 선택
  async render({ pr, focus }, ctx) {
    return `Review PR #${pr}${focus ? ` focusing on ${focus}` : ""}`
  },
})
```

```text
ctx                 principal · signal · app (ask · progress 없음). complete 의 ctx 는 + arguments (이미 정한 다른 인자)
read 반환           string = text · Uint8Array = blob (base64) · 그 외 = JSON text (mimeType 기본 application/json)
resources/list      고정 URI 자원 + list 결과. 정렬 = uri. scopes 없는 자원 제외
templates/list      템플릿 자원. 정렬 = uriTemplate
read 매칭           고정 URI 우선, 다음 템플릿 (리터럴 문자 수가 많은 순, 같으면 파일 경로 순). 변수 = 비어 있지 않은 "/" 없는 문자열
render 반환         string = user 메시지 1개 · PromptMessage[] = 그대로
prompts/get 인자    args safeParse. 실패 = -32602 + data INVALID_ARGUMENT 본문
prompt arguments    args 의 필드 → name · description (.describe) · required. 문자열 아닌 필드 = 빌드 오류
completion          ref/prompt = args 키, ref/resource = 템플릿 변수. 결과 앞 100개 + total · hasMore. 없는 키 = 빈 결과
오류                없는 자원 · 프롬프트 = -32602. scopes 부족 = -32001 + data PERMISSION_DENIED 본문
                    핸들러 예외 = -32603 (MextError · CommandError = -32000 + data 본문). onCommandError 보고 규칙 = §11
캐시               prompts/list = tools/list 와 같은 ttlMs · cacheScope
                    resources/list · templates/list = tools/list 와 같은 ttlMs · cacheScope private (scopes 별 결과)
                    resources/read = ttlMs 0 · cacheScope private
capability          resources { subscribe (12.5 조건), listChanged: false } · prompts { listChanged: false } · completions
manifestHash        자원 uri · 프롬프트 이름 · 스키마 포함
transport           HTTP · stdio 모두. Mcp-Name = uri · 프롬프트 이름 (§6 헤더 검증)
관측                span = mext.resource <uri 템플릿> · mext.prompt <이름>
```

Skill (`skills/`) 과 Prompt 는 별개. Skill = 에이전트 작업 지침 파일, Prompt = 고객이 MCP 클라이언트에서 고르는 템플릿.

### 12.4 URL 모드 elicitation · Routes

`ctx.ask({ kind: "url", message, url })` → `Promise<boolean>`.

```text
용도          제3자 인가 (OAuth) · API 키 · 결제처럼 MCP 클라이언트를 거치면 안 되는 입력
              mext 앱 자체 로그인은 대상 아님 (MCP authorization = login, §5). MCP 사양 MUST NOT
MCP           elicitation/create mode url. 요청 clientCapabilities.elicitation.url 미선언 = INPUT_UNAVAILABLE
반환          accept = true (URL 열기에 동의. 완료 의미 아님) · decline · cancel = false
완료 확인     결과는 핸들러가 직접 확인 (도입 프로젝트 저장소). MRTR 은 라운드마다 재실행하므로
              "저장소 조회 → 없으면 ask → 다시 조회" 순서로 쓴다
url           http(s) 절대 URL. 아니면 TypeError (핸들러 버그 = EXECUTION_ERROR)
CLI           TTY = message · 전체 URL 출력 → 확인 [Y/n] → 브라우저 열기 (login 과 같은 판정, §5) → Enter 대기 → true
              TTY 없음 · --json = INPUT_UNAVAILABLE (details.url). --yes 는 적용하지 않는다
```

```ts
const token = await ctx.app.tokens.get(ctx.principal.id, "github")
if (!token) {
  await ctx.ask({ kind: "url", message: "Connect GitHub", url: `${ctx.publicUrl}connect/github` })   // ctx.publicUrl = 실효 공개 URL (끝 "/"). stdio · 로컬 CLI 는 undefined 일 수 있다
  if (!(await ctx.app.tokens.get(ctx.principal.id, "github"))) throw new CommandError("NOT_CONNECTED", "GitHub not connected")
}
```

Routes = MCP 엔드포인트 밖 HTTP 경로. URL 모드의 연결 페이지 · OAuth callback · 웹훅용.

```text
routes/**/*.ts   파일 경로 = URL 경로. routes/connect/github.ts → /connect/github. index.ts = 폴더 경로
                 [name] 세그먼트 = 동적 (ctx.params.name). 그 외 = §3 의 private · 제외 · kebab-case
.well-known      routes/ 루트 바로 아래 `.well-known` 폴더 (이름 정확히 이것) 하나만 `.` 접두 private 규칙에서 빠진다. 파일 경로 = URL 경로 그대로
                 routes/.well-known/oauth-authorization-server.ts → /.well-known/oauth-authorization-server (인가 서버 메타데이터 · openid-configuration 등)
                 그 안쪽 = 위와 같은 규칙 (kebab-case · [name] · index.ts · 제외 접미사 · `_` 접두 private). 하위 폴더의 `.` 접두 (routes/api/.well-known/) · 그 외 `.` 접두 = 계속 private
                 kebab-case 밖 이름 (security.txt) = 지원하지 않는다. 처리 = 다른 route 와 같음 (Host · export auth · origin · maxBodyBytes · 설정 routes 기본값)
export           GET · POST · PUT · PATCH · DELETE 함수 = (request: Request, ctx) => Response | Promise<Response>
                 export 없는 메서드 = 405. HEAD = GET 의 본문 제거
ctx              params · app · signal · resourceUpdated(uri) · publicUrl (URL, 실효 공개 URL. 접근마다 새 URL, href 끝 "/". request.url 은 바뀌지 않는다) · principal (export auth 가 있을 때만, 없으면 undefined)
                 approvals (URL 승인 API, §4. approval.url + state 가 있을 때만, 없으면 undefined)
인증             기본 = mext 가 하지 않음. 브라우저 세션 · 웹훅 서명 · URL 모드 사용자 일치 확인 (MCP 사양 MUST) = 도입 프로젝트
                 route 모듈의 export auth 로 설정 auth (§4) 를 재사용한다 (route 단위 선택)
                   export const auth = true          설정 auth 로 주체 생성. UNAUTHENTICATED · anonymous 주체 = 401. ctx.principal = 그 주체
                   export const auth = "optional"    설정 auth 로 주체 생성. UNAUTHENTICATED = 401, anonymous 허용. 설정 auth 없음 = ANONYMOUS
                 auth 인자     /mcp 와 같은 req (authorization · headers · surface "mcp" · client 없음) + route { method, path } (path = 파일 패턴)
                 설정 auth 없음 + auth = true = 모든 요청 401 + 경고 1회 (route 마다. onerror = mext dev · start 의 stderr)
                 401 본문      { "error": { code: "UNAUTHENTICATED", message, reason } } + WWW-Authenticate (/mcp 와 같은 값. oauth 가 있으면 resource_metadata)
                 auth 예외 · principal 형식 오류 = 500 + onerror (/mcp 와 같음). scopes · actor 판정 = 핸들러 (ctx.principal)
Origin           기본 = 검사 없음. export const origin = true = /mcp 와 같은 규칙 (server.allowedOrigins, §6 보안)
                 밖 = 403 { "error": { code: "REQUEST_REJECTED", message, reason: "origin" } }. Origin 헤더 없는 요청 = 통과
본문 상한        기본 = 없음 (핸들러가 request 본문을 직접 읽는다. server.maxBodyBytes 는 POST /mcp 만)
                 export const maxBodyBytes = <바이트> (양의 정수) · true (= server.maxBodyBytes, 기본 4 MiB) · false (= 상한 없음)
                 Content-Length 가 넘으면 핸들러 실행 전 413, 스트림 본문이 넘으면 본문 읽기가 실패하고 응답 = 413 (핸들러 반환값 무시)
                 413 본문 = { "error": { code: "REQUEST_REJECTED", message, reason: "too_large", limit } }
순서             Host (server.allowedHosts, §6 보안. 모든 route) → 경로 일치 → 405 (manifest 의 메서드) → 모듈 import → Origin → 본문 상한 → auth → 핸들러
export 검사      auth = true · false · "optional", origin = boolean, maxBodyBytes = 양의 정수 · boolean. 그 외 값 = 빌드 오류 INVALID_ROUTE (mext dev = 로드 오류)
설정 기본값      mext.config.ts routes: { auth?, origin?, maxBodyBytes? } = 모든 route 의 기본값. 값 형식 = 위 export 와 같음 (그 외 = 설정 오류)
                 route 모듈의 export 가 있으면 그 값 (false 포함) 이 이긴다. 예: routes: { auth: true, origin: true } + 웹훅 route 만 export const auth = false
                 설정 없음 = 지금 동작 (export 를 빠뜨린 route = 인증 · Origin 검사 · 본문 상한 없음)
                 위 인증 · Origin · 본문 상한의 "기본" = 이 설정이 없을 때
표시             mext build: 출력 Route 표에 Auth · Origin · Body 열, manifest routes[] 에 적용 값 auth (true · "optional" · false) · origin (boolean) ·
                 maxBodyBytes (바이트 수 · false. true = server.maxBodyBytes 값). 참고용 (실행은 모듈 export + 설정으로 판정, manifestHash 무관)
충돌             mext 예약 경로 = 빌드 오류 ROUTE_CONFLICT (mext dev = 로드 오류). 메시지에 충돌 대상과 해결 안내
                 예약: MCP 엔드포인트 /mcp · /.well-known/oauth-protected-resource* (/mcp 삽입형 포함. oauth 설정 여부와 무관) · /.well-known/mext (meta 설정 여부와 무관)
                 + oauth.authorizationServerMetadata 가 있을 때만 그 응답 경로 (/.well-known/oauth-authorization-server + issuer 경로, §6 OAuth). 설정 없음 = route 가 그대로 응답
                 설정 + 같은 경로 route = 오류 (메시지: 설정 또는 route 중 하나만). 검사 = mext build · dev · serve 의 route 로드 (start = 빌드 결과)
                 동적 route (routes/.well-known/[name].ts) 가 예약 경로를 덮으면 같은 오류. 그 외 같은 경로 (index.ts · [이름만 다른 세그먼트]) = DUPLICATE_ROUTE
                 요청 처리 순서 = mext 소유 경로 (보호 자원 메타 · /.well-known/mext) 먼저, 그다음 routes. 예약 목록 = 코드 한 곳 (mcp/constants.ts RESERVED_ROUTE_PATHS)
호환성           routes/well-known/ (점 없음) = 기존 그대로 /well-known/… (일반 폴더). routes/.well-known/ 은 이제 route 가 된다 (이전에는 무시됐다)
적용             HTTP (dev · start · server.js · handler.js). stdio · CLI 없음
폴더 설정         routesDir. 기본 "routes"
예외             = 500 + stderr. onCommandError 미보고
```

```ts
// routes/reports/[id].ts — 설정 auth 를 거친 요청만
export const auth = true
export const origin = true

export async function GET(request: Request, ctx: RouteContext) {
  if (!ctx.principal!.scopes.includes("reports:read")) return new Response("forbidden", { status: 403 })
  return Response.json(await ctx.app.reports.get(ctx.params.id))
}
```

### 12.5 subscriptions/listen

```text
요청            subscriptions/listen. HTTP = 응답 SSE 스트림 유지 (15초마다 keepalive 주석 ":"). stdio = 같은 채널
ack             첫 메시지 notifications/subscriptions/acknowledged. notifications = 아래 조건을 통과한 부분만
listChanged     toolsListChanged · promptsListChanged · resourcesListChanged = ack 에서 제외 (목록은 빌드 시 고정)
resourceSubscriptions
                ack 포함 조건 = state 설정 + URI 가 subscribe: true 자원 (고정 · 템플릿 매칭) + scopes 보유
갱신            ctx.resourceUpdated(uri) (명령어 · route ctx) → notifications/resources/updated
                bus 있음 = 채널 "mext:resource-updated" 로 모든 인스턴스, 없음 = 같은 프로세스 스트림만
종료            클라이언트가 닫음 (HTTP 스트림 종료 · stdio notifications/cancelled) · 서버 종료 = 완료 result 후 닫음
notifications/tasks   미지원 (task 상태는 폴링)
```

### 12.6 Tasks 확장 (io.modelcontextprotocol/tasks)

```ts
export default defineCommand({
  description: "Deploy an environment",
  input: z.object({ env: z.string() }),
  task: true,                     // 또는 { ttlMs: 86_400_000 }. 기본 ttlMs 3_600_000
  async execute({ env }, ctx) { /* … */ },
})
```

```text
선언            server/discover capabilities.extensions["io.modelcontextprotocol/tasks"] = state.store + task 명령어 존재
                2025 initialize 응답 = 선언 없음 (2025 요청은 task 를 만들지 않는다. 2026-07-28 요청만, 위 생성 조건)
                handler.js = 요청에 waitUntil 이 있을 때만 (§10)
생성 조건        task 명령어 + 선언 조건 + 요청 clientCapabilities.extensions["io.modelcontextprotocol/tasks"]
                하나라도 없으면 동기 실행 (지금과 같음)
생성 시점        입력 검증 · 권한 검사 (scopes · authorize 가드) · 승인 (§4 승인. ask = MRTR 확인) 통과 후. 그 전 실패 = 동기 응답
응답            CreateTaskResult (resultType "task" · taskId · status working · ttlMs · pollIntervalMs 2000). store 기록 후 응답
taskId          임의 128비트 base64url. principal 에 묶임. 다른 principal 의 조회 = 없는 task 와 같은 오류 (-32602)
실행            요청을 받은 프로세스가 응답 후 계속 실행 (HTTP 응답 = application/json)
결과            completed + result = 같은 요청의 동기 tools/call 결과 (MextError · CommandError = isError 결과 포함)
                failed + error = 실행 프로세스 유실 (TASK_LOST) 같은 프로토콜 오류만
heartbeat       실행 프로세스가 10초마다 갱신. 30초 넘게 없으면 tasks/get = failed (TASK_LOST)
                이유: lost 30초 = heartbeat 10초 3회 여유. 일시적 지연 1~2회로 TASK_LOST 오판 없게
ctx.ask         재실행 없이 대기. status input_required + inputRequests 기록 → tasks/update 답으로 resolve
                답 수신 = bus (없으면 store 1초 폴링)
tasks/update    답 기록 후 빈 result. 모르는 키 · 이미 답한 키 무시
tasks/cancel    취소 기록 후 빈 result → 실행 프로세스 ctx.signal abort (reason kind cancelled) → cancelled. 핸들러가 끝까지 가면 그 결과
ctx.task         task 실행의 ctx 에만 { taskId }. 핸들러가 지금 task 인지 가른다 (예: tasks 클라이언트면 끝까지 대기, 아니면 일정 시간 뒤 진행 중 결과 반환).
                 같은 명령어도 동기 실행 (확장 미선언 · state 없음) 이면 undefined
ctx.progress    statusMessage 갱신 (message, 없으면 "progress/total")
ttl             종료 후 ttlMs 동안 tasks/get, 이후 없는 task
종료 신호        SIGTERM · SIGINT = 실행 중 task 취소 (ctx.signal reason kind shutdown) → cancelled 기록 (cleanup 상한 5초)
                이유: cleanup 상한 5초 = 일반 배포 플랫폼 종료 유예 (SIGTERM 뒤 강제 종료까지) 안에 끝나게
시간 설정       공개 설정 없음. 값 고정 (pollIntervalMs 2000 · heartbeat 10초 · lost 30초 · store 폴링 1초 · cleanup 상한 5초)
                mext.config.ts 키 없음. 코드 옵션 (McpCoreOptions · McpHttpOptions · McpStdioOptions 의 taskTiming, createTaskRuntime 의 timing) = 테스트용
                이유: heartbeat · lost 는 같은 store 를 보는 인스턴스끼리 맞물리는 값. 잘못 맞추면 TASK_LOST 오판
                재검토 조건: 종료 유예 > 5초 이고 핸들러 정리에 5초 넘게 걸리는 앱이 나오면 shutdownMs 만 여는 것을 검토
재시작          프로세스 재시작 · TASK_LOST 뒤 같은 taskId 로 실행을 다시 붙이지 않는다 (재부착 없음. mext 는 task 이어받기를 맡지 않음)
                재시작을 넘기는 작업 = 앱이 외부 job (큐 · DB 등) 에 맡기고 외부 job 키로 중복 실행을 막는다
                ctx.task.taskId 를 job 에 기록해 task 와 job 을 연결
                ctx.signal reason kind shutdown = 외부 job 유지 (취소하지 않음). cancelled = job 도 취소
관측            span = task 실행 전체. onCommandError 규칙 = §11
CLI 원격         tasks 확장 선언. task 응답 = 종료까지 tasks/get 폴링 (pollIntervalMs). 진행 표시 = statusMessage
                input_required = 동기 MRTR 과 같은 프롬프트 → tasks/update. SIGINT = tasks/cancel 후 exit 130
                출력 · exit code = 동기 실행과 같음
CLI 로컬         task 무관 (동기 실행)
```
