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
고객 CLI        도입 프로젝트가 고객에게 배포하는 CLI (예: myapp). 원격 실행만
```

## 2. 도입 흐름

미구현: 도입 프로젝트는 패키지 하나 설치, `commands/` 작성만으로 CLI 와 MCP 서버를 함께 얻는다.

```bash
# 운영자 (도입 프로젝트)
npm install @obov/mext
npx mext run users get --id usr_123                         # 로컬 실행
npx mext mcp                                                # MCP 서버. POST http://127.0.0.1:<port>/mcp
npx mext mcp --stdio                                        # MCP 서버 (stdio)
npx mext build                                              # manifest · 고객 CLI
npx mext login --url https://staging.example.com/mcp        # 배포된 앱 토큰 발급
npx mext run --url https://staging.example.com/mcp users get --id usr_123   # 배포된 앱 원격 테스트

# 고객
myapp login                      # 토큰 발급 · 저장
myapp users get --id usr_123     # 원격 실행. 서버의 POST /mcp 호출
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
├── mext.config.ts
└── package.json
```

npm 패키지 = `@obov/mext` (`packages/mext`).
미구현: 도입 프로젝트 실행 파일 이름 = 도입 프로젝트 `package.json` 의 `bin`.
미구현: 운영자 명령은 mext CLI, 고객 명령은 고객 CLI. 고객 CLI 에는 핸들러 · 서버 실행 · 로컬 실행이 없다.
미구현: `myapp mcp install` · `mext mcp install` = MCP 클라이언트 (Claude Code 등) 등록 명령 안내 출력. 클라이언트 설정 파일은 쓰지 않는다.

## 3. 명령어 파일 규약

미구현: `commands/` 아래 폴더 = 네임스페이스, `.ts` 파일 = 명령어.
미구현: 명령어 ID 표준 형식 = 점 구분 경로. `commands/users/get.ts` → `users.get`. CLI 는 공백 구분 (`users get`), MCP 는 ID 그대로.
미구현: `_index.md` = 네임스페이스 설명. 없으면 생성된 목록만.
미구현: 개발 모드 = 런타임 스캔. 배포 = 빌드 시 manifest 생성. ID 중복 · 충돌은 빌드 오류.

미구현: 파일 규칙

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

미구현: 문서 (help · MCP 설명) 는 스키마와 메타데이터에서 생성한다. 수동 문서는 `_index.md` 의 보충 설명만.
미구현: 핸들러 반환값은 어댑터 공통. 표시 형식만 어댑터가 정한다.

미구현: `ctx` 항목

```text
ctx.principal    요청 주체. 서버가 요청마다 Authorization 헤더에서 추출 (CLI 원격 실행 · MCP 동일). CLI 로컬 실행 · MCP stdio = kind local
ctx.signal       AbortSignal. MCP · CLI 원격 = SSE 응답 스트림 종료 (CLI 는 SIGINT 에서 스트림을 닫는다), CLI 로컬 = SIGINT, MCP stdio = notifications/cancelled
ctx.progress()   진행률 보고. CLI = stderr 표시, MCP = notifications/progress
ctx.ask()        확인 · 추가 입력 요청. 서버 = InputRequiredResult (MRTR). CLI 는 이를 대화형 프롬프트로 받아 재시도
```

미구현: 구조화 오류

```text
UNKNOWN_COMMAND     요청 ID · suggested (유사 ID) · usage
INVALID_ARGUMENT    missing_fields · expected_schema · examples
UNAUTHENTICATED     토큰 없음 · 잘못된 토큰. CLI 는 login 안내
PERMISSION_DENIED   필요한 scopes · 보유 scopes
```

미구현: `ctx.principal` 형식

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

미구현: CLI 입력 변환. 파서는 문자열을 객체로 모으기만 하고, 검증은 Zod `safeParse` 1회.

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

미구현: TTY 없는 CLI 에서 `ctx.ask()` = 즉시 오류. `--yes` 가 있으면 확인 요청을 승인으로 처리.

## 5. CLI 어댑터

미구현: 실행 모드

```text
로컬     핸들러를 CLI 프로세스 안에서 실행. ctx.principal.kind = local. mext CLI 만
원격     서버 MCP 엔드포인트의 dispatcher 도구를 호출. 인증 · 권한 검사는 서버에서만. 고객 CLI 는 원격만
```

```text
mext CLI     mext run = 로컬. --url (또는 환경변수 MEXT_URL) 지정 시 원격. mext mcp · mext build
고객 CLI     원격만. 서버 URL 은 빌드 설정. 핸들러 코드 · 서버 비밀 없음
```

미구현: login = MCP authorization 사양의 OAuth (PKCE · loopback redirect) 로 토큰 발급. 고객 CLI `myapp login`, mext CLI `mext login --url <url>`.
미구현: API key = 환경변수. 고객 CLI `<BIN>_TOKEN`, mext CLI `MEXT_TOKEN`.
미구현: 토큰 저장 = OS 키체인, 서버 URL 별. 키체인을 쓸 수 없으면 `~/.config/<bin>/credentials.json` (권한 0600).
미구현: 토큰 없음 · 401 = login 안내 오류.
미구현: 원격 모드 help = 서버의 help 조회. 번들 형태는 오프라인일 때 manifest 사용.
미구현: 고객 배포 CLI 형태 (둘 다 제공. 핸들러 코드 없음)

```text
번들     빌드 시 manifest (ID · 입력 스키마 · 설명) 포함. 오프라인에서도 help · 플래그 파싱
범용     mext 범용 클라이언트 + 설정 (서버 URL · 실행 파일 이름). 스키마는 서버에서 조회해 ttlMs 동안 캐시
```

미구현: `<cli> help` · `<cli> <ns> --help` · `<cli> <ns> <cmd> --help` · `<cli> <ns> <cmd> [flags]`. `<cli>` = `myapp` · `mext run`
미구현: 출력 = TTY 면 사람용 텍스트 · 표, `--json` 이면 핸들러 반환값 JSON.

미구현: CLI 파서 · help 생성은 자체 구현. 외부 CLI 프레임워크 의존 없음.
미구현: exit code

```text
0     성공
1     실행 오류
2     INVALID_ARGUMENT · UNKNOWN_COMMAND
77    UNAUTHENTICATED · PERMISSION_DENIED
130   SIGINT
```

## 6. MCP 어댑터

기준: MCP 사양 2026-07-28.

```text
Streamable HTTP    서비스 · 원격 실행. 고객 CLI 와 MCP 클라이언트가 공유
stdio              로컬에서 바로 실행해 보는 용도. 서버 배포 · auth 없음
```

미구현: Registry 실행 · help · 노출 방식은 transport 에 의존하지 않는다. transport 는 메시지 송수신 · 취소 신호 · principal 생성만 담당한다.

미구현: 서버 구현은 `@modelcontextprotocol/server` (TypeScript SDK v2) 를 사용한다.

미구현: transport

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

미구현: 보안

```text
Origin         존재하고 허용 목록 밖이면 403
바인딩         기본 127.0.0.1
권한           readOnly · destructive · scopes 를 서버가 검사. 클라이언트 표시 (annotations) 에 의존하지 않는다
확인           requiresConfirmation 명령어는 InputRequiredResult (elicitation) 응답 후 재시도에서만 실행
```

미구현: stdio

```text
실행           mext mcp --stdio. 핸들러를 같은 프로세스에서 실행 (로컬 모드, ctx.principal.kind = local)
메시지         stdin · stdout 줄 단위 JSON-RPC. stdout 에는 MCP 메시지만, 그 외 출력은 stderr
취소           notifications/cancelled → ctx.signal abort
종료           stdin EOF 에서 바로 종료
해당 없음      헤더 검증 · Origin · 바인딩 · Authorization
```

미구현: 사용하지 않는 기능 = Roots · Sampling · Logging (2026-07-28 Deprecated). 로그는 stderr · OpenTelemetry.

미구현: help 탐색. `command: "help"` + `args.target`.

```text
execute({ command: "help" })                                  네임스페이스 목록
execute({ command: "help", args: { target: "users" } })       users 의 명령어 목록
execute({ command: "help", args: { target: "users.get" } })   설명 · 입력 스키마 · 예시 · 오류 · 권한
```

help 를 거치지 않은 유효한 호출도 실행한다. 검증은 서버가 독립적으로 수행한다.

미구현: 도구 노출 방식

```text
execute (기본)     도구 1개. 모든 명령어 · help
split              query (readOnly 명령어 · help, readOnlyHint: true) + mutate (그 외, destructiveHint: true)
                   readOnly 아닌 명령어를 query 로 호출하면 PERMISSION_DENIED
```

미구현: 노출 방식은 `mext.config.ts` 에서 고른다.
미구현: dispatcher 도구의 `command` 인자에 `x-mcp-header: "Command"` 를 지정해 `Mcp-Param-Command` 헤더로 복사한다.

미구현: 2025-11-25 이하 클라이언트 요청은 SDK `isLegacyRequest` 로 판별해 stateless 로 응답한다.
미구현: tasks 확장 미사용. 오래 걸리는 명령어는 progress 알림을 주기적으로 보내 클라이언트 타임아웃 (TS SDK 60초) 을 넘기지 않는다.

## 7. Skill

Command 는 Skill 에 의존하지 않는다. Skill 은 CLI · MCP 명령어 ID 를 참조만 한다. CLI · MCP 는 Skill 없이 동작한다.

## 8. examples

미구현: `examples/<NN>-<name>/` = 독립 workspace 패키지. 도입 프로젝트와 같은 방식으로 mext 를 의존성으로 사용한다.

```text
01-minimal         명령어 1개. CLI (로컬 · 원격) 와 MCP (HTTP · stdio)
02-namespaces      users/ · orders/ · _index.md · help 탐색
03-auth-confirm    login · 원격 CLI (mext run --url · myapp) 와 MCP 의 같은 auth · scopes 검사 · destructive 명령어 확인 (MRTR)
04-long-running    ctx.progress · ctx.signal 취소
```

미구현: 예제별 README = CLI 실행 예시 · `curl` POST 예시 · MCP 클라이언트 등록 예시.
미구현: 모든 예제가 CI e2e 테스트 대상. 같은 입력에 CLI `--json` 결과와 MCP `structuredContent` 가 같아야 한다.

## 9. 비목표

- 일회성 MCP 서버 스캐폴딩
- 여러 프로젝트 도구의 중앙 MCP 서버 통합
- 임의 코드 실행 셸
- Skill 자동 생성
