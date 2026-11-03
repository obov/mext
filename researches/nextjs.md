# Next.js 분석 (mext 참고용)

조사일 2026-11-03. 대상 `next@16.4.4` (npm latest, 2026-11-02). 16.0 = 2025-10-21, 16.2 = 2026-03-18 (Adapter API stable), 16.3 = 2026-08-03, 16.4 = 2026-10-06. canary 16.5.0-canary.37.
npm tarball 을 받아 읽기만, 실행 없음. 경로 접두: `D/` = 패키지 동봉 문서 `dist/docs/01-app/` (= https://nextjs.org/docs/app/…), `N/` = 패키지 `dist/` (컴파일된 소스), `G/` = https://github.com/vercel/next.js/tree/canary/packages/

## 1. 수명 주기 명령

- `next dev` · `next build` · `next start` · `info` · `telemetry` · `typegen` · `upgrade` (`--agent`) · `analyze`. 명령 없이 `next` = `next dev` (`D/03-api-reference/06-cli/next.md`)
- dev 산출물 = `.next/dev`, build = `.next`. dev · build 동시 실행 가능 (16.x, 같은 문서)
- `next start` = `next build` 결과만 사용. 없으면 "Could not find a production build in the '.next' directory" (`N/server/`). `-p` (env `PORT`) · `-H` · `--keepAliveTimeout`
- build 단계 (`D/02-guides/building.md`): Setup (`.env` · config 검증 · build ID) → Route discovery (`app/` · `pages/` · `proxy` · `instrumentation`) → Compilation → Static analysis → Prerendering → Output (`.next/`, standalone · export) + 경로 표 출력 (`○` Static · `ƒ` Dynamic)
- lock: `.next/dev/lock` 에 `{pid, port, hostname, appUrl, startedAt}` (`N/server/lib/router-utils/setup-dev-bundler.js:160-175`). 두 번째 `next dev` = "Another next dev server is already running" + URL · PID · `kill` 안내, 두 `next build` 동시 실행도 차단 (`N/build/index.js:623`). 16.2 에서 에이전트용으로 도입 (https://nextjs.org/blog/next-16-2-ai)

### dev 파일 감시 · 무효화 (D3 관련)

- 프로세스 구조: `next dev` 부모가 `child_process.fork(start-server)` (`N/cli/next-dev.js:393`). 자식이 `next.config.*` 변경을 감지하면 "Found a change in next.config.ts. Restarting the server…" 후 `process.exit(RESTART_EXIT_CODE)` = 77 → 부모가 재 fork (`N/server/lib/start-server.js:454-466`, `N/server/lib/utils.js:305`, `next-dev.js:483`). `.next` 삭제 시에도 재시작
- 라우트 감시: Watchpack 하나로 프로젝트 dir 감시, `aggregateTimeout: 5` (기본 200ms 는 부팅 지연), 대상 = 라우트 dir + `proxy` · `instrumentation` 파일 + `.env.development.local` · `.env.local` · `.env.development` · `.env` + `tsconfig.json` (`setup-dev-bundler.js:303-327,1046`). 감시 시작 전 존재 파일은 변경으로 보지 않음 (`:405-416`)
- `.env` 변경 = 재시작 없이 env 다시 로드 (`:417`, `:997`). tsconfig 변경 = 강제 무효화
- 모듈 무효화: 서버 코드는 Turbopack 이 `.next/dev/server` 에 CJS chunk 로 번들 → `require.cache` 에서 일괄 삭제 `deleteFromRequireCache` (`N/server/dev/require-cache.js:37,95`), `__next__clear_chunk_cache__` (`N/server/dev/hot-reloader-turbopack.js:566-595`). App Router 는 server HMR 로 제자리 교체. 즉 ESM 캐시 문제를 "번들한 CJS + 캐시 삭제" 로 우회
- 16.4 "Lazy server HMR": 서버 변경은 요청이 올 때만 컴파일 · 적용 (https://nextjs.org/blog/next-16-4). on-demand entries (요청된 라우트만 컴파일)
- dev 전용 MCP: `/_next/mcp` (Next 16+, SDK `StreamableHTTPServerTransport` stateless, `N/server/mcp/get-mcp-middleware.js:23`). 도구 `get_errors` · `get_logs` · `get_routes` · `compile_route` · `get_compilation_issues` 등. `next-devtools-mcp` 가 lock 파일로 dev 서버 발견 (`D/02-guides/mcp.md`)

## 2. 빌드 산출물

- manifest 이름 (`N/shared/lib/constants.js`): `routes-manifest.json` (version 3, `N/build/generate-routes-manifest.js`) · `app-paths-manifest.json` · `app-path-routes-manifest.json` · `pages-manifest.json` · `prerender-manifest.json` · `middleware-manifest.json` · `functions-config-manifest.json` · `build-manifest.json` · `required-server-files.json` · `BUILD_ID`. 서버용 (`server/…`) 과 클라이언트용 (`static/…`, `client-build-manifest.json`) 분리
- `next start` 는 `ROUTES_MANIFEST` · `APP_PATHS_MANIFEST` · `PRERENDER_MANIFEST` · `MIDDLEWARE_MANIFEST` · `BUILD_ID` 만 읽고 소스 스캔 없음 (`N/server/next-server.js`)
- `required-server-files.json` = `{config, appDir, files[]}`. 직렬화된 최종 config 포함 (`N/build/index.js:271`)
- `output: "standalone"` (`D/03-api-reference/05-config/01-next-config-js/output.md`): `@vercel/nft` 로 import · require · fs 추적 → `.next/standalone/` 에 필요한 `node_modules` 만 복사 + 최소 `server.js`. `public/` · `.next/static` 은 복사 안 함 (CDN 몫). `.env` · `.env.production` 만 복사, `.local` 제외 (`N/build/index.js:314-345`). config 는 JSON 으로 `server.js` 에 박음 `process.env.__NEXT_PRIVATE_STANDALONE_CONFIG` (`N/build/utils.js:1208-1210`). `PORT` · `HOSTNAME` env. 추적 보정 `outputFileTracingRoot` · `outputFileTracingIncludes/Excludes` (키 = 라우트). `.nft.json` 에 `fileHashes` · `symlinks`
- `output: "export"` = `out/` 정적 사이트. Route Handler 는 `GET` 만 빌드 시 정적 응답, Request 의존 기능 불가 (`D/02-guides/static-exports.md`)
- `distDir` 기본 `.next`, Next 가 소유 · 내용 삭제 가능, 프로젝트 밖 = 오류 (`distDir.md`). `deploymentId` = 버전 skew 방지 (16.2 부터 설정 시 build ID 고정)
- 빌드 오류 예: "Conflicting app and page file" · "Duplicate page detected" · "You cannot have two parallel pages that resolve to the same path" (route group 충돌) · "You cannot use different slug names for the same dynamic path" · `route.ts` 와 `page.ts` 같은 세그먼트 공존 금지 (`N/build/`, `D/01-getting-started/` route handlers). `middleware.ts` + `proxy.ts` 공존 = 오류 (`setup-dev-bundler.js:400-404`)

## 3. Deployment Adapter API

- 16.0 alpha (`experimental.adapterPath`) → 16.2 stable, 최상위 `adapterPath` 또는 env `NEXT_ADAPTER_PATH` (플랫폼 zero-config) (`adapterPath.md`, `D/03-api-reference/07-adapters/01-configuration.md`). RFC https://github.com/vercel/next.js/discussions/77740 (2025-04)
- `NextAdapter = { name, modifyConfig?(config, {phase, nextVersion, projectDir}), onBuildComplete?({routing, outputs, projectDir, repoRoot, distDir, config, nextVersion, buildId}) }` (`07-adapters/02-creating-an-adapter.md`). build-time 전용. 런타임은 Next 서버 + `cacheHandler(s)` (`07-runtime-integration.md`)
- `outputs` = `pages` · `pagesApi` · `appPages` · `appRoutes` · `prerenders` · `staticFiles` · `middleware`. 각 항목 `{type, id, filePath, pathname, sourcePage, runtime, assets (추적 의존성), assetsHashes, config{maxDuration}}` (`09-output-types.md`). `routing` = beforeMiddleware · beforeFiles · afterFiles · dynamicRoutes · fallback 등 플랫폼 라우팅 표
- entrypoint 호출 (`08-invoking-entrypoints.md`): Node = `handler(req: IncomingMessage, res: ServerResponse, {waitUntil, requestMeta})`. Edge = `handler(Request, {waitUntil, signal}) → Response`, 단 Edge Runtime 자체가 deprecated. 템플릿 `G/next/src/build/templates/app-route.ts`
- breaking change = Next major 에서만. Vercel adapter 도 같은 공개 계약, 비공개 경로 없음 (이전엔 비공개 `minimalMode`). 공개 adapter 테스트 스위트 = 계약 (https://nextjs.org/blog/nextjs-across-platforms, https://www.netlify.com/blog/the-next-js-adapter-api-just-shipped-here-s-what-comes-next)
- verified (오픈소스 + 테스트 스위트 통과) = Vercel (https://github.com/nextjs/adapter-vercel) · Bun (https://github.com/nextjs/adapter-bun) 뿐 (16.4.4 `D/01-getting-started/17-deploying.md`). Cloudflare · Netlify · AWS (OpenNext) 는 작업 중, 기존 자체 통합 유지 (https://opennext.js.org/news/2026-03-25-3-years-of-opennext)
- Bun adapter: `onBuildComplete` 에서 `bun-dist/` (`server.js` · `deployment-manifest.json` · `runtime-next-config.json` · `static/` · `cache.db`) 작성, `bun bun-dist/server.js`. 완전 자립 번들 아님 (프로젝트 `.next` 사용)
- 플랫폼 전제 = "Node.js 서버 하나면 충분". 대부분 커뮤니티 adapter 는 Docker · Node 서버 (`D/02-guides/deploying-to-platforms.md`)

## 4. 설정 · env · instrumentation · proxy

- `next.config.ts`: `import type { NextConfig } from 'next'`. 함수 형태 `(phase, {defaultConfig}) => config`, phase = `phase-development-server` · `phase-production-build` · `phase-production-server` · `phase-export` · `phase-test` · `phase-info` · `phase-analyze` (`N/shared/lib/constants.js`). `.cjs` · `.cts` 불가. Node ≥22.10 `process.features.typescript` 감지 시 native ESM · TLA, 아니면 CJS 트랜스파일 (`N/build/next-config-ts/`, `D/03-api-reference/05-config/02-typescript.md`). `typegen` 도 config 로드 (production build phase)
- env 순서: `process.env` → `.env.$(NODE_ENV).local` → `.env.local` (test 제외) → `.env.$(NODE_ENV)` → `.env`. `$VAR` 확장. 외부 도구용 `@next/env` `loadEnvConfig(dir)`. `NEXT_PUBLIC_` 만 빌드 시 클라이언트 번들에 inline (동적 조회는 inline 안 됨), 나머지는 서버 전용. 빌드 후 env 변경 반영 안 됨 → 런타임 env 는 서버에서 읽기 (`D/02-guides/environment-variables.md`, `self-hosting.md`)
- `instrumentation.ts` (루트 또는 `src/`): `register()` = 서버 인스턴스당 1회, 완료 전 요청 처리 안 함. `onRequestError(err, {path, method, headers}, {routerKind, routePath, routeType: render|route|action|proxy, …})` (15.0 stable) (`D/03-api-reference/03-file-conventions/instrumentation.md`)
- OTel: Next 자체가 계측 (`@opentelemetry/api` 는 peerDependency + `dist/compiled/@opentelemetry` 동봉). 사용자는 `@vercel/otel` `registerOTel('app')` 또는 `NodeSDK` + OTLP exporter. 기본 span `[http.method] [next.route]` (`BaseServer.handleRequest`) · 속성 `next.span_type` · `next.route` · `http.*`. `NEXT_OTEL_VERBOSE=1` 로 span 추가 (`D/02-guides/open-telemetry.md`)
- `middleware.ts` → `proxy.ts` (16.0, 기본 Node runtime). 이유: Express middleware 로 오해 · 남용, "최후 수단", 네트워크 경계 앞단이라는 의미. `matcher` 는 정적 분석되는 상수만. 문서가 명시: matcher 변경 · 리팩터로 보호가 조용히 사라질 수 있으니 인증 · 인가는 각 Server Function 안에서 검사 (`D/03-api-reference/03-file-conventions/proxy.md`)
- OTel MCP semconv (GenAI, Development 상태): span `{mcp.method.name} {target}` (예 `tools/call execute`), `mcp.method.name` · `gen_ai.tool.name` · `gen_ai.operation.name=execute_tool` · `mcp.protocol.version` · `network.transport`, 인자 · 결과 기록은 opt-in, trace context = `params._meta` (https://greptime.com/blogs/2026-05-09-opentelemetry-genai-semantic-conventions, 공식 레지스트리 재확인 필요)

## 5. 파일 규약

- 공개 경로 = `page` 또는 `route` 파일이 있는 세그먼트만. 그 외 파일은 colocation 안전 (`D/01-getting-started/02-project-structure.md`)
- `(group)` = ID 에서 제외되는 정리용 폴더. 다른 그룹이 같은 경로로 해석되면 오류 (`D/03-api-reference/03-file-conventions/route-groups.md`)
- `_folder` = 하위 전체 라우팅 제외. `_` 로 시작하는 실제 세그먼트는 `%5F` 로 (같은 문서)
- `route.ts` = Web `Request` → `Response`, 메서드별 export, `OPTIONS` 자동, 미정의 메서드 = 405 (`route.md`). 동적 `[x]` · `[...x]` · `[[...x]]`, 병렬 `@slot` + `default`, 가로채기 `(.)x`
- 세그먼트 설정 = 파일의 named export (`maxDuration` · `ensureStatic` 등). 정적 분석 필요
- 타입 생성: `.next/types/routes.d.ts` · `validator.ts` · `link.d.ts` · `cache-life.d.ts` (`N/build/`, `N/cli/next-typegen.js`). 전역 `PageProps<'/x'>` · `LayoutProps` · `RouteContext<'/x'>`. `next-env.d.ts` 는 gitignore · 수정 금지. `next typegen && tsc --noEmit` 로 빌드 없이 CI 타입 검사 (`next.md`, `02-typescript.md`). `typedRoutes` stable

## 6. 스캐폴딩 · 배포 형태

- `create-next-app`: `--ts` (기본) · `--app` · `--api` (Route Handler 만) · `--empty` · `-e/--example <name|github-url>` · `--yes` · `--agents-md` (기본) · `--skip-install` · `--disable-git` (`D/03-api-reference/06-cli/create-next-app.md`). 패키지 = ncc 단일 파일 `dist/index.js`, `files: ["dist"]` (`G/create-next-app/package.json`)
- `next` 패키지: `"type"` 없음 (CJS), `exports` 없음, 루트 shim 파일 (`server.js` → `next/dist/server/web/…`) + `main: dist/server/next.js`, `bin: dist/bin/next`. `dist/` (CJS) + `dist/esm/` 를 taskfile + SWC 로 파일 단위 변환 (`G/next/taskfile.js`, `taskfile-swc.js`). 외부 의존 146개를 ncc 로 `dist/compiled/` 에 동봉 (commander · watchpack · `@modelcontextprotocol/sdk` · `@opentelemetry/api` …), 런타임 dependencies 6개. SWC 바이너리 = 플랫폼별 optionalDependencies. `engines.node >=20.9.0`. `dist` 206MB
- 에이전트: 16.2 부터 `dist/docs/` 에 버전 맞춤 Markdown 문서 동봉 + `AGENTS.md` 관리 블록 `<!-- BEGIN:nextjs-agent-rules -->` (16.3 `agentRules`, `next dev` 가 갱신, 블록 밖은 보존) (`agentRules.md`)

## 채택할 것

1. 명령 3분할: `mext dev` (스캔 + 감시 + HTTP MCP, `--stdio` 선택) · `mext build` (→ `.mext/`) · `mext start` (`.mext/` 만 읽음, 소스 스캔 · TS 없음, 없으면 "mext build 먼저" 오류). `mext run` · `mext login` 유지, `mext mcp` 는 `mext dev` 별칭으로 축소 — Next §1 → spec §2 · §5
2. dev 산출 `.mext/dev/` 와 build 산출 `.mext/` 분리 (동시 실행) — Next 16 → §3
3. D3 감시 = 부모 감독 + 자식 서버 재 fork. ESM 캐시는 지울 수 없으므로 `commands/**` · `mext.config.ts` · `instrumentation.ts` · `.env*` · `tsconfig.json` 변경 시 자식 교체. stateless MCP 라 재시작 비용 낮음. 부모가 listen 소켓을 쥐고 자식에 넘겨 재시작 중 ECONNREFUSED 회피, stdio 는 부모가 stdin · stdout 을 쥐고 줄 단위 중계. 재시작 신호는 IPC (Next 의 exit 77 은 mext exit code 77 = 인증 오류와 충돌). debounce ~5ms, `fs.watch` recursive. `.env*` 만 바뀌면 env 재로드로 충분 — Next `start-server.js` · `setup-dev-bundler.js` → D3
4. `.mext/dev/lock` = `{pid, port, url, startedAt}`. 중복 `mext dev` = URL · PID 안내 오류, `mext run` 이 dev 서버 자동 발견, `mext build` 동시 실행 차단 — Next 16.2 lock → §5
5. `.mext/` 레이아웃: `BUILD_ID` · `manifest.json` (현재 `Manifest` schemaVersion 1 + `buildId`) · `server/commands/**/*.js` (타입 제거 JS) · `server/commands.js` (ID → `() => import("./commands/users/get.js")` 정적 맵: lazy 로드 + 번들러 · Workers 호환) · `server/config.js` (mext.config.ts 컴파일본. `auth` · `app` 이 함수라 Next 식 JSON 직렬화 불가) · `server/instrumentation.js` · `server/handler.js` · `server.js` · `cli/` (고객 CLI). 서버용 manifest 와 고객 CLI 용 `cli-manifest.json` (파일 경로 · 핸들러 정보 없음) 분리 — Next 서버/클라이언트 manifest 분리 → §3 · §5
6. `mext build` 검증 = 현재 spec 의 ID 중복 · `users.ts`+`users/` · 별칭 충돌 · 변환 불가 Zod → 오류를 모두 모아 한 번에 출력 + Next 식 명령 표 (ID · readOnly/destructive/confirm · scopes). `--debug` 로 상세 — Next build 출력 → §3
7. `output: "standalone"` 대응 `mext build --standalone` (또는 config `output`): nft 추적으로 `.mext/standalone/` 에 `server.js` + 필요한 `node_modules` 만, `.env` · `.env.production` 만 복사. `PORT` · `HOST` env. Docker 기본 경로 — Next `output.md` → 배포
8. 런타임 계약 = fetch handler. `.mext/server/handler.js` 가 `export default { fetch(request, env?, ctx?) }` (SDK v2 handler 가 이미 Web `Request`/`Response`, `mcp/http.ts:142-156`). `server.js` = node http 래퍼, Bun · Deno · Workers 는 handler 직접 사용. `ctx.waitUntil` 전달 (serverless 에서 OTel flush). Next 가 Node req/res 로 돌아간 이유 (React 스트리밍 · 캐시) 는 mext 에 없음 — Next adapter entrypoint → §6
9. adapter = build-time 훅만: `adapter` (mext.config.ts) · env `MEXT_ADAPTER` → `{ name, onBuildComplete({ manifest, outputs: { handler, commands[{id, filePath, assets}] }, buildId, distDir, config }) }`. 플랫폼 산출 (Vercel functions · wrangler 설정) 은 adapter 몫, 기본 내장은 node · standalone 만. 계약 변경 = major, 예제 e2e 를 adapter 테스트 스위트로 공개 — Next Adapter API → 배포
10. `mext.config.ts` 타입: `defineConfig` 유지 + 함수 형태 `(phase) => config`, phase = `dev` · `build` · `start` · `run`. config 변경 = dev 재시작 — Next config → D5
11. env: Next 순서 (`process.env` → `.env.<mode>.local` → `.env.local` (test 제외) → `.env.<mode>` → `.env`), mode = dev → development · start → production. 서버 env 는 고객 CLI 번들에 절대 들어가지 않음. 고객 CLI 값 (서버 URL · bin 이름) 은 config 에 명시 — Next env 규칙 → §5 "서버 비밀 없음"
12. `instrumentation.ts` (루트): `register()` = 서버 · 로컬 실행 프로세스당 1회, 첫 요청 전 완료. `onCommandError(err, {commandId, transport: http|stdio|local, principalId})`. mext core 는 `@opentelemetry/api` (optional peer) 로만 span 생성: `tools/call execute` (MCP semconv) 하위에 `mext.command <id>`, 속성 `mext.command.id` · `mext.transport` · `mext.principal.kind`, 인자 · 결과는 기본 미기록. `params._meta` trace context 전파. SDK 설정은 사용자 (`@vercel/otel` · NodeSDK), `MEXT_OTEL_VERBOSE` — Next instrumentation · OTel → §6 "로그는 stderr · OpenTelemetry"
13. `auth` 는 주체 생성만, 인가는 명령어별 core 강제 유지. Next 가 proxy 로 개명하며 "인가는 각 함수에서" 를 명시한 것과 같은 결론 — Next proxy → §4
14. 선택: `(group)` 폴더 = ID 에서 제외되는 정리용, 결과 ID 충돌 = 빌드 오류 — Next route groups → §3
15. `mext typegen` → `.mext/types/commands.d.ts` (`CommandId` union · `CommandInput<"users.get">` · `CommandOutput<…>`), `mext-env.d.ts` gitignore. e2e · 원격 클라이언트 · Skill 참조 검사에 사용, `mext typegen && tsc --noEmit` — Next typegen → §8
16. 패키지 배포: `src/**/*.ts` → `dist/**/*.js` + `.d.ts` 파일 단위 변환 (번들 없음, tsc 또는 SWC), ESM 전용 + 명시적 `exports` (`.` · `./config` 등), `bin: dist/cli/bin.js`. 런타임 의존 최소 — Next taskfile-swc → npm 배포 차단 해소
17. `create-mext` (`npm create mext`): `examples/*` 를 템플릿으로 `--example <name|url>` · `--yes` · `--skip-install`, ncc 식 단일 파일. 생성물에 `AGENTS.md` 관리 블록 — create-next-app → §2
18. 에이전트용: 패키지에 `dist/docs/` (spec · 가이드 Markdown) 동봉 + `<!-- BEGIN:mext-agent-rules -->` 블록 — Next 16.2 · 16.3 → README
19. dev 진단: `mext dev` 에서 스캔 · 로드 오류를 help 응답 · stderr 구조화 출력 (`/_next/mcp` `get_errors` 대응, 별도 엔드포인트 없이 기존 help 경로로) — Next dev MCP → §6

## 피할 것

- 번들러 (Turbopack · webpack) 기반 dev · HMR: 서버 전용 명령어 몇십 개에 과함. 프로세스 재시작으로 충분
- server HMR · 모듈 캐시 삭제 해킹: ESM 은 `require.cache` 가 없고, `?v=` 쿼리 import 는 모듈 누수 + 의존 모듈 미갱신
- config 의 JSON 직렬화 (standalone `__NEXT_PRIVATE_STANDALONE_CONFIG`): `auth` · `app` 함수 소실
- prerender · ISR · cache handler · PPR · `routing` 단계 표 (beforeFiles 등): 명령어는 매 호출 실행, 경로 = ID 하나, URL rewrite 없음
- Edge runtime 별도 모드 · `runtime` export: Next 도 deprecated. fetch handler 하나로 대체
- `proxy.ts` · matcher 기반 전역 gate: 인가가 경로 패턴에 묶이면 리팩터 시 조용히 해제됨 (Next 문서 경고). MCP 는 엔드포인트가 `POST /mcp` 하나라 matcher 의미 없음
- `NEXT_PUBLIC_` 식 접두사 자동 inline: 고객 CLI 에 넣을 값은 URL · bin 이름뿐, 명시 설정이 누출 위험 낮음
- 세그먼트 설정을 named export 로 (`export const maxDuration`): 정적 분석 강제 + `defineCommand` 와 이중 원천. 메타는 `defineCommand` 하나로
- 동적 세그먼트 `[id]` · 병렬 `@slot` · 가로채기 `(.)` · `default` · metadata 파일 (`sitemap` · `opengraph-image`): UI 라우팅 전용, spec §3 "동적 인자 없음"
- colocation 기본 허용 (`page` 만 공개): mext 는 모든 `.ts` 가 명령어 → 헬퍼는 `_` 로만. `%5F` 이스케이프 불필요
- CJS + 루트 shim + `exports` 없음 (Next 의 레거시 호환): 신규 패키지는 ESM + `exports`
- 의존성 ncc 동봉 (`dist/compiled`): 206MB 패키지, 보안 패치 지연. `@modelcontextprotocol/server` · `zod` 는 peer · 일반 의존으로
- `next build` 의 TypeScript 검사 내장: `tsc` 는 사용자 CI 몫, mext build 는 Zod · 규약 검증만
- `mext start` 에 감시 · 소스 스캔 넣기: Next start 처럼 build 산출물만
