# 03-auth-confirm

`mext.config.ts` 의 `auth` 함수 하나를 원격 CLI (`mext run --url`) 와 MCP 클라이언트가 함께 거친다. scopes 검사 · destructive 명령어 확인 (MRTR) · OAuth login.

```text
03-auth-confirm/
├── commands/
│   ├── whoami.ts            # readOnly, scopes 없음 → anonymous 도 실행
│   └── notes/
│       ├── _index.md
│       ├── list.ts          # readOnly, scopes notes:read
│       └── delete.ts        # destructive, requiresConfirmation, scopes notes:write
├── mext.config.ts           # app · auth · oauth
├── app.ts                   # ctx.app (메모리 저장소) · MextApp 타입 확장
└── auth/
    ├── token.ts             # 개발용 토큰 (HS256 JWT) 발급 · 검증
    ├── dev-server.ts        # 개발용 OAuth 인가 서버 (로그인 화면 없이 바로 승인)
    └── issue-token.ts       # npm run token
```

```text
요청 주체      Authorization 없음 = anonymous · 유효한 토큰 = token (scopes = 토큰 scope) · 잘못된 토큰 = 401
whoami         누구나
notes list     notes:read
notes delete   notes:write + 확인 (CLI = [y/N] · --yes, MCP = InputRequiredResult 후 재시도)
로컬 실행      mext run · mext dev --stdio = local 주체 (scopes ["*"]), auth 미사용
```

## 실행

```bash
cd examples/03-auth-confirm
npm run auth-server        # 터미널 1: 개발용 인가 서버 http://127.0.0.1:4000
npx mext dev               # 터미널 2: MCP 서버 http://127.0.0.1:3100/mcp
```

## CLI

로컬 (핸들러를 이 프로세스에서 실행, local 주체):

```bash
npx mext run whoami                       # id local:<OS 사용자>, scopes *
npx mext run notes list
npx mext run notes delete n1              # TTY = [y/N] 프롬프트, TTY 없음 = INPUT_UNAVAILABLE (exit 2)
npx mext run notes delete n1 --yes --json # { "deleted": "n1" }
```

원격 (서버의 auth · scopes 검사):

```bash
URL=http://127.0.0.1:3100/mcp
npx mext run --url $URL whoami                     # anonymous
npx mext run --url $URL notes list                 # PERMISSION_DENIED: requires scopes: notes:read (exit 77)
npx mext run --url $URL notes delete n1 --yes      # PERMISSION_DENIED + Run "mext login --url ..." (exit 77)

npx mext login --url $URL                          # 브라우저 → 인가 서버 → 토큰 저장 (서버 URL 별)
npx mext run --url $URL whoami                     # id demo-user, scopes notes:read notes:write
npx mext run --url $URL notes delete n1            # [y/N] 프롬프트 → 서버 재시도
npx mext run --url $URL notes delete n2 --yes --json

# API 토큰 (CI 등): MEXT_TOKEN 이 저장된 토큰보다 우선
MEXT_TOKEN=$(npm run -s token -- notes:read) npx mext run --url $URL notes delete n1 --yes
# → PERMISSION_DENIED: requires scopes: notes:write (held: notes:read)
MEXT_TOKEN=bad npx mext run --url $URL whoami      # UNAUTHENTICATED (401) · login 안내 (exit 77)
```

`mext login` 흐름: 보호 자원 메타데이터 (`/.well-known/oauth-protected-resource/mcp`) → 인가 서버 메타데이터 → 동적 클라이언트 등록 → PKCE (S256) + loopback redirect (`127.0.0.1`) → token (`resource` = 서버 URL). 토큰은 OS 키체인 (없으면 `~/.config/mext/credentials.json`, 0600) 에 서버 URL 별로 저장된다.

고객 CLI (`mext.config.ts` 의 `cli`): `mext build` 가 `.mext/cli/` (npm 패키지, 의존성 없음) 를 만든다. `mext run --url` 과 같은 원격 경로 · 출력 · exit code.

```bash
npx mext build                                     # .mext/cli/{package.json,bin.js,README.md}
node .mext/cli/bin.js help                         # 내장 manifest 로 help (오프라인 가능)
node .mext/cli/bin.js login                        # 토큰 저장 위치 = ~/.config/myapp · 키체인 "myapp credentials"
MYAPP_TOKEN=$(npm run -s token) node .mext/cli/bin.js notes delete n1 --yes --json
MYAPP_URL=https://staging.example.com/mcp node .mext/cli/bin.js whoami   # 서버 URL 변경
npm publish .mext/cli                              # 고객 배포 → myapp login · myapp notes list
```

## MCP (Streamable HTTP)

```bash
TOKEN=$(npm run -s token)                 # notes:read notes:write
mcp() {  # $1 = command, $2 = params JSON 추가 필드 (선택)
  curl -s http://127.0.0.1:3100/mcp \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -H 'MCP-Protocol-Version: 2026-07-28' \
    -H 'Mcp-Method: tools/call' \
    -H 'Mcp-Name: execute' \
    -H "Mcp-Param-Command: $1" \
    -H "Authorization: Bearer $TOKEN" \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"execute",
         "arguments":{"command":"'"$1"'","args":{"id":"n2"}}'"${2:-}"',
         "_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28",
                  "io.modelcontextprotocol/clientCapabilities":{"elicitation":{}}}}}'
}

mcp notes.delete
# {"result":{"resultType":"input_required","inputRequests":{"ask-0":{"method":"elicitation/create",
#   "params":{"mode":"form","message":"Run notes.delete with {\"id\":\"n2\"}? This command is destructive.",
#   "requestedSchema":{...,"required":["confirm"]}}}},...}}

mcp notes.delete ',"inputResponses":{"ask-0":{"action":"accept","content":{"confirm":true}}}'
# {"result":{...,"structuredContent":{"deleted":"n2"},"resultType":"complete",...}}
```

재시도 = 같은 `arguments` + `inputResponses` (새 JSON-RPC id 여도 됨). 서버는 재시도마다 auth · scopes · 입력을 다시 검사한다. `clientCapabilities` 에 `elicitation` 이 없으면 확인을 요청할 수 없어 `INPUT_UNAVAILABLE`.

토큰 없이 = anonymous (`notes.delete` → `PERMISSION_DENIED`, reason anonymous). 잘못된 토큰 = HTTP 401 + `WWW-Authenticate: Bearer error="invalid_token", resource_metadata="…"`.

## MCP 클라이언트 등록

```bash
npx mext mcp install --name notes
# claude mcp add --transport http notes http://127.0.0.1:3100/mcp
# claude mcp add --transport http notes http://127.0.0.1:3100/mcp --header "Authorization: Bearer <token>"
```

OAuth 를 지원하는 클라이언트는 헤더 없이 등록해도 같은 보호 자원 메타데이터로 인가 서버를 찾는다.

## 실제 인가 서버 연결

`auth/dev-server.ts` · `auth/token.ts` 는 개발용이다. 도입 프로젝트는 두 군데만 바꾼다.

```ts
// mext.config.ts
import { createRemoteJWKSet, jwtVerify } from "jose"
import { ANONYMOUS, defineConfig, unauthenticated } from "@obov/mext"

const ISSUER = "https://auth.example.com"                    // 인가 서버 issuer (Auth0 · Keycloak · Cognito …)
const RESOURCE = "https://api.example.com/mcp"               // 이 MCP 서버의 공개 URL
const jwks = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks.json`))

export default defineConfig({
  async auth({ authorization }) {
    if (authorization === undefined) return ANONYMOUS
    try {
      const { payload } = await jwtVerify(authorization.replace(/^Bearer\s+/i, ""), jwks, { issuer: ISSUER, audience: RESOURCE })
      return { id: String(payload.sub), kind: "token", scopes: String(payload.scope ?? "").split(" ").filter(Boolean), claims: payload }
    } catch {
      throw unauthenticated("invalid_token")
    }
  },
  oauth: {
    authorizationServers: [ISSUER],
    scopesSupported: ["notes:read", "notes:write"],
    resource: RESOURCE,                                       // 프록시 · TLS 뒤에서는 공개 URL 지정
  },
})
```

인가 서버 요구사항 (MCP authorization): RFC 8414 메타데이터, PKCE S256, `resource` 파라미터 (RFC 8707) 를 토큰 `aud` 로, loopback redirect (`http://127.0.0.1:<임의 포트>/callback`) 허용, 동적 클라이언트 등록 또는 `mext login --client-id <id>`.
