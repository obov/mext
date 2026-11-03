# 01-minimal

명령어 파일 1개 (`commands/greet.ts`). `mext.config.ts` 없이 CLI (로컬 · 원격) 와 MCP 서버 (Streamable HTTP · stdio) 를 함께 얻는다.

```text
01-minimal/
├── commands/
│   └── greet.ts      # 명령어 ID = greet
├── .mext/            # mext dev · mext build 산출물 (git 제외)
└── package.json      # 의존성 @obov/mext · zod, devDependencies rolldown (mext build)
```

## CLI

```bash
npm install && npm run build                  # 저장소 루트에서 (workspace · npx mext 가 쓰는 dist bin)
cd examples/01-minimal                        # npm run build 없이: npx mext … 대신 npm run mext -- …

npx mext run greet Ada                        # message  Hello, Ada.
npx mext run greet Ada --excited --json       # { "message": "Hello, Ada!" }
npx mext run greet --name Ada                 # positional 대신 플래그
npx mext run help                             # 명령어 목록
npx mext run greet --help                     # 인자 · 플래그 · 예시
```

원격 실행 (배포된 서버를 같은 CLI 로 호출). auth 를 설정하지 않은 서버라 anonymous 로 readOnly 명령어를 실행한다.

```bash
npx mext dev                                  # 다른 터미널. POST http://127.0.0.1:3100/mcp
npx mext run --url http://127.0.0.1:3100/mcp greet Ada --json
MEXT_URL=http://127.0.0.1:3100/mcp npx mext run greet Ada
```

## dev → build → start

```bash
npx mext dev                                  # npm run dev. 개발: commands/ 감시, 파일 변경 = 서버 자식 교체 (같은 URL)
npx mext build                                # npm run build. .mext/ (manifest.json · server.js · handler.js · commands/*.js)
npx mext start                                # npm run start. 운영: .mext/ 만 읽음. PORT=8080 · --port · --host
npx mext start --stdio                        # npm run start:stdio. = node .mext/server.js --stdio
```

```text
Built .mext/ (1 command, buildId 3f2a…)

  Command  Safety    Scopes
  greet    readOnly  -

Start: node .mext/server.js [--stdio]
```

`mext start` 의 응답 · CLI `--json` 결과 = `mext dev` 와 같다 (`tests/examples.test.ts`). `.mext/` 없음 = "mext build 먼저" 오류.

## MCP (Streamable HTTP, 2026-07-28)

stateless 라 `initialize` 없이 요청 하나로 호출한다. `MCP-Protocol-Version` · `Mcp-Method` · `Mcp-Name` · `Mcp-Param-Command` 헤더와 `_meta` envelope (`protocolVersion` · `clientCapabilities`) 가 필요하다.

```bash
curl -s http://127.0.0.1:3100/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: tools/call' \
  -H 'Mcp-Name: execute' \
  -H 'Mcp-Param-Command: greet' \
  -d '{
    "jsonrpc": "2.0", "id": 1, "method": "tools/call",
    "params": {
      "name": "execute",
      "arguments": { "command": "greet", "args": { "name": "Ada" } },
      "_meta": {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {}
      }
    }
  }'
```

```json
{"result":{"content":[{"type":"text","text":"{\n  \"message\": \"Hello, Ada.\"\n}"}],"structuredContent":{"message":"Hello, Ada."},"resultType":"complete",...},"jsonrpc":"2.0","id":1}
```

`structuredContent` = `mext run greet Ada --json` 출력. 명령어 목록은 `"arguments": { "command": "help" }` (`Mcp-Param-Command: help`).

## MCP 클라이언트 등록

```bash
npx mext mcp install --name minimal
```

```text
Claude Code (Streamable HTTP):
  claude mcp add --transport http minimal http://127.0.0.1:3100/mcp

Claude Code (stdio, runs commands locally):
  claude mcp add minimal -- npx mext dev --stdio
```

stdio 는 클라이언트가 띄운 프로세스의 작업 폴더에서 `commands/` 를 찾는다. 이 폴더에서 `claude mcp add` 를 실행한다.
`mext mcp install` 은 안내만 출력하고 클라이언트 설정 파일은 쓰지 않는다.
