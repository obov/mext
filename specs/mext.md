# mext — 파일 기반 CLI + MCP 프레임워크

이름: mext = MCP + Next (Next.js 식 파일 기반 라우팅).

도입 프로젝트가 `commands/` 에 명령어 파일을 작성하면, 같은 명령어가 CLI 와 MCP 서버 (Streamable HTTP) 로 함께 노출된다.
도입 프로젝트는 CLI 와 MCP 를 자신의 고객에게 제공한다. 고객의 CLI 와 MCP 클라이언트는 같은 서버 · 같은 auth 를 거친다.

```text
commands/**/*.ts ─► Scanner / Manifest ─► Command Registry ─┬─► CLI Adapter   mext run · myapp users get --id usr_123
                                                            └─► MCP Adapter   POST /mcp (Streamable HTTP)
skills/  (선택. Registry 와 무관)
```

## 1. 용어

```text
Command         실행 계약. 입력 스키마 · 핸들러 · 설명 · 안전성 메타데이터
Registry        스캔된 Command 의 집합. 어댑터의 유일한 입력
Adapter         Registry 를 인터페이스로 노출 (CLI · MCP). 비즈니스 로직 없음
Skill           에이전트용 작업 지침. 실행 어댑터 아님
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
input                  필수. Zod 스키마. 검증 · CLI 플래그 · help · MCP inputSchema (JSON Schema 2020-12) 의 원본
output                 선택. MCP outputSchema 의 원본
readOnly · destructive · requiresConfirmation · scopes   안전성 메타데이터. 서버가 강제
examples               선택. help · 오류 응답에 사용
positional             선택. CLI positional 인자로 받을 input 키 순서 (positional: ["id"])
aliases                선택. 별칭
```

문서 (help · MCP 설명) 는 스키마와 메타데이터에서 생성한다. 수동 문서는 `_index.md` 의 보충 설명만.
핸들러 반환값은 어댑터 공통. 표시 형식만 어댑터가 정한다.

`ctx` 항목

```text
ctx.principal    요청 주체. 서버가 요청마다 Authorization 헤더에서 추출 (CLI 원격 실행 · MCP 동일). CLI 로컬 실행 · MCP stdio = kind local
ctx.signal       AbortSignal. MCP · CLI 원격 = SSE 응답 스트림 종료 (CLI 는 SIGINT 에서 스트림을 닫는다), CLI 로컬 = SIGINT, MCP stdio = notifications/cancelled
ctx.progress()   진행률 보고. CLI = stderr 표시, MCP = notifications/progress
ctx.ask()        확인 · 추가 입력 요청. 서버 = InputRequiredResult (MRTR). CLI 는 이를 대화형 프롬프트로 받아 재시도
```

구조화 오류

```text
UNKNOWN_COMMAND     요청 ID · suggested (유사 ID) · usage
INVALID_ARGUMENT    missing_fields · expected_schema · examples
UNAUTHENTICATED     토큰 없음 · 잘못된 토큰. CLI 는 login 안내
PERMISSION_DENIED   필요한 scopes · 보유 scopes
```

핸들러 정의 오류 = `CommandError`

```ts
import { CommandError } from "@obov/mext"
throw new CommandError("SUBMIT_REJECTED", "2 tasks failed validation", { reasons: [{ task, file, path, code, reason }] })
```

```text
응답 본문      { code, message, ...details }. MextError toJSON 과 같은 모양. details 의 code · message 키는 무시
code           대문자 스네이크 (^[A-Z][A-Z0-9_]*$). mext 예약 code = 생성 시 TypeError
               예약 = 위 4개 · INPUT_UNAVAILABLE · INPUT_DECLINED · EXECUTION_ERROR · EXECUTION_FAILED · INTERRUPTED · BUILD_ERROR · REMOTE_ERROR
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
}
```

```text
HTTP · CLI 원격    mext.config.ts 의 auth 함수가 요청마다 Authorization 헤더로 생성
                   auth 미설정 = anonymous, scopes 없음 → readOnly 명령어만 실행
                   잘못된 토큰 = 401 UNAUTHENTICATED. anonymous 로 낮추지 않는다
로컬 · stdio       { id: "local:<OS 사용자>", kind: "local", scopes: ["*"] }. mext.config.ts 로 변경 가능
```

CLI 입력 변환. 파서는 문자열을 객체로 모으기만 하고, 검증은 Zod `safeParse` 1회.

```text
z.string · z.number           --name <v>
z.boolean                     --x · --x=true|false · --no-x (--no- 는 boolean 만)
z.enum · 리터럴 union          --x <a|b>
z.array(원시 타입)             플래그 반복 (--tag a --tag b)
z.object 1단                  점 플래그 (--filter.status active) 또는 JSON 문자열
2단 이상 · union · record     JSON 문자열 (--filter '{"status":"active"}')
입력 전체                     --input-json '<json>' · stdin (-)
positional                    defineCommand 의 positional 로 명시
camelCase 키                  --kebab-case
변환 불가 타입 (any · 함수)    빌드 오류
모르는 플래그                 항상 오류
```

TTY 없는 CLI 에서 `ctx.ask()` = 즉시 오류. `--yes` 가 있으면 확인 요청을 승인으로 처리.

## 5. CLI 어댑터

실행 모드

```text
로컬     핸들러를 CLI 프로세스 안에서 실행. ctx.principal.kind = local. mext CLI · 로컬 bin
원격     서버 MCP 엔드포인트의 dispatcher 도구를 호출. 인증 · 권한 검사는 서버에서만. 고객 CLI 기본
```

```text
mext CLI     mext run = 로컬. --url (또는 환경변수 MEXT_URL) 지정 시 원격. mext dev · mext build · mext start (§10)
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
  version: "1.2.0",                      // 선택. 기본 = 도입 프로젝트 package.json version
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
버전          cli.version > 도입 프로젝트 package.json version
예약 ID       help · mcp (login · logout 은 예약 아님)
없음          login · logout · 토큰 · 서버 URL · 스키마 캐시
```

고객 CLI 산출물 = `.mext/cli/` npm 패키지. `package.json` (name · version · bin · engines, dependencies 없음) + 번들된 실행 파일 하나 (mext 클라이언트 포함). 서버 코드 · MCP 서버 SDK · 핸들러 · 서버 환경변수 없음.
고객 CLI 명령 = `<bin> help` · `<bin> <ns> <cmd> [flags]` · `<bin> login` · `<bin> logout` · `<bin> mcp install` · `<bin> --version`.

스키마 drift (manifest 와 서버 불일치)

```text
manifestHash    명령어 ID · 입력 스키마 · 안전성 메타데이터의 정규화 JSON sha256. 빌드 manifest 에 포함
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
77    UNAUTHENTICATED · PERMISSION_DENIED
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
엔드포인트     POST /mcp 하나. GET · DELETE = 405
상태           stateless. initialize · 세션 없음. Mcp-Session-Id · Last-Event-ID 는 무시
버전           요청 _meta 의 io.modelcontextprotocol/protocolVersion 으로 요청별 처리
               미지원 버전 = 400 + UnsupportedProtocolVersionError
discover       server/discover 구현
헤더 검증      MCP-Protocol-Version · Mcp-Method · Mcp-Name 누락 · 본문 불일치 = 400 + -32020 HeaderMismatch
응답           진행률 없는 요청 = application/json, 진행률 있는 요청 = text/event-stream (X-Accel-Buffering: no)
취소           SSE 응답 스트림 종료 = 취소. ctx.signal abort, 이후 메시지 전송 없음
목록           tools/list 에 ttlMs · cacheScope, 정렬 순서 고정
```

보안

```text
Origin         존재하고 허용 목록 밖이면 403
바인딩         기본 127.0.0.1
권한           readOnly · destructive · scopes 를 서버가 검사. 클라이언트 표시 (annotations) 에 의존하지 않는다
확인           requiresConfirmation 명령어는 InputRequiredResult (elicitation) 응답 후 재시도에서만 실행
```

stdio

```text
실행           mext dev --stdio · mext start --stdio. 핸들러를 같은 프로세스에서 실행 (로컬 모드, ctx.principal.kind = local)
메시지         stdin · stdout 줄 단위 JSON-RPC. stdout 에는 MCP 메시지만, 그 외 출력은 stderr
취소           notifications/cancelled → ctx.signal abort
종료           stdin EOF 에서 바로 종료
해당 없음      헤더 검증 · Origin · 바인딩 · Authorization
```

서버 선언 · 서버 발신 알림. `mext.config.ts` 의 `mcp`

```ts
mcp: {
  name: "awake",                                            // serverInfo.name. 기본 "mext"
  instructions: "…",                                        // initialize · server/discover 결과 instructions
  capabilities: { experimental: { "claude/channel": {} } }, // 서버 capabilities 에 병합 (experimental 만)
  onConnect: (conn) => () => {},                            // stdio 전용. 반환 함수 = 연결 종료 시 cleanup
  stdioEra: "legacy",                                       // stdio 전용. 기본 아래 stdioEra 줄
}
```

```text
선언           name · instructions · capabilities = 모든 transport (dev · start · HTTP · stdio · handler.js)
onConnect      stdio 연결 하나에 1회. 2025 클라이언트 = notifications/initialized 후, 2026-07-28 = 연결 직후
conn.notify    conn.notify(method, params) = 요청과 무관한 서버 발신 알림 (예: notifications/claude/channel)
               연결 종료 후 호출 = reject
conn.onNotification
               conn.onNotification(method, (params) => …) = 클라이언트 발신 알림 수신
               (예: notifications/claude/channel/permission_request). SDK 가 처리하는 사양 알림은 대상 아님
               반환 = 해제 함수. 같은 method 재등록 = 교체. handler 예외 = stderr 보고
종료           stdin EOF · close() · SIGINT · SIGTERM = cleanup 완료 후 종료 (상한 5초). onConnect · cleanup 예외 = stderr 보고, 연결 유지
               대상 = mext dev --stdio · mext start --stdio · <bin> mcp serve
HTTP           stateless 라 서버 발신 경로 없음. onConnect 무시
stdioEra       auto = 2026-07-28 · 2025 모두 (SDK serveStdio 판별). legacy = 2025 만
               legacy: server/discover = -32601 → 클라이언트가 initialize 로 재시도
               Claude Code channel 은 2025 연결에서만 전달 (2026-07-28 연결 = 채널 알림 버림)
               기본 = capabilities.experimental["claude/channel"] 선언 시 legacy, 그 외 auto
```

사용하지 않는 기능 = Roots · Sampling · Logging (2026-07-28 Deprecated). 로그는 stderr · OpenTelemetry (§11).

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
```

노출 방식은 `mext.config.ts` 에서 고른다.
dispatcher 도구의 `command` 인자에 `x-mcp-header: "Command"` 를 지정해 `Mcp-Param-Command` 헤더로 복사한다.

2025-11-25 이하 클라이언트 요청은 SDK `isLegacyRequest` 로 판별해 stateless 로 응답한다.
tasks 확장 미사용. 오래 걸리는 명령어는 progress 알림을 주기적으로 보내 클라이언트 타임아웃 (TS SDK 60초) 을 넘기지 않는다.

## 7. Skill

Command 는 Skill 에 의존하지 않는다. Skill 은 CLI · MCP 명령어 ID 를 참조만 한다. CLI · MCP 는 Skill 없이 동작한다.

## 8. examples

`examples/<NN>-<name>/` = 독립 workspace 패키지. 도입 프로젝트와 같은 방식으로 mext 를 의존성으로 사용한다.

```text
01-minimal         명령어 1개. CLI (로컬 · 원격) 와 MCP (HTTP · stdio)
02-namespaces      users/ · orders/ · _index.md · help 탐색
03-auth-confirm    login · 원격 CLI (mext run --url · myapp) 와 MCP 의 같은 auth · scopes 검사 · destructive 명령어 확인 (MRTR) · 고객 CLI 빌드
04-long-running    ctx.progress · ctx.signal 취소 · instrumentation.ts (register · onCommandError)
05-local-bin       cli.local 로컬 bin (사용자 PC 파일 처리) · CommandError · cli.errors · <bin> mcp serve
```

예제별 README = CLI 실행 예시 · `curl` POST 예시 · MCP 클라이언트 등록 예시.
모든 예제가 CI e2e 테스트 대상. 같은 입력에 CLI `--json` 결과와 MCP `structuredContent` 가 같아야 한다.
예제별 `mext build` · `mext start` 결과 = `mext dev` 결과. 03 의 고객 CLI `--json` 결과 = `mext run --url` 결과.
05 의 로컬 bin (`.mext/bin.js`) `--json` 결과 · 오류 출력 · exit code = `mext run` 결과.

## 9. 비목표

- 일회성 MCP 서버 스캐폴딩
- 여러 프로젝트 도구의 중앙 MCP 서버 통합
- 임의 코드 실행 셸
- Skill 자동 생성

## 10. 생명주기 · 빌드 산출물

Next.js 의 `next dev` · `next build` · `next start` 와 같은 3단계.

명령

```text
mext dev [--stdio]       개발. 런타임 스캔 + 파일 감시. HTTP 기본
mext build               .mext/ 생성. 검증 오류는 모두 모아 한 번에 출력, 성공 시 명령어 표 (ID · 안전성 · scopes)
mext start [--stdio]     운영. .mext/ 만 읽는다. 소스 스캔 · 감시 · TypeScript 없음. .mext/ 없음 = "mext build 먼저" 오류
                         HTTP 포트 · 호스트 = --port · --host > PORT · HOST > mext.config.ts server
```

`mext dev`

```text
감시          commandsDir/** · mext.config.ts · instrumentation.ts (fs.watch recursive, debounce 100ms)
재시작        변경 시 서버 자식 프로세스 교체. ESM 모듈 캐시 무효화 대신 프로세스 교체
소켓          부모가 listen 소켓 · HTTP 연결 유지, 요청마다 현재 자식으로 중계. 재시작 중 연결 거부 없음
재시작 중     새 자식 준비까지 요청 대기 후 새 자식이 처리. 진행 중 요청은 이전 자식이 끝까지 처리 후 종료
로드 오류     stderr 출력. 이전 자식이 계속 처리, 이전 자식이 없으면 503 + JSON-RPC 오류. 다음 변경에 재시도
잠금          .mext/dev/lock = { pid, url, startedAt }. 실행 중인 dev 가 있으면 두 번째 mext dev = 오류 (URL · PID 안내)
stdio         감시 없음 (MCP 클라이언트가 프로세스를 재실행)
```

`.mext/` 레이아웃 (mext build)

```text
.mext/
├── manifest.json        schemaVersion · mextVersion · buildId · manifestHash · namespaces · commands (+ 모듈 경로)
├── server.js            운영 엔트리. node .mext/server.js [--stdio] = mext start. PORT · HOST 환경변수
├── handler.js           export default { fetch(request) } (Web Request → Response). 다른 런타임 · 플랫폼 연결용
├── config.js            mext.config.ts 번들
├── instrumentation.js   instrumentation.ts 가 있을 때
├── commands/**/*.js     명령어별 모듈. 실행 시 해당 모듈만 import
├── chunks/              공유 코드
├── cli/                 고객 CLI npm 패키지 (cli 설정이 있을 때, §5)
├── bin.js               로컬 bin (cli.local 일 때 cli/ 대신, §5)
└── cli-errors.js        로컬 bin 의 cli.errors 번들
```

도입 프로젝트 코드 번들 = rolldown. `@obov/mext` 의 선택 peer dependency, `mext build` 에서만 필요 (없으면 설치 안내 오류). 패키지 import 는 외부로 남기고 도입 프로젝트 `dependencies` 에 없으면 경고.
고객 CLI 만 의존성 전부 번들.
help · tools/list · UNKNOWN_COMMAND · 권한 거부는 manifest 만으로 응답. 명령어 모듈은 실행할 때 import (입력 검증은 모듈의 Zod 스키마).
handler.js 초기화 (manifest 검증 · instrumentation register · config) = 첫 요청에서 1회. 실패 = 500 + JSON-RPC 오류, 다음 요청에서 재시도.
manifest 의 `mextVersion` ≠ 설치된 `@obov/mext` 버전 · `schemaVersion` 불일치 = 시작 오류. 소스 스캔으로 대체하지 않는다.

## 11. 관측

`instrumentation.ts` (프로젝트 루트, 선택). Next.js `instrumentation.ts` 와 같은 역할.

```ts
export function register() {}                 // 프로세스당 1회, 첫 명령어 실행 전 (dev · start · mext run · stdio)
export function onCommandError(error, info) {} // 핸들러 오류. info = { command, transport, principal: { id, kind } }
```

register 는 설정 · 명령어 모듈 import 전에 await. 핸들러 오류 = 핸들러가 던진 MextError · CommandError 외 예외 (응답 `EXECUTION_ERROR`). 검증 · 권한 등 MextError · 취소 · MRTR 입력 대기는 보고하지 않는다. onCommandError 는 응답 전에 await, 그 자체의 예외는 stderr 출력만 (응답 불변).
span = `@opentelemetry/api` (선택 peer) 가 있으면 명령어 실행마다 `mext.command <id>`. 속성 `mext.command.id` · `mext.transport` (http · stdio · local) · `mext.principal.kind`. 인자 · 결과 · 토큰은 기록하지 않는다. 없으면 no-op. OpenTelemetry SDK 설정은 `register()` 에서 도입 프로젝트가 한다.
실패 span = status ERROR + `mext.error.code` (MextError · CommandError code · `EXECUTION_ERROR`). exception 이벤트는 핸들러 오류만. MCP `params._meta` 의 `traceparent` · `tracestate` = 부모 trace context (등록된 propagator 로 해석).
