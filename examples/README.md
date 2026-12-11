# examples

[English](README.en.md)

예제 14개. 각 폴더 README 에 전체 시나리오 (CLI · 원격 · MCP · 빌드).

## 준비 (저장소 루트, 1회)

```bash
npm install
npm run build        # npx mext 가 쓰는 dist bin. 생략 시 npx mext … 대신 npm run mext -- …
```

Node >= 22.18.

## 바로 실행

```bash
cd examples/01-minimal
npx mext run greet Ada                          # message  Hello, Ada.

cd ../02-namespaces
npx mext run help
npx mext run users list --json

cd ../03-auth-confirm
npx mext run whoami                             # 로컬 주체 (scopes *)
npx mext run notes delete n1 --yes

cd ../04-long-running
npx mext run report --steps 3 --delay-ms 200    # stderr 진행률, Ctrl-C = 취소

cd ../05-local-bin
npx mext run check samples/messy.md             # CommandError + cli.errors (exit 3)

cd ../06-resources
npx mext run articles search deploy --json      # 자원 · 프롬프트는 MCP 전용 (README 의 curl)

cd ../07-stateful
npx mext run deploy staging                     # 로컬 = 동기. 서버 + tasks 확장 클라이언트 = task

cd ../08-actions
npm run demo                                    # 서버 (포트 3210) + mext inspect 웹 UI. 화면에서 호출자를 바꿔 가며 확인

cd ../09-http-api
npm run dev                                     # http://127.0.0.1:3290/ 웹 앱 · /api/docs. 다른 터미널 npm run client

cd ../10-apps
npm run build                                   # .mext/ui/sales/report.html (화면 단일 HTML). 호스트 연결 = README

cd ../11-todo-app
npm run dev                                     # 할 일 화면 (MCP Apps 호스트 실측용). 다른 터미널 npm run inspect -- ui

cd ../12-skills-plugin
npm run build                                   # commands/ 없이 Skill 만: .mext/targets/openai/ · claude/

cd ../13-events
npm run dev                                     # MCP Events (공유 SQLite store). 다른 터미널 npm run mext -- run orders pay o-1 4200 --customer ada · npm run ship

cd ../14-workers
npm run dev:worker                              # mext build + wrangler dev (로컬 workerd, 로그인 불필요). 배포 = npm run deploy (README)
```

## 서버로 실행 (원격 CLI · MCP)

```bash
npx mext dev                                    # 터미널 1: http://127.0.0.1:3100/mcp
npx mext run --url http://127.0.0.1:3100/mcp greet Ada   # 터미널 2
```

운영 빌드: `npx mext build` → `npx mext start` (`.mext/` 산출물, git 제외).

## 목록

| 예제 | 내용 |
| --- | --- |
| [01-minimal](01-minimal/README.md) | 명령어 파일 1개 · 설정 없음 · CLI + MCP |
| [02-namespaces](02-namespaces/README.md) | 폴더 = 네임스페이스 · 별칭 · 3단계 help |
| [03-auth-confirm](03-auth-confirm/README.md) | auth · scopes · destructive 확인 · OAuth login · 고객 CLI (`npm run auth-server` 필요) |
| [04-long-running](04-long-running/README.md) | progress · 취소 · instrumentation.ts |
| [05-local-bin](05-local-bin/README.md) | 로컬 bin (`cli.local`) · 사용자 PC 파일 · CommandError · cli.errors · `mcp serve` |
| [06-resources](06-resources/README.md) | resources · prompts · completion · `tools: "command"` (outputSchema). stateless |
| [07-stateful](07-stateful/README.md) | `state: memoryState()` · tasks · subscriptions/listen · URL 모드 `ctx.ask` · routes |
| [08-actions](08-actions/README.md) | 호출자 (`ctx.caller`) · `expose` · `authorize` · 승인 (`needsApproval`) · 감사 · 타입 client · `mext inspect` 데모 (`npm run demo`) |
| [09-http-api](09-http-api/README.md) | 버전 있는 HTTP API (`api`) · 쿠키 세션 · 변환 파일 (`versions/v1`) · OpenAPI · 타입 client HTTP 모드 · `@obov/mext/action` 웹 앱 |
| [10-apps](10-apps/README.md) | MCP Apps 화면 (`ui`) · 화면 전용 명령어 (`authorize`) · 도메인 상태 승인 · 공식 MCP Inspector `--app-info` |
| [11-todo-app](11-todo-app/README.md) | MCP Apps 호스트 실측: 할 일 화면 · 화면 전용 명령어 2개 · `needsApproval` 경로 · 감사 NDJSON · 요청 기록 프록시 · 시험 L1 ~ L4 |
| [12-skills-plugin](12-skills-plugin/README.md) | plugin 전용 (commands/ 없음): Skill 하나를 ChatGPT · Claude plugin 으로 · `skills.exclude` · 업로드 ZIP |
| [13-events](13-events/README.md) | MCP Events 운영형: 공유 SQLite store (참조 구현) · `ctx.emit(정의)` · 요청 밖 발행 (`createPublisher`) · 구독 필터 · 수신권 · 외부 표현 · `mext test --target openai` events 단계 |
| [14-workers](14-workers/README.md) | Cloudflare Workers 배포: `.mext/handler.js` = wrangler `main` · `nodejs_compat` · auth · `server.publicUrl` (env) · `ctx.ask` 2라운드 (`MEXT_SECRET`) · 미지원 기능의 동작 · 제약 |
