# 02-namespaces

폴더 = 네임스페이스. `_index.md` = 네임스페이스 설명, `index.ts` = 네임스페이스 자체 명령어, `aliases` = 별칭. help 는 루트 → 네임스페이스 → 명령어 3단계.

```text
02-namespaces/
├── commands/
│   ├── _index.md        # 루트 설명 (help 첫 부분)
│   ├── users/
│   │   ├── _index.md    # users 네임스페이스 설명
│   │   ├── index.ts     # users        (네임스페이스 자체 명령어)
│   │   ├── get.ts       # users.get    (별칭 users.show)
│   │   └── list.ts      # users.list
│   └── orders/
│       ├── _index.md
│       ├── get.ts       # orders.get
│       └── list.ts      # orders.list
└── data.ts              # commands/ 밖 = 명령어 아님
```

## CLI

```bash
cd examples/02-namespaces

npx mext run help                         # 루트: _index.md · 네임스페이스 · 루트 명령어
npx mext run users --help                 # 네임스페이스: _index.md · 명령어 목록 + users 명령어 help
npx mext run users get --help             # 명령어: 인자 · 플래그 · 별칭 · 예시
npx mext run help orders list             # = mext run orders list --help

npx mext run users                        # index.ts: total · admins · members
npx mext run users get usr_1
npx mext run users show usr_1             # 별칭. 결과 · help 는 정식 ID (users.get)
npx mext run users list --role member --limit 1 --json
npx mext run orders list --user-id usr_2  # camelCase 키 userId = --user-id
npx mext run orders get ord_2 --json
npx mext run users gett                   # UNKNOWN_COMMAND: Did you mean: mext run users get, ...? (exit 2)
```

`--help --json` = MCP help 의 `structuredContent`. 원격 (`--url` · `MEXT_URL`) 도 서버 help 로 같은 텍스트를 만든다.

```bash
npx mext dev                              # 다른 터미널 (npm run dev)
MEXT_URL=http://127.0.0.1:3100/mcp npx mext run users --help
```

운영 빌드: `npx mext build` (npm run build) → `npx mext start` (npm run start). help · tools/list · UNKNOWN_COMMAND 는 `.mext/manifest.json` 만으로 응답하고, 명령어 모듈은 실행할 때 import 한다. 그래서 명령어 모듈 최상위에는 부수효과 (DB 연결 등) 를 두지 않는다 (`data.ts` 처럼 데이터 · 함수 정의만).

```text
Built .mext/ (5 commands, buildId …)

  Command      Safety    Scopes
  orders.get   readOnly  -
  orders.list  readOnly  -
  users        readOnly  -
  users.get    readOnly  -
  users.list   readOnly  -
```

## MCP (Streamable HTTP)

help 탐색 = `command: "help"` + `args.target`.

```bash
mcp() {  # $1 = command, $2 = args JSON
  curl -s http://127.0.0.1:3100/mcp \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -H 'MCP-Protocol-Version: 2026-07-28' \
    -H 'Mcp-Method: tools/call' \
    -H 'Mcp-Name: execute' \
    -H "Mcp-Param-Command: $1" \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"execute",
         "arguments":{"command":"'"$1"'","args":'"$2"'},
         "_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28",
                  "io.modelcontextprotocol/clientCapabilities":{}}}}'
}

mcp help '{}'                             # kind root: namespaces · commands
mcp help '{"target":"users"}'             # kind namespace: 명령어 목록 · users 명령어
mcp help '{"target":"users.get"}'         # kind command: inputSchema · examples · errors · aliases
mcp users.show '{"id":"usr_1"}'           # 별칭도 실행
mcp orders.list '{"status":"open"}'
```

## MCP 클라이언트 등록

```bash
npx mext mcp install --name shop
# claude mcp add --transport http shop http://127.0.0.1:3100/mcp
# claude mcp add shop -- npx mext dev --stdio
```
