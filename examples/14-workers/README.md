# 14-workers

`mext build` 산출물 `.mext/handler.js` 를 Cloudflare Workers 에 그대로 배포한다. Workers 전용 코드 · 분기 없이 같은 명령어 파일이 Node (`mext dev` · `mext start`) 와 Workers (`wrangler dev` · `wrangler deploy`) 에서 같은 응답을 낸다.
명령어 2개 (`greet` · `send`, `ctx.ask` 2라운드) · route 1개 (`/hello`, `ctx.publicUrl`) · auth (Bearer 데모 토큰) · OAuth 보호 자원 메타데이터 · `server.publicUrl` (환경변수) · `MEXT_SECRET` (Workers secret). 사양: [specs/mext.md §10.1](../../specs/mext.md).

```text
14-workers/
├── commands/
│   ├── greet.ts          # readOnly, scopes 없음 → anonymous 도 실행
│   └── send.ts           # scopes messages:write. ctx.ask 2번 (서명 입력 → 확인) = MRTR 2라운드
├── routes/
│   └── hello.ts          # GET /hello → ctx.publicUrl · MCP 주소
├── mext.config.ts        # auth (Bearer DEMO_TOKEN) · oauth · server.publicUrl (PUBLIC_URL 이 있을 때만)
├── wrangler.jsonc        # main = .mext/handler.js · nodejs_compat · compatibility_date
├── .mext/                # mext build 산출물 (git 제외). wrangler 가 여기서 번들한다
└── .dev.vars             # wrangler dev 용 로컬 비밀 (직접 만든다, git 제외)
```

```text
요청 주체      Authorization 없음 = anonymous · Bearer <DEMO_TOKEN> = demo-user (scopes messages:write) · 그 외 = 401
greet          누구나
send           messages:write. MCP = 서명 입력 → 확인 (InputRequiredResult 2번), CLI = 프롬프트 (TTY 없음 = INPUT_UNAVAILABLE)
환경변수       DEMO_TOKEN    데모 토큰. 없음 = demo-workers-token (공개 값, 로컬 전용). 배포 전에 secret 으로 바꾼다
               PUBLIC_URL    공개 origin (커스텀 도메인 · 프록시 뒤). 없음 = 요청 URL origin
               MEXT_SECRET   ctx.ask requestState 서명 키 (32바이트 이상). Workers 에서 필수 (아래 "지원 범위 · 제약")
```

Workers 에서는 vars · secret (텍스트 바인딩) 이 `process.env` 로 들어온다 (`nodejs_compat` + `compatibility_date` ≥ 2025-04-01). 그래서 설정 · 명령어는 Node 와 같은 `process.env.X` 를 읽는다.

## 준비

```bash
npm install && npm run build                  # 저장소 루트에서 (workspace · npx mext 가 쓰는 dist bin)
cd examples/14-workers                        # npm run build 없이: npx mext … 대신 npm run mext -- …
```

wrangler 는 예제 의존성에 넣지 않는다 (설치 크기 · CI). 필요할 때 `npx wrangler@4 …` 로 받는다 (package.json scripts `dev:worker` · `deploy` 도 같다).
wrangler 4.173 은 Node >= 22.19 가 필요하다 (`npm view wrangler engines`). mext 자체는 Node >= 22.18.

## CLI

```bash
npx mext run greet Ada                        # message  Hello, Ada.
npx mext run greet Ada --excited --json       # { "message": "Hello, Ada!" }
npx mext run send ada "Deployed to Workers"   # TTY = 서명 · [y/N] 프롬프트
```

원격 (Node 서버 또는 배포된 Worker 를 같은 CLI 로 호출):

```bash
URL=http://127.0.0.1:3340/mcp                 # 배포 뒤: https://mext-example-14-workers.<계정>.workers.dev/mcp
npx mext run --url $URL greet Ada --json
npx mext run --url $URL send ada hi           # PERMISSION_DENIED (anonymous, exit 77)
MEXT_TOKEN=demo-workers-token npx mext run --url $URL send ada hi   # TTY = 프롬프트 → 서버 재시도
```

## 로컬 실행 (Node)

```bash
npx mext dev                                  # npm run dev. http://127.0.0.1:3340/mcp · /hello
npx mext build                                # npm run build. .mext/ (manifest.json · server.js · handler.js · commands/ · routes/)
MEXT_SECRET=$(openssl rand -hex 32) npx mext start   # npm run start. .mext/ 만 사용. PUBLIC_URL · DEMO_TOKEN 도 실행 시 환경변수
```

```text
Built .mext/ (2 commands, buildId …)

  Command  Safety    Scopes
  greet    readOnly  -
  send     write     messages:write

  Route   Methods  Auth  Origin  Body
  /hello  GET      -     -       -

Start: node .mext/server.js [--stdio]
```

## 로컬 실행 (Workers 런타임, wrangler dev)

`wrangler dev` 는 로컬 `workerd` 프로세스로 실행한다 (Cloudflare 로그인 · 네트워크 불필요). `.mext/handler.js` 를 쓰므로 빌드가 먼저다.

```bash
printf 'MEXT_SECRET=%s\n' "$(openssl rand -hex 32)" > .dev.vars   # 로컬 비밀 (git 제외). DEMO_TOKEN=… 도 여기 적을 수 있다
npm run dev:worker                            # = mext build && wrangler dev. http://localhost:8787/mcp · /hello
npx wrangler@4 dev --var PUBLIC_URL:https://mcp.example.com   # 공개 URL 지정 확인 (/hello · 401 의 resource_metadata 가 바뀐다)
```

설치된 workerd 가 `compatibility_date` 보다 오래되면 wrangler 가 경고하고 지원하는 최신 날짜로 낮춰 실행한다 (`Falling back to …`). wrangler 를 올리면 사라진다.
`.mext/` 를 다시 빌드하면 `wrangler dev` 가 다시 번들한다.

## 배포 (Cloudflare Workers)

```bash
npx wrangler@4 login                            # 브라우저로 Cloudflare 계정 연결 (1회)
openssl rand -hex 32 | npx wrangler@4 secret put MEXT_SECRET   # 필수. 모든 isolate 가 같은 키를 쓴다
npx wrangler@4 secret put DEMO_TOKEN            # 공개 데모 값 (demo-workers-token) 대신 쓸 토큰
npm run deploy                                # = mext build && wrangler deploy. https://mext-example-14-workers.<계정>.workers.dev
```

```text
main                 .mext/handler.js. wrangler (esbuild) 가 handler.js 가 정적으로 참조하는 manifest · 명령어 · route 모듈과 @obov/mext · zod 를 한 번들로 묶는다
compatibility_flags  ["nodejs_compat"] 필수 (mext 가 node:crypto · node:fs 등 node 내장 모듈을 쓴다). 없으면 번들 단계에서 node 내장 모듈을 해석하지 못한다
compatibility_date   새 Worker 는 만든 날짜를 적는다. mext 는 하한을 강제하지 않는다. 이 예제 = 2026-12-09
PUBLIC_URL           커스텀 도메인 · 프록시 뒤에서만 wrangler.jsonc 의 "vars" 에 적는다. *.workers.dev 그대로면 필요 없다 (요청 URL origin = https://…workers.dev)
비밀                 wrangler.jsonc · git 에 적지 않는다. wrangler secret put (배포) · .dev.vars (로컬)
```

한도 (참고, Cloudflare 문서 2026-12 기준): 스크립트 64 MiB · 시작 (전역 실행) CPU 1초 · 메모리 128 MB · 요청 CPU Free 10ms · Paid 기본 30초.

## MCP (Streamable HTTP, 2026-07-28)

`URL` = `http://127.0.0.1:3340` (mext dev · start), `http://localhost:8787` (wrangler dev), `https://mext-example-14-workers.<계정>.workers.dev` (배포). 응답은 세 곳이 같다.

```bash
URL=http://localhost:8787
TOKEN=demo-workers-token
mcp() {  # $1 = command, $2 = args JSON, $3 = params 추가 필드 (선택). TOKEN 이 비면 Authorization 없음 (anonymous)
  local auth=(); [ -n "$TOKEN" ] && auth=(-H "Authorization: Bearer $TOKEN")
  curl -s $URL/mcp \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -H 'MCP-Protocol-Version: 2026-07-28' \
    -H 'Mcp-Method: tools/call' \
    -H 'Mcp-Name: execute' \
    -H "Mcp-Param-Command: $1" \
    "${auth[@]}" \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"execute",
         "arguments":{"command":"'"$1"'","args":'"$2"'}'"${3:-}"',
         "_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28",
                  "io.modelcontextprotocol/clientCapabilities":{"elicitation":{}}}}}'
}

mcp greet '{"name":"Ada"}'
# {"result":{...,"structuredContent":{"message":"Hello, Ada."},"resultType":"complete"},...}
```

`ctx.ask` 2라운드 (MRTR). 라운드마다 같은 `arguments` 로 재시도하고, 2라운드부터 앞 응답의 `requestState` 를 함께 보낸다:

```bash
mcp send '{"to":"ada","text":"hi"}'
# {"result":{"resultType":"input_required","inputRequests":{"ask-0":{"method":"elicitation/create",
#   "params":{"mode":"form","message":"Sign the message to ada","requestedSchema":{...,"required":["signature"]}}}},...}}

mcp send '{"to":"ada","text":"hi"}' ',"inputResponses":{"ask-0":{"action":"accept","content":{"signature":"Ada L."}}}'
# {"result":{"resultType":"input_required","inputRequests":{"ask-1":{...,"message":"Send \"hi\" to ada as Ada L.?",...}},
#   "requestState":"m1.eyJ…",...}}

mcp send '{"to":"ada","text":"hi"}' ',"inputResponses":{"ask-1":{"action":"accept","content":{"confirm":true}}},"requestState":"m1.eyJ…"'
# {"result":{...,"structuredContent":{"to":"ada","text":"hi","signature":"Ada L.","sentBy":"demo-user"},"resultType":"complete"},...}
```

`requestState` = `MEXT_SECRET` 으로 서명한 앞 라운드의 답. 재시도가 다른 isolate (또는 재시작한 `wrangler dev`) 로 가도 같은 `MEXT_SECRET` 이면 검증된다. 없으면 `INVALID_ARGUMENT` (`invalid_request_state`).

인증 · 보호 자원 메타데이터 · route:

```bash
TOKEN= mcp send '{"to":"ada","text":"hi"}'    # 토큰 없음 = anonymous → PERMISSION_DENIED (reason anonymous, required_scopes messages:write)

curl -si $URL/mcp -X POST -H 'Authorization: Bearer bad' -H 'Content-Type: application/json' -d '{}' | grep -i www-authenticate
# WWW-Authenticate: Bearer error="invalid_token", resource_metadata="http://localhost:8787/.well-known/oauth-protected-resource/mcp"

curl -s $URL/.well-known/oauth-protected-resource/mcp
# {"resource":"http://localhost:8787/mcp","authorization_servers":["https://auth.example.com"],"bearer_methods_supported":["header"],"scopes_supported":["messages:write"]}

curl -s $URL/hello -H 'X-Forwarded-Host: evil.example'
# {"hello":"mext on Workers","publicUrl":"http://localhost:8787/","mcp":"http://localhost:8787/mcp"}
```

공개 URL = `server.publicUrl` (PUBLIC_URL) > 요청 URL origin. `X-Forwarded-*` · `Forwarded` 헤더는 보지 않는다. PUBLIC_URL=`https://mcp.example.com` 이면 `resource_metadata` · `resource` · `/hello` 가 모두 `https://mcp.example.com` 기준이 된다.

## MCP 클라이언트 등록

```bash
claude mcp add --transport http workers https://mext-example-14-workers.<계정>.workers.dev/mcp \
  --header "Authorization: Bearer <DEMO_TOKEN>"
claude mcp add --transport http workers-local http://localhost:8787/mcp   # wrangler dev (anonymous = greet 만)
npx mext mcp install --name workers           # mext dev 주소 기준 안내 (설정 파일은 쓰지 않음)
```

이 예제의 인가 서버 (`https://auth.example.com`) 는 자리 표시다. 실제 OAuth 연결은 [03-auth-confirm](../03-auth-confirm/README.md) 의 "실제 인가 서버 연결" 과 같다 (Workers 에서는 `jose` 같은 Web Crypto 기반 검증을 쓴다).

## 지원 범위 · 제약

Workers 는 요청마다 다른 isolate 에서 실행될 수 있다. 메모리 상태 · 타이머는 그 isolate 안에서만 유효하고, 응답 뒤 실행은 `waitUntil` (약 30초) 뿐이다.

```text
지원 대상 (§10.1)
MCP              initialize · server/discover · tools/list · tools/call · progress SSE · subscriptions/listen ack
HTTP             HTTP API (api) · routes/ · OpenAPI 문서
인증             auth · OAuth 보호 자원 메타데이터 · 401 resource_metadata · server.publicUrl · ctx.publicUrl (전달 헤더 불신)
MRTR · 승인      ctx.ask · approval ask/client. MEXT_SECRET 필수: 없으면 isolate 마다 키가 달라 다른 isolate 로 간 재시도가 서명 검증에 실패
Feedback         feedback 명령어 · ref 영수증. MEXT_SECRET 권장: 없으면 다른 isolate 의 ref 가 무효 (보고는 남고 실패 정보 연결이 빠진다).
                 rate limit 은 isolate 별

아직 지원하지 않음 (Workers 에서의 동작)
URL 승인 · state  memoryState 는 isolate 별 → 다른 isolate 에서 대기 요청 · grant 를 못 찾는다.
                 원자적 take 를 가진 외부 store (Durable Objects · D1) 를 MextStore 로 넣으면 동작 가능 (검증 전). KV 는 부적합 (최종 일관성 · take 없음)
Tasks            waitUntil 이 약 30초 뒤 끝난다 → 긴 task 는 중단, 상태가 isolate 메모리면 다른 isolate 에서 TASK_LOST
자원 갱신 구독   ctx.resourceUpdated · bus 가 다른 요청 (isolate) 의 listen 스트림에 닿지 않는다
MCP Events       callback 전달이 node:https 의 lookup 고정 연결을 쓴다 (workerd 미구현) · 상주 전달 worker 가 필요하다
OTel span        자동 연결이 변수 specifier 동적 import 라 번들되지 않는다 = span 없음 (no-op)
화면 · 소스맵    .mext/ui/*.html (MCP Apps) · feedback view 소스맵 = 폴더 URL 이 없는 런타임에서는 제공하지 않는다
대상 아님        stdio · mext start · mext dev · mext inspect · server.js (Node 전용). 로컬 개발은 mext dev, Workers 확인은 wrangler dev
```
