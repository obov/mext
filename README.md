# mext

파일 기반 CLI + MCP 프레임워크. `commands/` 에 명령어 파일을 쓰면 같은 명령어가 CLI 와 MCP 서버 (Streamable HTTP · stdio, MCP 2026-07-28) 로 함께 노출된다.
이름 = MCP + Next (Next.js 식 파일 기반 라우팅).

```text
commands/**/*.ts ─► Registry ─┬─► CLI   mext run users get usr_123 · mext run --url <server> …
                              └─► MCP   POST /mcp (execute 도구 1개 + help 탐색) · stdio
```

## 설치

```bash
npm install @obov/mext zod        # Node >= 22.18. 명령어 · mext.config.ts 는 TypeScript 그대로 실행 (빌드 없음)
```

아직 npm 에 배포하지 않았다. 지금은 이 저장소의 workspace (`examples/*` 처럼) 로 사용한다.

## 시작

```ts
// commands/users/get.ts  → 명령어 ID users.get, CLI `users get`
import { z } from "zod"
import { defineCommand } from "@obov/mext"

export default defineCommand({
  description: "Get a user by ID",
  input: z.object({ id: z.string() }),
  readOnly: true,
  positional: ["id"],
  execute: ({ id }) => ({ id, name: "Ada" }),
})
```

```bash
npx mext run users get usr_123 --json            # 로컬 실행
npx mext dev                                     # 개발 MCP 서버 (파일 감시) POST http://127.0.0.1:3100/mcp
npx mext dev --stdio                             # 개발 MCP 서버 (stdio)
npx mext mcp install                             # claude mcp add … 안내
npx mext login --url https://api.example.com/mcp # 배포된 서버 OAuth 로그인
npx mext run --url https://api.example.com/mcp users get usr_123   # 배포된 서버 원격 실행
```

설정 (`mext.config.ts`, 선택): `commandsDir` · `app` (ctx.app) · `auth` (Authorization → 주체) · `tools` (`execute` · `split`) · `server` · `oauth` · `localPrincipal`.

## 예제

```text
examples/01-minimal        명령어 1개. CLI (로컬 · 원격) · MCP (HTTP · stdio)
examples/02-namespaces     users/ · orders/ · _index.md · index.ts · 별칭 · help 탐색
examples/03-auth-confirm   auth · scopes · destructive 확인 (MRTR) · mext login (OAuth)
examples/04-long-running   ctx.progress · ctx.signal 취소
```

각 예제 README 에 CLI · `curl` · MCP 클라이언트 등록 예시. 모든 예제는 `tests/examples.test.ts` 에서 CLI `--json` = MCP `structuredContent` 를 검사한다.

고객 배포용 CLI (`myapp …`) 와 `mext build` 는 아직 없다.

## 개발

```bash
npm install
npm run check                     # typecheck (packages · tests · examples) + node --test. 빌드 불필요
npm run build                     # packages/mext/dist (npm 패키지 내용 · npx mext 가 실행하는 bin)
```

`@obov/mext` 의 exports · bin 은 `dist/` 를 가리킨다. 저장소 안에서 원본 `.ts` 를 실행하려면 `src` condition:
`npm test` · 예제 `npm run mext -- run …` 은 `--conditions=src` 로 실행한다. 테스트 파일 하나만 돌릴 때는
`NODE_OPTIONS=--conditions=src node --test tests/<name>.test.ts`.

사양: [specs/mext.md](specs/mext.md)
