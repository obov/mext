# 03-auth-confirm

`mext.config.ts` 의 `auth` 함수 하나를 원격 CLI (`mext run --url` · 고객 CLI `myapp`) 와 MCP 클라이언트가 함께 거친다. scopes 검사 · destructive 명령어 확인 (MRTR) · OAuth login · 고객 CLI 빌드 · 배포.

```text
03-auth-confirm/
├── commands/
│   ├── whoami.ts            # readOnly, scopes 없음 → anonymous 도 실행
│   └── notes/
│       ├── _index.md
│       ├── list.ts          # readOnly, scopes notes:read
│       └── delete.ts        # destructive, requiresConfirmation, scopes notes:write
├── mext.config.ts           # app · auth · oauth · cli (고객 CLI myapp)
├── app.ts                   # ctx.app (메모리 저장소) · MextApp 타입 확장
├── .mext/                   # mext build 산출물 (git 제외). cli/ = 고객 CLI npm 패키지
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
cd examples/03-auth-confirm # npx mext = 루트 npm run build 후. 없이: npm run mext -- …
npm run auth-server        # 터미널 1: 개발용 인가 서버 http://127.0.0.1:4000
npx mext dev               # 터미널 2: MCP 서버 http://127.0.0.1:3100/mcp (npm run dev)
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

`mext login` 흐름: 보호 자원 메타데이터 (`/.well-known/oauth-protected-resource/mcp`) → 인가 서버 메타데이터 → 동적 클라이언트 등록 → PKCE (S256) + loopback redirect (`127.0.0.1`) → token (`resource` = 서버 URL). 토큰은 OS 키체인 (없으면 · `MEXT_NO_KEYRING=1` 이면 `~/.config/mext/credentials.json`, 0600) 에 서버 URL 별로 저장된다. `mext logout --url $URL` = 인가 서버 `revocation_endpoint` 가 있으면 폐기 후 삭제.

headless (SSH · 컨테이너 · CI) 로그인:

```bash
npx mext login --url $URL --no-browser             # 브라우저를 열지 않고 authorize URL 만 stderr 출력. SSH · DISPLAY 없음은 자동
# → 다른 기기 브라우저에서 URL 열기 → 승인 후 주소창의 redirect URL (http://127.0.0.1:…/callback?code=…) 을
#   "Redirect URL:" 프롬프트에 붙여넣기 (loopback 이 닿지 않을 때). loopback 수신과 먼저 온 쪽 사용
npx mext login --url $URL --device                 # device flow (인가 서버 메타데이터에 device_authorization_endpoint 가 있을 때)
npm run -s token | npx mext login --url $URL --with-token   # API key 를 stdin 한 줄로 저장 (tools/list 로 확인)
```

개발용 인가 서버 (`auth/dev-server.ts`) 는 device flow 를 제공하지 않는다.

## dev → build → start

```bash
npx mext dev               # npm run dev. 개발: commands/ · mext.config.ts 감시
npx mext build             # npm run build. .mext/ (서버) + .mext/cli/ (고객 CLI)
npx mext start             # npm run start. 운영: .mext/ 만 사용. AUTH_ISSUER · AUTH_SECRET · PORT 는 실행 시 환경변수
```

```text
Built .mext/ (3 commands, buildId …)

  Command       Safety                 Scopes
  notes.delete  destructive · confirm  notes:write
  notes.list    readOnly               notes:read
  whoami        readOnly               -

Start: node .mext/server.js [--stdio]
Customer CLI: .mext/cli/ (myapp@0.0.0, bin myapp, bundled, … KB). Publish: npm publish .mext/cli
```

`.mext/` 는 git 에 넣지 않는다 (산출물).

## 고객 CLI (myapp)

`mext.config.ts` 의 `cli: { bin: "myapp", url }` → `mext build` 가 `.mext/cli/` 를 만든다. 의존성 없는 npm 패키지 (`package.json` · 번들된 `bin.js` · `README.md`). 핸들러 · 서버 코드 · 서버 비밀 없음, 원격 실행만.
결과 · 오류 본문 · exit code = `mext run --url` (같은 서버 · 같은 토큰). 차이는 login 안내 (`myapp login`) 와 환경변수 접두 (`MYAPP_`).

```bash
npm publish .mext/cli                              # 고객 배포 (packageName · version 은 cli 설정, 기본 = bin · package.json version)

# 고객
npm install -g myapp
myapp help                                         # 내장 manifest 로 help (오프라인 가능)
myapp login                                        # OAuth. --no-browser · --device · --with-token (위와 같음)
myapp whoami                                       # id demo-user
myapp notes delete n1                              # [y/N] → 서버 재시도
myapp logout                                       # 토큰 폐기 · 삭제
myapp mcp install                                  # claude mcp add --transport http myapp <url> 안내
myapp --version
```

```text
MYAPP_TOKEN        API key (CI 등). 저장된 토큰보다 우선
MYAPP_URL          서버 URL 변경 (staging · 로컬 테스트). 기본 = cli.url
MYAPP_NO_KEYRING   키체인 대신 ~/.config/myapp/credentials.json (0600)
```

빌드 직후 로컬 확인 (npm publish 전):

```bash
npx mext start                                     # 터미널 2 (npm run auth-server 는 터미널 1)
node .mext/cli/bin.js login                        # cli.url = http://127.0.0.1:3100/mcp
MYAPP_TOKEN=$(npm run -s token) node .mext/cli/bin.js notes delete n1 --yes --json
MYAPP_URL=https://staging.example.com/mcp node .mext/cli/bin.js whoami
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
