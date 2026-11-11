# client — 타입 client (`@obov/mext/client`)

웹 앱 · 서버 · 스크립트가 mext 서버의 명령어를 함수처럼 호출하는 client. 별도 HTTP 경로가 아니라 기존 `POST /mcp` (mext.md §6) 를 쓴다.
고객 CLI (mext.md §5) 와 같은 원격 호출 코드 (`remote/client.ts` · `client/task.ts` · `client/manifest.ts`) 위에 얇은 계층을 둔다.

```text
웹 앱 (브라우저) ─┐
서버 · 스크립트 ──┼─► createClient<Commands>() ─► POST /mcp ─► auth ─► invoke ─► 핸들러
inspector (inspector.md) ─┘
```

## 1. 위치 · 실행 환경

```text
import        `@obov/mext/client` (packages/mext 의 subpath export)
환경          브라우저 · Node.js >= 22.18 · Bun >= 1.4. 전역 fetch · AbortController · TextDecoderStream 만 쓴다
번들          이 entry 의 import 그래프 = Node 내장 모듈 · Zod · MCP 서버 SDK · 핸들러 · 스캔 · 빌드 코드 없음 (타입 import 는 지워진다)
              검증 = 브라우저 대상 번들에 node: import · zod · @modelcontextprotocol 이 없음 (tests/client.test.ts)
의존성        @obov/mext 의 런타임 의존성을 늘리지 않는다
자격 증명     호출자가 주입 (token · headers 함수). client 는 저장 · 갱신 · 기록하지 않는다. 요청마다 함수를 다시 부른다
```

## 2. API

```ts
import { createClient, isCallError } from "@obov/mext/client"
import type { Commands } from "@studio/actions/mext.gen.ts"   // §4 타입 생성

const client = createClient<Commands>({
  url: "https://api.example.com/mcp",        // MCP 엔드포인트. 브라우저 = 상대 경로 ("/mcp") 가능
  token: () => session.accessToken,          // 선택. Authorization: Bearer <값>. 함수 = 요청마다 호출 (Promise 가능). 문자열도 가능
  headers: () => ({ "X-Tenant": tenant }),   // 선택. 추가 요청 헤더. 함수 = 요청마다 호출 (Promise 가능). 객체도 가능
  clientInfo: { name: "studio-web", version: "1.0.0" },   // 선택. 자가 신고 (ctx.caller.client). 기본 { name: "mext-client" }
  tools: "execute",                          // 선택. 서버 노출 방식을 알면 지정 (server/discover 왕복 생략)
  fetch,                                     // 선택. 기본 = 전역 fetch
})

const user = await client.call("users.get", { id: "usr_1" })        // 입력 · 반환 타입 = Commands["users.get"]
const list = await client.commands()                                // 명령어 목록 (ID · 설명 · 안전성)
const info = await client.describe("users.get")                     // 스키마 · 예시 · scopes · 오류 code
```

```ts
interface MextClient<C> {
  /** 명령어 호출. 성공 = 핸들러 반환값 (structuredContent). 실패 = CallError */
  call<K extends keyof C & string>(id: K, input: C[K]["input"], options?: CallOptions): Promise<C[K]["output"]>
  /** call 과 같고 던지지 않는다 */
  safeCall<K extends keyof C & string>(id: K, input: C[K]["input"], options?: CallOptions):
    Promise<{ ok: true; value: C[K]["output"] } | { ok: false; error: CallError }>
  /** 네임스페이스 · 명령어 요약 전체 (이 호출자에게 보이는 것만) */
  commands(options?: RequestOptions): Promise<CommandList>
  /** 명령어 하나 (ID · 별칭). 없음 = CallError UNKNOWN_COMMAND */
  describe(id: string, options?: RequestOptions): Promise<CommandInfo>
  /** 서버 help 그대로 (target 없음 = 루트, mext.md §6). command 노출 = tools/list 로 만든 같은 모양 */
  help(target?: string, options?: RequestOptions): Promise<Help>
  /** 서버 정보: 노출 방식 · manifestHash · serverInfo · tasks 확장 선언 여부 */
  server(options?: RequestOptions): Promise<ServerInfo>
  /** 이미 만든 task (taskId) 의 조회 · 대기 · 답 · 취소. 페이지를 다시 열어도 이어서 기다릴 수 있다 */
  task(taskId: string): TaskHandle
  /** 목록 · 스키마 · 노출 방식 캐시 비움 (서버 배포 후) */
  refresh(): void
}

interface CallOptions {
  signal?: AbortSignal                              // 취소
  onProgress?: (update: ProgressUpdate) => void     // ctx.progress · task statusMessage
  onInput?: (request: InputRequestInfo) => InputAnswer | Promise<InputAnswer>   // ctx.ask · 확인 요청 (MRTR)
  confirmed?: boolean                               // 사람이 이 호출을 확인했다 (아래 확인)
  onTask?: (task: TaskStatus) => void               // task 로 실행될 때 생성 · 상태 변화마다
}
```

입력이 전부 선택 필드인 명령어 = `client.call("stats.get")` 처럼 입력 생략 가능 (`{}` 전송).
`createClient()` 에 타입 인자가 없으면 ID = string, 입력 = `Record<string, unknown>`, 반환 = `unknown`.

### 2.1 목록 · 스키마

```ts
interface CommandList {
  description?: string                    // commands/_index.md
  namespaces: { id: string; description?: string }[]   // ID 순
  commands: CommandSummary[]              // ID 순
}
interface CommandSummary {
  id: string
  description: string
  readOnly: boolean
  destructive: boolean
  requiresConfirmation: boolean
  needsApproval?: true | "conditional"    // 서버가 주면 그대로 (mext.md §4 승인)
}
interface CommandInfo extends CommandSummary {
  aliases: string[]
  scopes: string[]
  positional: string[]
  examples: unknown[]
  inputSchema: JsonSchema                 // JSON Schema 2020-12
  outputSchema?: JsonSchema
  task?: { ttlMs: number }
  errors: string[]                        // 이 명령어가 돌려줄 수 있는 구조화 오류 code
}
```

```text
출처          execute · split = dispatcher help (mext.md §6). commands() = 루트 + 네임스페이스마다 help 1회, describe() = help 1회
              command = tools/list 1회 (도구 = 명령어, _meta["dev.mext/command"]) 로 목록 · 스키마 전부
보이는 것만    expose (mext.md §4) 로 숨긴 명령어는 목록에 없고 describe · call = UNKNOWN_COMMAND. client 는 서버 결과를 그대로 쓴다
모르는 필드    서버가 준 명령어 메타데이터의 모르는 필드는 버리지 않고 그대로 싣는다 (서버가 client 보다 새 버전일 때)
캐시          client 인스턴스 메모리. 수명 = refresh() 호출 · 응답 _meta["dev.mext/manifestHash"] 가 바뀐 것을 본 때까지
              디스크 · localStorage 에 쓰지 않는다
```

### 2.2 호출

```text
노출 방식     options.tools, 없으면 server/discover 의 _meta["dev.mext/tools"] (client 당 1회). discover 없는 서버 = tools/list 의 도구 이름으로 추정
execute       tools/call execute { command, args }
split         readOnly 명령어 = query, 그 외 = mutate. 판정 = help 의 tool 필드 (명령어당 1회 조회 후 캐시)
command       tools/call <명령어 ID> (인자 = 입력 그대로)
결과          structuredContent (없으면 text content). undefined 반환 = null
진행률        onProgress 가 있으면 progressToken 을 실어 SSE 로 받는다. 없으면 JSON 응답 (왕복 1회)
              ProgressUpdate = { progress?, total?, message? }. task 실행 = statusMessage 가 바뀔 때 { message }
취소          signal abort = 요청 스트림 종료 (서버 ctx.signal abort). task 실행 중 = tasks/cancel 1회 후 종료
              call 은 signal.reason 으로 거부한다 (fetch 와 같은 관례. CallError 아님)
              task 생성 응답 (taskId) 을 받기 전의 abort = 요청 취소뿐이다. 서버가 이미 task 를 만들었으면 그 task 는 계속 실행된다
task          서버가 CreateTaskResult 를 돌려주면 (mext.md §12.6) 종료까지 tasks/get 폴링 (서버 pollIntervalMs). 반환 = 동기 실행과 같은 값
              onTask({ taskId, status, statusMessage? }) = 생성 · 상태 변화마다. taskId 를 저장해 두면 client.task(taskId).wait() 로 이어 간다
              task 의 input_required = onInput (동기 MRTR 과 같은 처리) → tasks/update
              폴링 중 연결 오류 · 입력 처리 실패 = tasks/cancel 1회 시도 후 그 오류 (고객 CLI 와 같은 규칙, mext.md §12.6)
입력 요청     서버의 InputRequiredResult (ctx.ask · requiresConfirmation, mext.md §12.4) → onInput 을 요청마다 호출 → 재시도 (상한 8 라운드)
              InputRequestInfo = { key, kind: "confirm" | "form" | "url", message, schema?, url?, command }
              InputAnswer = true (승인 · URL 열기 동의) · false (거절) · { action: "accept", content } · { action: "decline" | "cancel" }
              onInput 없음 · 처리할 수 없는 요청 = CallError INPUT_UNAVAILABLE (호출은 실행되지 않았다)
확인          confirmed: true = "사람이 이 호출을 확인했다" 는 호출 코드의 선언. client 는 기본으로 싣지 않는다 (확인 창의 "예" 뒤에만)
              효과 1  요청 params._meta["dev.mext/approval"] = { confirmed: true } (mext.md §4 승인의 client 방식 표면)
              효과 2  kind confirm 인 입력 요청에 묻지 않고 승인 (ask 방식 표면. CLI --yes 와 같다)
              서버의 확인 방식 (ask · client) 을 호출 코드가 몰라도 같은 옵션으로 통과한다
              이 표시를 모르는 서버 = _meta 의 모르는 키라 무시한다 (효과 2 만 남는다)
              APPROVAL_REQUIRED (reason unconfirmed) 를 받으면 확인 창 → confirmed: true 로 같은 호출을 다시 보낸다
              reason human_required = 다시 보내도 같다 (사람 표면에서 사람이 실행)
```

### 2.3 오류

```ts
class CallError extends Error {
  code: string                         // 서버 구조화 오류 code · CommandError code · 아래 client code
  details: Record<string, unknown>     // code · message 외 본문 필드 (missing_fields · reason · required_scopes …)
  body: Record<string, unknown>        // 서버 본문 그대로 { code, message, ...details }
  command: string                      // 호출한 명령어 ID
  status?: number                      // HTTP status (401 · JSON-RPC 오류)
}
isCallError(error, "PERMISSION_DENIED")   // code 로 좁히는 타입 가드
```

```text
서버 오류      isError 결과의 structuredContent.error 본문 그대로: UNKNOWN_COMMAND · INVALID_ARGUMENT · PERMISSION_DENIED · INPUT_UNAVAILABLE ·
              INPUT_DECLINED · APPROVAL_REQUIRED · EXECUTION_ERROR · CommandError code. client 가 모르는 code 도 같은 방식으로 전달
UNAUTHENTICATED   HTTP 401. details.reason = missing_token · invalid_token. client 는 토큰을 갱신하지 않는다 (호출 코드가 token 함수에서)
REMOTE_ERROR   연결 실패 · JSON-RPC 오류 (details.rpc = { code, status, data }) · task failed · cancelled (details.task) · 형식이 다른 응답
INPUT_UNAVAILABLE   client 생성: onInput 없이 입력 요청을 받음 · 라운드 상한 초과. details.requests = 받은 요청
취소           signal.reason (CallError 아님)
```

## 3. 타입

미구현: 이 절 전체

```ts
/** 명령어 ID → 입력 · 출력 타입. 생성 파일 (§4) 이 채운다 */
type CommandTypes<C> = { input: /* z.input<input 스키마> */; output: /* 아래 */ }
```

```text
input         z.input<input 스키마> (파싱 전 값: 기본값이 있는 필드는 선택)
output        output 스키마가 있으면 z.output<output 스키마> (서버가 그 스키마로 파싱한 값을 보낸다, mext.md §12.2)
              없으면 execute 반환 타입 (Promise 는 벗긴다)
직렬화        둘 다 JSON 으로 전송된 모양으로 바꾼다: Date → string · undefined 반환 → null · undefined 속성 → 선택 · 함수 · symbol 속성 제거 ·
              toJSON() 이 있으면 그 반환 타입 · bigint → never (JSON 으로 보낼 수 없다)
출력 스키마 타입  defineCommand 가 output 스키마 타입을 타입 인자로 보존한다 (Command<I, R, O>). 런타임 동작은 그대로
```

## 4. 타입 생성

미구현: 이 절 전체

```ts
// mext.gen.ts — mext 가 생성. 수정하지 않는다
import type { CommandTypes } from "@obov/mext/client"

export interface Commands {
  "users.get": CommandTypes<typeof import("./commands/users/get.ts").default>
  "users.list": CommandTypes<typeof import("./commands/users/list.ts").default>
}
```

```text
방식          명령어 모듈의 타입을 참조한다 (코드 생성으로 타입을 다시 쓰지 않는다). 생성 파일 = 명령어 ID → 파일 경로 표
              입력 · 출력 타입은 TypeScript 가 명령어 정의에서 계산 → 스키마 · 핸들러를 고치면 재생성 없이 바로 반영
              재생성이 필요한 때 = 명령어 파일 추가 · 삭제 · 이름 변경
내용          import 없이 파일 트리만 본다 (walkCommands). 정식 ID 만 (별칭 제외), ID 순. expose 와 무관하게 전체
              (타입은 프로젝트 기준, 노출은 실행 시 서버가 판정)
위치          도입 프로젝트 루트의 mext.gen.ts. mext.config.ts 의 types 로 바꾼다
              types: true           = ./mext.gen.ts
              types: "./src/x.ts"   = 그 경로 (프로젝트 루트 기준. .ts 파일)
              types 없음 · false    = mext dev · mext build 가 만들지 않는다 (기본. 기존 프로젝트에 새 파일이 생기지 않는다)
시점          types 설정이 있을 때 mext dev (HTTP. 시작 · 재시작마다) · mext build. 내용이 같으면 쓰지 않는다 (mtime 유지)
mext types    지금 생성. 위치 = --out <path> > types 설정 > ./mext.gen.ts. types 설정이 없어도 동작한다
              --check = 쓰지 않고 비교. 다르거나 없으면 exit 1 (CI: 커밋한 생성 파일이 최신인지)
import 경로   생성 파일 위치 기준 상대 경로, .ts 확장자 (mext 프로젝트는 런타임이 .ts 를 직접 import, mext.md §10)
커밋          생성 파일은 커밋을 권장 (새로 받은 저장소에서 생성 단계 없이 타입 검사). CI 는 mext types --check
쓰는 쪽       모노레포의 다른 패키지 (웹 앱) 는 타입만 import: import type { Commands } from "<명령어 패키지>/mext.gen.ts"
              런타임 import 가 아니므로 웹 번들에 명령어 코드 · 서버 의존성이 들어가지 않는다
              타입 검사는 명령어 소스를 따라간다 → 쓰는 쪽 tsconfig 에 allowImportingTsExtensions, 명령어 패키지의 의존성 타입이 해석 가능해야 한다
제약          저장소 밖 (소스 없이 배포된 서버) 의 타입은 만들 수 없다. 그때는 describe() 의 JSON Schema 를 쓴다
```

## 5. 브라우저에서 직접 호출

```text
같은 출처      웹 앱 서버가 handler.js (mext.md §10) 를 /mcp 에 연결하거나 /mcp 를 mext 서버로 넘기면 추가 설정 없음. 권장
Origin        다른 출처 = mext 서버가 Origin 을 검사한다 (mext.md §6 보안). server.allowedOrigins 에 웹 앱 출처 추가
토큰          token 함수가 돌려준 값은 브라우저 메모리 · 요청 헤더에 있다. 쿠키 세션이면 token 없이 headers 도 없이 auth 가 쿠키를 읽는다
              (auth 인자 headers, mext.md §4)
미결:         다른 출처 호출의 CORS (preflight OPTIONS · Access-Control-Allow-*). 지금 mext 서버는 POST 외 메서드에 405 를 주고 CORS 헤더를
              보내지 않는다 → 브라우저의 다른 출처 직접 호출은 실패한다. 같은 출처 연결로 쓴다
```
