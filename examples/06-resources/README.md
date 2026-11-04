# 06-resources

MCP 자원 · 프롬프트 · completion 과 명령어별 도구 (`tools: "command"` + outputSchema). 상태 없음 (stateless).

```text
06-resources/
├── commands/articles/
│   ├── search.ts           # 도구 articles.search. output = outputSchema (스키마 밖 키 제거)
│   └── get.ts              # 도구 articles.get. 없는 slug = CommandError NOT_FOUND
├── resources/
│   ├── tags.ts             # 고정 URI docs://tags (JSON)
│   └── articles.ts         # 템플릿 docs://articles/{slug} (Markdown) · list · complete
├── prompts/articles/
│   └── summarize.ts        # 프롬프트 articles.summarize (자원 본문 + 지시) · complete
├── data.ts                 # 예제 데이터 (어디에도 등록되지 않음)
└── mext.config.ts          # tools: "command"
```

```text
기능            파일              MCP 메서드                                   CLI
명령어          commands/         tools/list · tools/call (명령어 1개 = 도구 1개)   mext run articles search …
자원            resources/        resources/list · templates/list · read       없음
프롬프트        prompts/          prompts/list · prompts/get                   없음
completion      complete 필드     completion/complete (프롬프트 인자 · 템플릿 변수)  없음
```

자원 · 프롬프트는 MCP 전용이다. 파일 하나 = 자원 · 프롬프트 하나, 프롬프트 이름 = 점 구분 경로 (`prompts/articles/summarize.ts` → `articles.summarize`).

## CLI

```bash
cd examples/06-resources                    # npx mext = 루트 npm run build 후. 없이: npm run mext -- …

npx mext run articles search deploy --json  # { "total": 1, "items": [{ "slug": "deploying", … }] }
npx mext run articles search --tag intro
npx mext run articles get nope --json       # stderr { "slug": "nope", "code": "NOT_FOUND", … } (exit 1)

npx mext dev                                # 다른 터미널
npx mext run --url http://127.0.0.1:3100/mcp articles get commands --json   # 도구 이름 = 명령어 ID 로 호출
```

`output` 이 있으면 CLI · MCP 모두 반환값을 검증한다 (불일치 = `EXECUTION_ERROR`). 결과 = 파싱한 값 (`search` 가 반환한 `tags` 는 빠진다).

## MCP (Streamable HTTP)

`tools: "command"` 의 도구 호출 = `Mcp-Name: <명령어 ID>`, `arguments` = input 그대로 (`Mcp-Param-Command` 없음).

```bash
mcp() {   # mcp <method> <Mcp-Name 또는 ""> <params JSON>
  curl -s http://127.0.0.1:3100/mcp \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -H 'MCP-Protocol-Version: 2026-07-28' \
    -H "Mcp-Method: $1" ${2:+-H "Mcp-Name: $2"} \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":$3}"
}
META='"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}'

mcp tools/list "" "{$META}"                                                     # articles.get · articles.search (outputSchema)
mcp tools/call articles.search "{\"name\":\"articles.search\",\"arguments\":{\"q\":\"deploy\"},$META}"
mcp resources/list "" "{$META}"                                                 # docs://articles/* (list 결과) · docs://tags
mcp resources/templates/list "" "{$META}"                                       # docs://articles/{slug}
mcp resources/read docs://articles/deploying "{\"uri\":\"docs://articles/deploying\",$META}"
mcp prompts/get articles.summarize "{\"name\":\"articles.summarize\",\"arguments\":{\"slug\":\"deploying\",\"audience\":\"operators\"},$META}"
mcp completion/complete "" "{\"ref\":{\"type\":\"ref/resource\",\"uri\":\"docs://articles/{slug}\"},\"argument\":{\"name\":\"slug\",\"value\":\"d\"},$META}"
```

```text
resources/read      {"contents":[{"uri":"docs://articles/deploying","mimeType":"text/markdown","text":"# Deploying\n\n…"}],…}
prompts/get         messages = [user: resource (자원 본문), user: text "Summarize \"Deploying\" in three bullet points for operators."]
completion/complete {"completion":{"values":["deploying"],"total":1,"hasMore":false},…}
없는 자원 · 프롬프트  JSON-RPC -32602. CommandError (docs://articles/nope) = -32000 + data { code: "NOT_FOUND", … }
```

목록 캐시 힌트: `tools/list` · `prompts/list` = public, `resources/list` · `templates/list` = private (scopes 별 결과), `resources/read` = 캐시 없음.

## dev → build → start

```bash
npx mext dev               # npm run dev. commands/ · resources/ · prompts/ 감시
npx mext build             # npm run build. manifest.json 에 tools · resources · prompts
npx mext start             # npm run start. 응답 = mext dev (tests/examples.test.ts)
```

## MCP 클라이언트 등록

```bash
npx mext mcp install --name articles
# claude mcp add --transport http articles http://127.0.0.1:3100/mcp
# claude mcp add articles -- npx mext dev --stdio
```

stdio 도 같은 자원 · 프롬프트 · completion 을 제공한다.
