# 08-actions

사람과 에이전트가 같은 명령어를 쓰는 프로젝트. 누가 부르는지 (`ctx.caller`) 에 따라 보이는 명령어 (`expose`) · 실행 허용 (`authorize` · `scopes`) ·
승인 (`needsApproval`) 이 달라지고, 변경은 감사 이벤트로 남는다. `mext inspect` (웹 UI · CLI · 시나리오) 로 호출자를 바꿔 가며 확인한다.

```text
08-actions/
├── commands/
│   ├── whoami.ts            # ctx.caller (surface · actor · client) · ctx.principal
│   ├── posts/
│   │   ├── list.ts · get.ts # readOnly (anonymous 도 실행)
│   │   ├── create.ts        # scopes · audit (target · summary)
│   │   ├── update.ts        # needsApproval 조건식 (게시된 글만 승인 필요)
│   │   ├── review.ts        # expose (web · cli 에만) · authorize (사람 편집자만)
│   │   ├── publish.ts       # needsApproval: true
│   │   └── remove.ts        # destructive · requiresConfirmation
│   ├── admin/
│   │   ├── _policy.ts       # 폴더 정책: scopes · expose (web · cli) · needsApproval 을 admin/ 전체에
│   │   └── purge-drafts.ts  # 동작만. 권한 · 노출 · 승인은 _policy.ts 에서
│   ├── reports/build.ts     # task · ctx.progress · ctx.ask (형식을 묻는다)
│   └── audit/recent.ts      # audit.sink 가 모은 이벤트 조회 (사람 표면에만)
├── inspect/
│   ├── profiles.json        # 호출자 프로필 (토큰 = 환경변수 이름만)
│   └── scenarios/           # 1-surfaces · 2-approval · 3-agent
├── scripts/
│   ├── demo.ts              # npm run demo: mext dev + mext inspect ui
│   ├── mext.ts              # 데모 환경변수와 함께 mext 실행 (npm run inspect -- …)
│   └── client.ts            # 타입 client 호출 예 (npm run client)
├── demo-tokens.ts           # 데모 토큰 (공개 값)
├── mext.gen.ts              # 타입 client 용 생성 파일 (types: true)
├── app.ts                   # ctx.app: 글 · 감사 기록 (메모리)
└── mext.config.ts           # auth (토큰 → 주체) · approval.surfaces · audit.sink · state · types
```

## 호출자

`mext.config.ts` 의 `auth` 가 토큰을 주체로 바꾼다. 표면 · 행위자는 서버가 정하고, 클라이언트가 보낸 값 (clientInfo · 헤더) 으로는 정하지 않는다.

| 프로필 | 토큰 | 표면 | 행위자 | scopes | 비고 |
| --- | --- | --- | --- | --- | --- |
| `editor` | `demo-editor-token` | web | human `ada` | posts:write | 편집자 |
| `intern` | `demo-intern-token` | web | human `ivy` | posts:write | 검토 권한 없음 |
| `reader` | `demo-reader-token` | web | human `rin` | 없음 | 읽기 전용 |
| `agent` | `demo-agent-token` | mcp | agent `happy-bot` | posts:write | 에이전트 |
| `script` | `demo-script-token` | mcp | 미지정 | posts:write | 스크립트 · 원격 CLI |
| `anonymous` | 없음 | mcp | 미지정 | 없음 | readOnly 만 |

**이 토큰들은 예제에 공개된 데모 문자열이고 비밀이 아니다.** 이 예제 서버에서만 뜻이 있고 아무 권한도 지키지 않는다. 실제 토큰 검증은 [03-auth-confirm](../03-auth-confirm/README.md).
`inspect/profiles.json` 은 토큰 값 대신 환경변수 이름만 적는다 (`ACTIONS_EDITOR_TOKEN` …). `scripts/` 가 그 환경변수를 `demo-tokens.ts` 의 값으로 채워 실행한다.

```text
명령어            editor (web)        intern (web)        agent (mcp)             script (mcp)         anonymous
posts.review      실행                거부 (authorize)    없음 (UNKNOWN_COMMAND)   없음                 없음
posts.publish     확인 창 뒤 실행      확인 창 뒤 실행      거부 (human_required)    서버가 묻는다 (ask)   거부 (anonymous)
posts.update      초안 = 바로 · 게시된 글 = posts.publish 와 같다
audit.recent      실행                실행                없음                    없음                 없음
admin.*           확인 창 뒤 실행      확인 창 뒤 실행      없음                    없음                 없음
```

`admin/` 의 규칙은 `commands/admin/_policy.ts` 하나에 있다 (폴더 정책). 그 아래 명령어 파일은 scopes · expose · needsApproval 을 적지 않아도
같은 규칙을 받고, 명령어 파일이 규칙을 풀 수는 없다 (좁히기만). `mext build` 명령어 표의 Policy 열이 적용된 정책 파일을 보여 준다.

## 데모 실행

```bash
npm install                             # 저장소 루트, 1회
npm run demo -w examples/08-actions     # 또는: cd examples/08-actions && npm run demo
```

```text
demo: open http://127.0.0.1:4747/       ← 브라우저로 연다 (mext inspect ui)
demo:   server  http://127.0.0.1:3210/mcp
```

`Ctrl-C` = 서버 · UI 종료와 `.mext/dev/lock` 정리. 저장소는 메모리라 다시 띄우면 처음 상태 (글 p1 · p2 · p3).

```text
ACTIONS_DEV_PORT         서버 포트. 기본 3210 (Happy 봇의 mcp.toml 이 가리키는 주소. 바꾸면 봇 쪽 등록도 바꾼다)
ACTIONS_UI_PORT          웹 UI 포트. 기본 4747
MEXT_HAPPY_AGENT_ID      "봇에게 시키기" 가 지시할 Happy 봇의 agent ID
MEXT_HAPPY_SOCKET        Happy 데몬의 Unix socket. 기본 ~/.happy/agent/server.sock
MEXT_HAPPY_TOKEN_FILE    Happy 데몬 토큰 파일의 경로. 기본 ~/.happy/agent/token (값이 아니라 경로만 받는다)
```

Happy 데몬이 없거나 연결되지 않아도 UI 의 나머지는 동작한다 (시나리오 3 의 agent 단계만 실패한다).

## 화면에서 해 볼 것

글 상태: `p1` = 검토된 초안, `p2` = 검토 전 초안, `p3` = 게시됨.

1. **프로필 비교** — 왼쪽에서 `whoami` 를 열고, 위쪽 Compare 에서 `agent` · `script` · `anonymous` 를 켠 뒤 "Call as editor, agent, …". 같은 요청의 표면 · 행위자가 호출자마다 다르다.
2. **숨긴 명령어** — Compare 에 `agent` 를 켜면 왼쪽 목록의 `posts.review` · `audit.recent` 에 ~~agent~~ 표시가 붙는다. `posts.review` 를 `id: p2` 로 `editor` · `agent` · `intern` 에게 호출: editor = 성공, agent = `UNKNOWN_COMMAND` (없는 명령어와 같은 응답), intern = `PERMISSION_DENIED (authorize)`.
3. **승인 확인 창** — `posts.publish` 를 `id: p1` 로 "Call as editor". 서버가 `APPROVAL_REQUIRED (unconfirmed)` 로 답하고 확인 창이 뜬다. "Yes, run it" = 확인 표시를 실어 같은 호출을 다시 보낸다. "Confirmed by a person" 을 체크하면 처음부터 확인 표시를 싣는다.
4. **에이전트 거부** — 같은 `posts.publish` 를 Call as `agent` 로. `APPROVAL_REQUIRED (human_required)`: 확인 표시를 실어도 에이전트는 승인할 수 없다. `script` 로 부르면 서버가 확인을 묻는다 (입력 요청 창).
5. **입력 요청 · task · 진행률** — `reports.build` 를 `format` 을 비운 채 호출. 형식을 묻는 창이 뜨고, 답하면 task 로 실행되며 진행률이 보인다. 호출 중에는 Cancel 버튼.
6. **감사 탭** — 오른쪽 Audit. 방금 한 호출이 시간 · 표면 · 행위자 · 승인 여부와 함께 쌓인다. 숨긴 명령어 호출 시도 = `hidden`, 거부 = `denied`. 호출 결과 카드의 "Audit events" 는 그 호출의 이벤트만.
7. **시나리오 실행** — 오른쪽 Scenarios 에서 "1. 호출자별 차이" · "2. 승인 흐름" 의 Run. 단계마다 ✓ ✗ 와 실패 항목 (기대 · 실제). History 의 호출을 "Add to scenario" 로 시나리오 파일에 덧붙일 수 있다.
8. **봇에게 시키기** — "3. 봇에게 시키기 (Happy)" 의 Run. 실제 Happy 봇에게 말로 지시하고 ("waiting for the agent"), 끝나면 지시문 · 서버가 본 호출 · 봇이 한 말 · 봇 쪽 도구 호출을 나란히 보여 준다. 통과 기준은 서버의 감사 이벤트다 (봇의 말이 아니다). 전제는 아래 "Happy 봇".

## CLI 로 같은 일

데모가 떠 있는 상태에서 다른 터미널 (`cd examples/08-actions`). `npm run inspect -- …` = 데모 환경변수와 함께 `mext inspect …`.

```bash
npm run inspect -- profiles                                    # 프로필 · 토큰 환경변수 설정 여부 (값은 출력하지 않는다)
npm run inspect -- call --as editor,agent,script,anonymous whoami   # 1. 프로필 비교
npm run inspect -- commands --as editor,agent                  # 2. 명령어 × 프로필 표 (visible · hidden)
npm run inspect -- call --as editor,agent,intern posts.review p2
npm run inspect -- call --as editor posts.publish p1           # 3. APPROVAL_REQUIRED (unconfirmed), exit 1
npm run inspect -- call --as editor --confirmed posts.publish p1
npm run inspect -- call --as agent --confirmed posts.publish p1     # 4. human_required
npm run inspect -- call --as editor --answers '{"form":{"format":"table"}}' reports.build --steps 3   # 5. 입력 요청의 답
npm run inspect -- call --as editor audit.recent               # 6. 프로젝트의 감사 기록 (audit.sink)
npm run inspect -- call --as editor --raw posts.get p3         #    원시 요청 · 응답 (토큰 = [redacted])
npm run scenarios                                              # 7. 시나리오 1 · 2 (exit 0 = 전부 통과)
npm run scenarios:agent                                        # 8. 시나리오 3 (Happy 봇)
```

로컬 실행 (`mext run`, 서버 없이) = cli 표면의 사람 편집자 (`localPrincipal`). 승인 = `[y/N]` 프롬프트 또는 `--yes`.

```bash
npm run mext -- run whoami --json            # surface "cli", actor human
npm run mext -- run posts review p2
npm run mext -- run posts publish p2 --yes
npm run mext -- run posts publish --help     # Safety: writes · requires confirmation
```

원격 CLI (`mext run --url`) 는 토큰의 주체로 실행된다. `--yes` = 확인 표시:

```bash
MEXT_TOKEN=demo-editor-token npm run mext -- run --url http://127.0.0.1:3210/mcp posts publish p1          # exit 77 (TTY = 프롬프트)
MEXT_TOKEN=demo-editor-token npm run mext -- run --url http://127.0.0.1:3210/mcp posts publish p1 --yes
MEXT_TOKEN=demo-agent-token  npm run mext -- run --url http://127.0.0.1:3210/mcp posts publish p1 --yes    # exit 77 human_required
```

## 타입 client

`types: true` → `mext dev` · `mext build` 가 `mext.gen.ts` 를 만든다 (명령어 ID → 입력 · 반환 타입. 커밋한다. `npm run types -- --check` = 최신인지).

```ts
import { createClient, isCallError } from "@obov/mext/client"
import type { Commands } from "../mext.gen.ts"

const editor = createClient<Commands>({ url: "http://127.0.0.1:3210/mcp", token: "demo-editor-token" })
const draft = await editor.call("posts.create", { title: "Typed client demo" })   // 없는 ID · 틀린 입력 = 컴파일 오류
try {
  await editor.call("posts.publish", { id: draft.id })
} catch (error) {
  // 웹 앱: 여기서 확인 창을 띄우고 confirmed: true 로 다시 호출
  if (isCallError(error, "APPROVAL_REQUIRED")) await editor.call("posts.publish", { id: draft.id }, { confirmed: true })
}
```

```bash
npm run client      # scripts/client.ts: 편집자 · 에이전트로 호출, task 진행률, 입력 요청, 감사 기록
```

## MCP

```bash
curl -s http://127.0.0.1:3210/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' -H 'Mcp-Method: tools/call' -H 'Mcp-Name: execute' -H 'Mcp-Param-Command: posts.publish' \
  -H 'Authorization: Bearer demo-editor-token' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"execute","arguments":{"command":"posts.publish","args":{"id":"p1"}},
       "_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"dev.mext/approval":{"confirmed":true}}}}'
```

`_meta["dev.mext/approval"]` = 확인 표시. web 표면 (client 방식) 의 사람 요청에서만 인정된다. `Bearer demo-agent-token` 으로 바꾸면 `human_required`.

### Happy 봇

시나리오 3 은 Happy 봇이 이 서버를 MCP 서버로 쓰도록 등록돼 있어야 한다. 넣을 내용은 `mcp-config` 가 출력한다 (파일을 쓰지 않는다):

```bash
npm run inspect -- mcp-config --as agent --name mext_example
```

```toml
[mcp_servers.mext_example]
url = "http://127.0.0.1:3210/mcp"
bearer_token_env_var = "ACTIONS_AGENT_TOKEN"
```

`bearer_token_env_var` 는 Happy 데몬 프로세스의 환경변수를 읽는다. 이 데모처럼 공개된 고정 값이면 헤더로 직접 적어도 된다:

```toml
[mcp_servers.mext_example]
url = "http://127.0.0.1:3210/mcp"
transport = "http"
http_headers = { "Authorization" = "Bearer demo-agent-token" }
```

봇의 호출자 = 이 토큰이 `auth` 에서 풀린 값 (mcp 표면 · agent `happy-bot`). 봇에게 메시지를 한 번 이상 보낸 상태여야 하고, 지시의 첫 줄이 `reload_mcp_servers` 를 요청한다.
`mext inspect` 의 Happy plugin 은 데몬에 지시 전송 · 이벤트 수신 · mode 조회만 한다 (specs/inspector.md §7.1).

## 빌드

```bash
npm run build && npm run start      # mext build → .mext/ → mext start (호출자별 결과 = mext dev)
```

`mext start` 는 감사 tap 이 없다: `mext inspect` 의 감사 탭 · `expect.audit` · agent 단계는 이 프로젝트의 `mext dev` 가 대상일 때만 동작한다 (specs/inspector.md §6).
