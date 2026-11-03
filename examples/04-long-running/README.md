# 04-long-running

오래 걸리는 명령어: `ctx.progress()` 로 진행률을 보고하고 `ctx.signal` 로 취소를 받는다. `instrumentation.ts` 로 관측 (register · onCommandError).

```text
04-long-running/
├── commands/
│   └── report.ts         # steps × delayMs 동안 실행. 단계마다 progress, 취소 = 정리 후 중단, --fail-at = 핸들러 예외
└── instrumentation.ts    # register() · onCommandError (stderr 줄. OpenTelemetry SDK 연결 위치)
```

```text
                ctx.progress()                         ctx.signal (취소)
CLI 로컬        stderr "[n/total] message"             Ctrl-C (SIGINT) → exit 130
CLI 원격        서버 progress → stderr (같은 형식)      Ctrl-C → 응답 스트림 종료 → 서버 핸들러 abort
MCP HTTP        notifications/progress (SSE)           응답 스트림 종료 (연결 끊기)
MCP stdio       notifications/progress                 notifications/cancelled
```

progress 는 요청에 `progressToken` 이 있을 때만 보낸다. 핸들러가 보고하지 않아도 서버가 15초마다 progress 를 보내 클라이언트 타임아웃 (TS SDK 60초) 을 넘기지 않는다.

## CLI

```bash
cd examples/04-long-running                 # npx mext = 루트 npm run build 후. 없이: npm run mext -- …

npx mext run report --steps 3 --delay-ms 200 --json
# stderr: instrumentation: register()       (instrumentation.ts, 프로세스당 1회)
#         [1/3] step 1
#         [2/3] step 2
#         [3/3] step 3
# stdout: { "steps": 3, "rows": ["row 1", "row 2", "row 3"] }

npx mext run report --steps 50              # 실행 중 Ctrl-C
# instrumentation: register()
# [1/50] step 1
# [2/50] step 2
# report: cancelled after 2/50 steps
# error: Interrupted.                       (exit 130)

npx mext dev                                # 다른 터미널 (npm run dev)
npx mext run --url http://127.0.0.1:3100/mcp report --steps 50   # Ctrl-C = 서버 쪽 "report: cancelled …"
```

## instrumentation.ts (관측)

Next.js `instrumentation.ts` 와 같은 역할. 프로젝트 루트에 두면 mext 가 찾는다.

```text
register()                 프로세스당 1회, 설정 · 명령어 import 전. mext dev (서버 자식마다) · mext start · mext run (로컬) · --stdio
onCommandError(error, info) 핸들러 예외 (응답 EXECUTION_ERROR). info = { command, transport (http · stdio · local), principal: { id, kind } }
                           검증 · 권한 오류 (MextError) · 취소 · 확인 대기는 오지 않는다. 응답 전에 await
```

```bash
npx mext run report --steps 3 --delay-ms 10 --fail-at 2 --json
# stderr: instrumentation: register()
#         [1/3] step 1
#         instrumentation: onCommandError report (local, local): report failed at step 2
#         { "code": "EXECUTION_ERROR", "message": "report failed at step 2" }      (exit 1)
```

MCP 로 같은 호출 (`"args":{"steps":3,"delayMs":10,"failAt":2}`) = `isError` + 같은 오류 본문, 서버 stderr 에 `onCommandError report (http, anonymous)`.

OpenTelemetry: `register()` 에서 SDK 를 시작한다 (이 예제는 의존성 없이 stderr 만).

```ts
// instrumentation.ts
import { registerOTel } from "@vercel/otel"            // 또는 @opentelemetry/sdk-node 의 NodeSDK
export function register() {
  registerOTel({ serviceName: "reports" })
}
```

`@opentelemetry/api` 가 설치되어 있으면 mext 가 명령어 실행마다 span `mext.command report` (`mext.command.id` · `mext.transport` · `mext.principal.kind`, 실패 = status ERROR + `mext.error.code`) 를 만든다. 인자 · 결과 · 토큰은 기록하지 않는다. MCP `params._meta.traceparent` = 부모 trace.

## dev → build → start

```bash
npx mext dev               # npm run dev. instrumentation.ts 변경도 감시 (서버 자식 교체 = register 다시)
npx mext build             # npm run build. .mext/instrumentation.js 로 번들
npx mext start             # npm run start. 시작 시 register 1회. --stdio = npm run start:stdio
```

결과 · progress · 취소 · onCommandError 는 `mext dev` 와 같다 (`tests/examples.test.ts`). `.mext/` 는 git 에 넣지 않는다.

## MCP (Streamable HTTP)

`_meta.progressToken` 이 있으면 응답이 `text/event-stream` (progress 알림 → 결과).

```bash
curl -sN http://127.0.0.1:3100/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: tools/call' \
  -H 'Mcp-Name: execute' \
  -H 'Mcp-Param-Command: report' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"execute",
       "arguments":{"command":"report","args":{"steps":3,"delayMs":200}},
       "_meta":{"progressToken":"p1",
                "io.modelcontextprotocol/protocolVersion":"2026-07-28",
                "io.modelcontextprotocol/clientCapabilities":{}}}}'
```

```text
event: message
data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"p1","progress":1,"total":3,"message":"step 1"}}
...
event: message
data: {"result":{...,"structuredContent":{"steps":3,"rows":["row 1","row 2","row 3"]},"resultType":"complete",...},"jsonrpc":"2.0","id":1}
```

취소: 같은 요청을 `"steps":50` 으로 보내고 Ctrl-C (curl 종료 = 스트림 종료). 서버 stderr 에 `report: cancelled after N/50 steps`.

stdio (`npx mext dev --stdio`) 는 같은 `tools/call` 을 한 줄 JSON 으로 stdin 에 쓰고, 취소는 다음 메시지:

```json
{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1,"reason":"user","_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}
```

## MCP 클라이언트 등록

```bash
npx mext mcp install --name reports
# claude mcp add --transport http reports http://127.0.0.1:3100/mcp
# claude mcp add reports -- npx mext dev --stdio
```
