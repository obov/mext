# client — 타입 client (`@obov/mext/client`)

웹 앱 · 서버 · 스크립트가 mext 서버의 명령어를 함수처럼 호출하는 client. 별도 HTTP 경로가 아니라 기존 `POST /mcp` (mext.md §6) 를 쓴다.
고객 CLI (mext.md §5) 와 같은 원격 호출 코드 (`remote/client.ts` · `client/task.ts` · `client/manifest.ts`) 위에 얇은 계층을 둔다.
버전을 고정한 HTTP API 호출 (HTTP 모드) · 런타임 입력 · 출력 검사 = specs/http.md §11. 이 문서의 MCP 모드는 그대로다.
호출 상태 기계 (`@obov/mext/action`) · React 어댑터 (`@obov/mext/react`) = specs/http.md §12. 입력 = 이 문서의 MextClient (두 모드 공통).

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
  extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },   // 선택. clientCapabilities.extensions 에 더할 선언 (MCP 모드). 없음 = 지금 요청 그대로
  fetch,                                     // 선택. 기본 = 전역 fetch
  version: "v2",                             // 선택. 있으면 HTTP 모드 (url = HTTP API 기준, http.md §11). 없음 = MCP 모드 (이 문서)
  schemas,                                   // 선택. 런타임 검사용 JSON Schema (mext.schemas.gen.ts, http.md §10)
  validate: "both",                          // 선택. "input" | "output" | "both" | false. 기본 = 개발 both · 운영 input (schemas 있을 때만)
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
              전송 실패 = details.transport = { kind, status? }. code 는 REMOTE_ERROR 그대로 (새 code 없음), 호출 코드가 메시지 문자열 없이 구분한다
                connect  연결 자체 실패 (연결 거부 · DNS · TLS). HTTP 응답 없음 → status 없음
                http     JSON-RPC 가 아닌 HTTP 응답 (예: 502 HTML) · JSON-RPC 응답 형식 위반 (JSON-RPC 객체 아님 · id 불일치 · result 없음). status = HTTP 상태, CallError.status 도 같은 값
                stream   응답 스트림 (SSE) 이 끝났거나 끊김 (ack 전 종료 · 응답 없이 종료 · ack 뒤 읽기 오류). 응답을 받은 뒤라 status = 그 응답의 HTTP 상태 (200 일 수 있다), CallError.status 도 같은 값
                (kind 없음) HTTP 로 받은 JSON-RPC 결과가 mext 규약과 다름 (help · task 결과 형식 · 미지원 input 요청 · dispatcher 도구 없음) = transport 없이 REMOTE_ERROR
              호출 · 구독 ack 전 reject · ack 뒤 closed error 모두 같다. details.rpc · details.task 는 이 필드와 따로 (전송 실패에는 없다)
INPUT_UNAVAILABLE   client 생성: onInput 없이 입력 요청을 받음 · 라운드 상한 초과. details.requests = 받은 요청
INVALID_ARGUMENT    schemas 입력 검사 실패 (보내기 전). 서버와 같은 details + details.source "client" (http.md §11)
RESPONSE_MISMATCH   schemas 출력 검사 실패 (받은 뒤). details.issues. 원인 = 서버 · 생성 파일 불일치 (http.md §11)
취소           signal.reason (CallError 아님)
```

### 2.4 자원 갱신 구독

```ts
const sub = await client.subscribe(["docs://readme", "users://usr_1/profile"], {
  onUpdate: ({ uri }) => refetch(uri),       // notifications/resources/updated 마다
  signal,                                    // 선택. abort = close()
  idleTimeoutMs: 45_000,                     // 선택. 무수신 시간 제한 (아래 keepalive)
  reconnect: true,                           // 선택. 자동 재연결 opt-in (아래 reconnect). 미지정 = 없음
})
sub.resources                                // 서버가 받아들인 URI (ack). reconnect 사용 시 최신 ack
sub.close()                                  // 스트림 종료
const end = await sub.closed                 // { reason: "client" } · { reason: "server" } · { reason: "error", error: CallError }
```

```text
요청          POST /mcp subscriptions/listen { notifications: { resourceSubscriptions: uris } } 1회. 응답 SSE 스트림을 열어 둔다 (mext.md §12.5)
              subscribe 1회 = 스트림 1개. URI 를 바꾸려면 새로 subscribe 하고 이전 것을 close
resolve       첫 메시지 notifications/subscriptions/acknowledged 를 받은 때. resources = ack 의 resourceSubscriptions (요청 순서 · 중복 제거)
              subscribe: true 자원이 아니거나 scopes 가 없는 URI 는 오류 없이 빠진다 (서버 판정). 하나도 없으면 [] (서버는 곧 스트림을 닫는다)
ack 전 실패    reject. 401 = CallError UNAUTHENTICATED · JSON-RPC 오류 · 연결 실패 = REMOTE_ERROR (§2.3) · ack 전 abort = signal.reason
onUpdate      ({ uri }) = notifications/resources/updated 마다. 알림 순서 그대로. 콜백 예외는 스트림에 영향 없음
              close · abort 뒤에는 부르지 않는다
closed        스트림이 끝나면 resolve (reject 하지 않는다)
              client = close() · signal abort
              server = 서버의 완료 result · 스트림 정상 종료 (서버 종료 · 배포 · mext dev 재시작 · closeSubscriptions)
              error = ack 뒤 연결 오류 (error = CallError REMOTE_ERROR)
              reconnect 사용 시 = 아래 reconnect 의 closed
재연결        reconnect 미지정 · false = 자동 재연결 없음. server · error 이후 다시 받으려면 호출 코드가 subscribe 를 다시 부른다
              끊긴 동안의 갱신은 다시 보내지 않는다 → 재구독 후 자원을 한 번 다시 읽는다
              opt-in 자동 재연결 = 아래 reconnect (MCP 모드 전용. 기본 on 아님)
keepalive     서버 15초 주석은 알림으로 전달하지 않고 버린다. 대신 수신 시각만 기록한다 (주석 · 알림 · 모든 수신 바이트)
              sub.lastActivityAt = 마지막 수신 시각 (Date.now() 와 같은 epoch ms, ack 시점부터). 호출 코드가 now - lastActivityAt 로 멈춘 스트림을 직접 판단한다
              idleTimeoutMs (선택) = 이 시간 동안 아무것도 오지 않으면 스트림을 닫는다. closed = { reason: "error", error } (CallError REMOTE_ERROR,
              details.transport = { kind: "stream", status } — 새 kind 없음). ack 전 초과 = subscribe reject (같은 오류). 양수, 최대 2^31-1 ms 만 (무효 · 초과 = TypeError, clamp 안 함)
              미지정 = client 쪽 무응답 시간 제한 없음 (기본 동작 그대로). keepalive 주기는 서버 값이라 client 에 박지 않는다 — 값은 호출 코드가 서버 주기보다 넉넉히 정한다
              프록시의 읽기 시간 제한이 더 짧으면 그 값에 끊긴다 (= server · error)
listChanged   요청하지 않는다 (mext 서버는 ack 에서 항상 뺀다, mext.md §12.5)
```

#### reconnect — 선택적 자동 재연결

호출 코드마다 반복되는 재구독 루프 (백오프 · 재구독 직후 재읽기 · 상태 표시) 를 줄이는 opt-in 범용 primitive. 주소 재해석 · 기기 이탈 같은 도입 프로젝트 고유 정책은 `target` · `shouldRetry` hook 으로만 둔다. HTTP 모드 subscribe 는 지금처럼 미지원.

```ts
reconnect?: boolean | ReconnectOptions       // true = 아래 기본값 전부. 미지정 · false = 재연결 없음 (위 계약 그대로)

type ReconnectOptions = {
  initialDelayMs?: number                    // 500
  maxDelayMs?: number                        // 30_000
  multiplier?: number                        // 2
  jitter?: boolean                           // true
  maxAttempts?: number                       // Infinity. 연속 재구독 시도 상한 (0 = 재시도 안 함)
  shouldRetry?: (error: CallError) => boolean
  target?: (info: { attempt: number }) =>
    { url?: string; headers?: Record<string, string> } | Promise<{ url?: string; headers?: Record<string, string> }>
  onResubscribe?: (info: { resources: string[]; attempt: number }) => void
  onStatus?: (status: ReconnectStatus) => void
}
type ReconnectStatus =
  | { state: "connected" }                                                       // 재구독 ack 마다
  | { state: "reconnecting"; attempt: number; delayMs: number; cause: SubscriptionEnd }   // 끊김 · 시도 실패 뒤 대기 시작
// SubscriptionEnd = closed 의 값 ({ reason: "server" } · { reason: "error", error }). 최종 종료는 status 가 아니라 closed 로만 알린다
```

```text
백오프        delayMs = min(maxDelayMs, initialDelayMs × multiplier^(attempt-1)). jitter = 그 값의 50~100% (equal jitter)
              attempt = 이번에 할 재구독 시도 번호. 끊김 직후 첫 시도 = 1, 시도 실패마다 +1, ack 성공 시 초기화
              maxAttempts = 0 이상 정수 또는 Infinity (기본). 시도 n 직전 n > maxAttempts 면 재시도 없이 종료 (reconnecting 을 내지 않음), closed = 마지막 끊김. 0 = 재시도 안 함
              알려진 한계: ack 직후 반복 종료는 attempt 가 매번 초기화돼 백오프가 커지지 않는다 (의도. 호출 코드가 onStatus · shouldRetry 로 제어)
옵션 검증      subscribe 호출 시 요청 전. 무효 = TypeError (clamp 안 함)
              initialDelayMs = 양의 유한수, ≤ 2^31-1
              maxDelayMs = 양의 유한수, ≤ 2^31-1, ≥ initialDelayMs
              multiplier = 유한수, ≥ 1
              maxAttempts = 0 이상 정수 또는 Infinity
              jitter = boolean
              shouldRetry · target · onResubscribe · onStatus = 함수
첫 subscribe  ack 전 실패 = 지금처럼 reject (재시도 없음). 호출 코드가 오류를 직접 받는다. reconnect 는 첫 ack 뒤부터 동작
재구독 요청    항상 처음 요청한 URI 목록 전체 (ack 로 축소하지 않음). 서버가 이전에 뺀 URI 도 다시 시도한다
              sub.resources = 최신 ack (재구독마다 갱신되는 getter)
빈 ack        ack 가 [] (첫 ack 포함) = 더 받을 자원 없음 → 재시도 없이 closed = { reason: "server" }. 첫 ack [] 는 지금처럼 subscribe resolve (resources = []) 뒤 closed server
closed        reconnect 사용 시 closed = 최종 종료만 (resolve 한 번). 중간 끊김은 onStatus reconnecting 으로만 알린다. 새 reason 없음 (3가지 그대로)
              client = close() · abort (백오프 대기 중 · 재구독 시도 중 포함. 대기 타이머 해제, 진행 중 요청 취소)
              close · abort 이후 onUpdate · onStatus · onResubscribe 모두 부르지 않는다. target 대기 중 · 재구독 요청 중 close = 즉시 closed client,
              늦게 온 target 결과 · ack 는 버리고 그 스트림은 닫는다
              server · error = 재시도 대상이 아니거나 maxAttempts 소진 시 마지막 끊김의 reason · error
재시도 대상    첫 ack 뒤 끊김 · 재구독 시도의 ack 전 실패에 같은 판정
              기본 = server 종료 · REMOTE_ERROR 중 details.transport 가 있는 것 (connect · stream · http 중 status 408 · 429 · 5xx)
              재시도 안 함 = UNAUTHENTICATED (401) · details.rpc 가 있는 JSON-RPC 오류 · transport 없는 REMOTE_ERROR · 그 밖의 code
              shouldRetry 를 주면 기본 판정 대신 그 결과 (server 종료는 CallError 가 없어 항상 재시도). 401 도 token 함수 갱신 뒤 재시도하려면 여기서 opt-in
              shouldRetry 예외 = false 취급 (재시도 안 함, closed = 그 끊김)
url · headers createClient 의 token · headers 함수는 지금처럼 요청 (시도) 마다 다시 불린다
              target 이 있으면 각 재구독 시도 직전에 불러 url · headers (client headers 위에 덮어씀) 를 그 시도에만 쓴다. 첫 subscribe 에는 부르지 않는다
              target 예외 = 재시도 중단, closed = { reason: "error", error }. error = CallError REMOTE_ERROR, details = { reconnect: { phase: "target" } }, cause = 던진 값
              (details.transport · details.rpc 없음으로 전송 오류와 구분. shouldRetry 에는 넘기지 않는다)
순서          재구독 ack = sub.resources 갱신 → onStatus connected → onResubscribe. reconnecting = 대기 타이머 시작과 함께 (target 호출 전)
onResubscribe 재구독 ack 마다 1회 ({ resources = 최신 ack, attempt = 성공한 시도 번호 (1 이상) }). 의미 = "이 자원들은 갱신을 놓쳤을 수 있다, 한 번 다시 읽어라"
              onUpdate 를 합성 호출하지 않는다. 첫 subscribe 의 ack 에는 부르지 않는다. 끊긴 동안의 갱신 재전송은 없다 (E2 범위 밖)
              콜백 예외는 스트림 · 재연결에 영향 없음 (onUpdate · onStatus 도 같다)
status        reconnecting.attempt = 곧 할 시도 번호 (위 백오프의 attempt)
idleTimeoutMs idle 초과 = 지금처럼 closed error (REMOTE_ERROR transport stream) → reconnect 사용 시 기본 재시도 대상
              타이머는 스트림마다 새로 시작. 재구독 시도의 ack 전 초과 = 그 시도 실패
              sub.lastActivityAt = 모든 스트림을 통틀어 마지막 수신 시각. 재연결 대기 중에는 갱신 없음
```

## 3. 타입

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
              types: { file, schemas } = 타입 파일 + 런타임 검사용 JSON Schema 파일 (http.md §10). api 설정이 있으면 Commands<"v1"> 버전별 타입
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

## 5. 브라우저에서 호출 — 같은 출처 연결

브라우저는 웹 앱과 같은 출처의 `/mcp` 를 호출한다. mext 서버는 CORS 응답 (preflight `OPTIONS` · `Access-Control-Allow-*`) 을 보내지 않는다 (결정).
다른 출처의 mext 서버를 브라우저에서 직접 호출하는 구성은 지원하지 않는다.

```ts
const client = createClient<Commands>({ url: "/mcp", token: () => session.accessToken })
```

연결 방법 두 가지. 둘 다 mext 쪽 경로는 `/mcp` 그대로다 (다른 경로로 받았으면 `/mcp` 로 바꿔 넘긴다).

```ts
// 1. 프록시: 웹 서버가 /mcp 요청을 mext 서버 (mext start · mext dev) 로 넘긴다
// Vite 개발 서버
export default defineConfig({ server: { proxy: { "/mcp": "http://127.0.0.1:3100" } } })

// Bun · Hono · Next.js route 등 Web 표준 서버: 요청을 그대로 다시 보낸다 (본문 · 헤더 · 취소 신호)
async function proxyMcp(request: Request): Promise<Response> {
  return fetch("http://127.0.0.1:3100/mcp", {
    method: request.method,
    headers: request.headers,          // Authorization · MCP-Protocol-Version · Mcp-* · Origin 을 지우지 않는다
    body: request.body,
    duplex: "half",
    signal: request.signal,            // 브라우저가 끊으면 mext 요청도 끊는다 (ctx.signal 취소)
  })                                   // 응답 = 스트림 그대로 반환 (text/event-stream 을 모으지 않는다)
}
```

```ts
// 2. 마운트: mext build 산출물의 fetch 처리기를 웹 서버 프로세스 안에서 부른다 (mext 서버 프로세스 없음, mext.md §10)
import mext from "./.mext/handler.js"

Bun.serve({ fetch: (request) => (new URL(request.url).pathname === "/mcp" ? mext.fetch(request) : app.fetch(request)) })
```

```text
프록시 주의     Authorization 헤더를 그대로 넘긴다 (지우면 anonymous 또는 401). 쿠키 세션이면 Cookie 도
               응답 text/event-stream = 버퍼링 · 압축 없이 흘려보낸다 (진행률이 끝에 한꺼번에 오거나, 취소가 서버에 닿지 않는다)
               mext 는 SSE 응답에 X-Accel-Buffering: no 를 붙인다 (nginx). 그 외 프록시는 버퍼링을 끈다
               클라이언트 연결 종료를 mext 요청 종료로 잇는다 (취소 = 응답 스트림 종료, mext.md §6)
               요청 본문 상한 = server.maxBodyBytes (기본 4 MiB, mext.md §6). 프록시의 상한 · 읽기 시간 제한이 더 작으면 그 값
Origin 검사     mext 는 요청의 Origin 헤더를 server.allowedOrigins 와 비교한다 (mext.md §6 보안). 요청의 Host 와 비교하지 않는다:
               같은 출처 요청인지 mext 는 알지 못한다 (프록시 · 마운트 모두)
               브라우저는 같은 출처 POST 에도 Origin (웹 앱 출처) 을 붙이고, 프록시는 그 값을 그대로 넘긴다
               allowedOrigins 미지정 = loopback 출처 (http://localhost:5173 등) 만 통과 → 개발은 설정 없이 동작
               배포 (https://app.example.com) = 403 "origin … is not allowed". server.allowedOrigins: ["https://app.example.com"] 을 적는다
               마운트 (handler.js) 도 같은 검사 · 같은 설정 (mext.config.ts 의 server.allowedOrigins)
               프록시가 Origin 을 지우면 검사를 건너뛴다 (Origin 없는 요청 = 통과). 브라우저가 아닌 호출 (서버 · CLI) 도 Origin 이 없다
               Origin 검사는 다른 사이트의 브라우저 요청을 막는 장치다. 지우지 말고 allowedOrigins 에 웹 앱 출처를 적는다
토큰            token 함수가 돌려준 값은 브라우저 메모리 · 요청 헤더에 있다. 쿠키 세션이면 token · headers 없이 auth 가 쿠키를 읽는다
               (auth 인자 headers, mext.md §4)
OAuth 메타데이터  프록시 · TLS 뒤에서는 server.publicUrl 을 공개 origin 으로 지정한다 (기본 = 요청 URL 기준). path 까지 바꿀 때만 oauth.resource
```

## 6. 후속 — 임의 이벤트 푸시 (설계 · 미채택)

자원 갱신 (§2.4) 이 아닌 서버 이벤트 (주문 상태 변경 · 작업 완료 알림 등) 를 값과 함께 받는 기능. 이 문서 범위 밖이고 아래는 채택 전 설계다.

```text
지금 가능한 방법  이벤트 = 자원. resources/events/<topic>.ts (subscribe: true · scopes) + 명령어 · route 의 ctx.resourceUpdated("events://<topic>")
                 → client.subscribe(["events://<topic>"]) → onUpdate 에서 자원을 다시 읽는다. 새 메커니즘 없음 · 값은 읽기로 받는다
후보 1 (MCP)     같은 listen 스트림에 값을 싣는다: notifications/resources/updated 의 _meta["dev.mext/event"] = 값
                 SDK 2.4 ServerEventBus 의 이벤트 종류 = list_changed 3종 · resource_updated 뿐이고 params 를 그대로 전달한다 (확인)
                 → 자원 갱신 알림에 값을 덧붙이는 방식만 SDK 변경 없이 가능. 별도 알림 메서드 (notifications/<custom>) 는 SDK listen router 밖
후보 2 (HTTP)    HTTP API (http.md) 채택 뒤 GET {basePath}/<ver>/events?topic=… = SSE. http.md §4.5 와 같은 형식:
                 event: <topic> · data: <JSON> · 15초 keepalive 주석 · X-Accel-Buffering: no · 연결 종료 = 구독 종료
                 정의 · 발행 = mext.md §11.3 의 defineEvent · ctx.emit 그대로 (이 후보의 별도 defineEvent { schema, scopes } 안은 대체됨, 2026-12-09).
                 client push 는 events 설정의 경로 하나로 opt-in (events.mcp 와 같은 자리). 권한 = §11.3 canReceive · external
권장             아래 '재검토' 의 E1 로 대체 (2026-12-09). 이전 권장 = 후보 1 (자원 갱신 알림에 값을 싣는다)
                 Q1 · Q2 는 아래 '재검토' 의 미결로 옮겼다. Q3 · Q4 = 해소 (mext.md §11.3: 권한 = scopes + 레코드별 canReceive, 정의 = defineEvent 객체 import)
```

pipint 검토에서 나온 보완 (G6 ~ G8). 설계만, 구현 보류 (별도 지시 전까지).

```text
G6 값 담은 푸시   후보 1 의 값 계산 위치 = 구독자 쪽 hook. 발행자가 값을 싣지 않는다 (발행자는 구독자의 권한을 모른다)
  (구독자 hook)  defineResource({ push: (uri, ctx) => 값 | undefined }) (선택). 갱신마다 구독 스트림 하나에 1회, ctx.principal = 그 구독자
                 반환값 = notifications/resources/updated 의 _meta["dev.mext/value"]. undefined = 값 없이 알림만 (지금과 같다)
                 예외 · 시간 초과 = 값 없이 알림 + onerror. 레코드별 권한 (Q3) = hook 이 구독자 기준으로 거른다
                 client = onUpdate({ uri, value? }). push 가 없는 자원 = value 없음 → 지금처럼 다시 읽는다
                 HTTP 모드 client.subscribe 는 없다 (http.md §11). 같은 정의를 후보 2 의 HTTP 스트림이 쓴다
G7 요청 밖 발행   명령어 · route 의 ctx.resourceUpdated 밖 (백그라운드 작업 · 다른 프로세스 · 큐 소비자) 에서 갱신을 알리는 방법을 문서로 고정
                 지금 동작 (0.7.1 코드 확인): 같은 프로세스 = ctx 없이 부를 공개 함수 없음. bus 가 있으면 채널 "mext:resource-updated" 에
                 JSON { "uri": <uri> } 를 publish 하면 모든 인스턴스의 listen 스트림에 전달된다 (bus 없음 = 같은 프로세스 스트림만)
                 제안 = @obov/mext 에서 resourceUpdated(state, uri) export (bus 채널 형식을 도입 프로젝트가 알 필요 없게).
                 채널 이름 · 메시지 형식 = mext.md §12.5 에 공개 계약으로 적는다 (G6 의 값은 싣지 않는다: 값은 구독자 hook 이 만든다)
G8 client.read    client.read(uri, options?) = resources/read 1회. 반환 = { contents: [{ uri, mimeType?, text? | blob? }] } (MCP 그대로)
                 + json() 편의: mimeType application/json 의 text 를 JSON.parse. 없는 자원 · scopes 부족 = CallError (mext.md §12.3 오류의 data 본문)
                 subscribe 의 onUpdate 뒤 다시 읽기용. MCP 모드 전용 (HTTP 모드 = 명령어로 읽는다)
```

재검토 (2026-12-09, MCP Events 정식화 뒤). 설계만, 구현 보류 (별도 지시 전까지). 위 '권장' 과 G6 를 아래로 대체하고 G7 · G8 은 범위를 좁혀 유지한다.

```text
판단 근거        G6 는 도메인 이벤트를 자원 갱신 알림에 얹는다. 자원 (현재 상태) 과 이벤트 (발생 사실) 를 섞고, 권한 · 외부 표현 ·
                 요청 밖 발행을 자원 쪽에 다시 만든다. mext.md §11.3 은 이것을 이미 이벤트 쪽에 갖췄다:
                 defineEvent · ctx.emit (정의 · 발행) · canReceive (구독자별 수신권, Q3) · external.data (구독자별 외부 표현) ·
                 createPublisher(store) (요청 밖 발행) · EventStore (eventId · 영속). HTTP API (http.md) 도 구현됐다 (후보 2 의 전제 충족)
E1 이벤트 푸시    G6 대체. client 이벤트 = §11.3 의 같은 defineEvent. 공개 = events 설정의 client 경로 하나로 opt-in
  (이벤트 경로)  (events.mcp 와 같은 자리, 키 이름은 구현 plan 에서 정한다). 경로별 공개 범위 · 수신권 · payload 는 §11.3 과 같은 규칙
                 수신 판정 = 스트림 하나 (= 구독자 principal) 마다 canReceive → external.data → external.schema 검증. 실패 = 그 구독자에게 안 보냄
                 전송 = HTTP 모드: 후보 2 SSE (event: <이름> · id: <eventId> · data: external). MCP 모드: 후보 1 의 listen 스트림
                 (SDK listen router 가 resource_updated 만 싣는 제약은 위 '후보 1' 그대로. 구현 plan 에서 SDK 확인 후 정한다)
                 client = client.events.on(defineEvent 결과 | 이름, (data, meta) => …). 타입 = external.schema (없으면 payload)
E2 전달 보장      기본 = 연결 중 최대 1회 (끊긴 동안 유실, 지금 자원 구독과 같다). durable store + eventId 가 있으므로
                 재연결 Last-Event-ID 재전송은 선택 기능 후보 (Q2). 웹훅 (§11.3) 의 Durable 보장을 client 스트림에 약속하지 않는다
G7 (유지 · 축소)  자원 갱신 전용. 이벤트의 요청 밖 발행은 createPublisher (§11.3) 로 해결됐으므로 G7 은 resourceUpdated(state, uri) 만 남긴다
G8 (유지)         그대로. 자원 읽기는 이벤트와 무관하다
관계              Linear MYA-47 (이 설계) · MYA-60 (T11 가상 callback 테스트 도구) = 같은 §11.3 정의를 받는 쪽 둘. 테스트 도구는 E1 과 함께
                 정하는 것이 중복이 적다 (통합 제안만, 범위 결정은 별도)
미결:            Q1 값 전달 필요 여부 = E1 로 대체 (이벤트는 값 자체가 사실이다). Q2 = E2 의 재전송 채택 여부. E1 의 MCP 모드 전송 방식 (SDK 확인)
```
