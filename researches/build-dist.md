# 빌드 · 배포 산출물 분석 (mext build 설계용)

조사일 2026-11-03. 저장소 shallow clone 후 읽기만, npm 은 `npm view` · `npm pack` 확인. Rune · Incur · Gunshi 의 라우팅 · 파서는 others.md · incur.md · gunshi.md 참고, 여기선 빌드 · 패키징 · 실행만.
경로 접두: `X/` = basementstudio/xmcp `2d9ccc1` (2026-10-28), `R/` = morinokami/rune `839ede3`, `O/` = oclif/oclif `b0f76f6`, `C/` = oclif/core `8b617d7`, `MF/` = QuantGeekDev/mcp-framework `ead9c4b`, `F/` = punkpeye/fastmcp `60ba7fd`, `H/` = vercel/mcp-handler `d7771d4`.

## 프로젝트별

### xmcp 1.9.0 (2026-10-22) — https://xmcp.dev
파일 기반 MCP (`src/tools/` · `src/prompts/` · `src/resources/` · `src/middleware.ts`). 고객용 CLI 없음. 범용 MCP 클라이언트 CLI `@xmcp-dev/cli` 0.2.0 (`inspect` · `list` · `call` · `generate` 타입 클라이언트 · `install`) 별도.
- 패키지 분리: 런타임 `xmcp` (dependencies `{}`, 전부 사전 번들, SDK v2 · zod · react = peer) + 개발 전용 `@xmcp-dev/compiler` (rspack 1.6 · swc · ts-checker, devDependency). `xmcp dev|build` 는 프로젝트의 compiler 를 `createRequire(cwd).resolve` 로 찾아 위임, 없으면 설치 안내 (`X/packages/xmcp/src/cli.ts`). 문서: "Production installs can omit development dependencies because xmcp build output is self-contained" (`X/apps/website/content/docs/getting-started/installation.mdx:76-78`)
- 자체 빌드: `tsx bundler/index.ts` → rspack. 런타임 엔트리 (`http` · `stdio` · `vercel` · `adapter-*` · `cloudflare-worker`) 를 `xmcp/dist/runtime/*.js` 로 사전 빌드 (`X/packages/xmcp/bundler/build-runtime.ts`). 라이브러리 dts 는 tsc
- 사용자 빌드 흐름 (`X/packages/compiler/src/compiler/index.ts`): chokidar 로 `tools/**/*.{ts,tsx}` 수집 → `.xmcp/import-map.js` 생성 (내용 같으면 쓰지 않음) → 사전 빌드 런타임을 `.xmcp/` 로 복사 → rspack 이 `.xmcp/http.js` 등을 엔트리로 사용자 코드까지 번들 → `dist/http.js` · `dist/stdio.js` (`get-entries.ts`)
- import map: Node = 파일별 정적 문자열 `() => import("../src/tools/x.ts")` (lazy), Cloudflare = 정적 `import * as` (코드 분할 없음, 단일 worker) (`generate-import-code.ts:52,134`). 경로가 리터럴이라 번들러 · 파일 추적이 따라감
- externals: Node 내장만 외부, 상대 · 절대 경로 · node_modules 전부 번들 (`get-externals.ts:51,140`). 어댑터 모드는 호스트 패키지 (next · fastify · nestjs) 만 외부. 프로젝트 zod 경로로 alias 고정
- 출력 형식: 프로젝트 `package.json` `type` 따라 ESM · CJS, ESM 이면 `dist/package.json` 마커 (`get-bundler-config/index.ts:41-63`, installation.mdx:101-105). target node / webworker. dev devtool `eval-cheap-module-source-map`
- 배포: `node dist/http.js` · `node dist/stdio.js` (Render · Railway 문서). `--vercel` = `dist/vercel.js` (handler export) → `.vercel/output/functions/api/index.func/` 로 복사 (`X/packages/compiler/src/platforms/build-vercel-output.ts`). `--cf` = `.xmcp/cloudflare/worker.js`
- 어댑터: Next.js = `.xmcp/adapter/index.js` + tsconfig `paths {"@xmcp/*": ["./.xmcp/*"]}`, `app/mcp/route.ts` 에서 `export { xmcpHandler as GET, xmcpHandler as POST }`, 스크립트 `xmcp dev & next dev` · `xmcp build && next build` (`docs/adapters/nextjs.mdx`). Express · Fastify · NestJS · fetch (Hono · Nuxt · SvelteKit · Astro 등) 동일 패턴
- 설정: `xmcp.config.json` 우선, `xmcp.config.ts` 는 rspack + swc 로 memfs 에 CJS 번들 후 eval (`parse-xmcp-config.ts:82,111`). `bundler: (config) => config` 로 rspack 설정 확장 (`docs/configuration/bundler.mdx`)
- auth · middleware: `src/middleware.ts` default = HTTP middleware (배열 체인), named `mcp` = MCP middleware. apiKey · JWT · OAuth 내장 (`docs/core-concepts/middlewares.mdx`)
- dev: rspack watch 재컴파일 + 파일 추가 · 삭제는 chokidar 3 이 import map 재생성. 빌드 hash 가 바뀌면 `node dist/http.js` 자식 프로세스 SIGKILL 후 재시작 (`start-http-server.ts:8,24`, `index.ts:362-367`). stdio 는 재시작 없음 (클라이언트가 `dist/stdio.js` 재실행)

### mcp-framework 0.2.22 (2026-04-16) — https://github.com/QuantGeekDev/mcp-framework
- 자체 빌드 `tsc` 만. bin `mcp` · `mcp-build`. SDK v1.29 peer
- 사용자 빌드 `tsc && mcp-build`: tsc 후 `dist/index.js` 에 shebang 추가, `dist/tools/*.js` import 로 검증 (`MF/src/cli/framework/build.ts`)
- 탐색 = 런타임 fs 스캔 (manifest 없음). `cwd/dist/tools` → `argv[1]` 에서 5단계 위로 → 모듈 경로 순 (`MF/src/loaders/BaseLoader.ts:33`). npx 실행 위치 추측이 복잡해지는 원인
- dev = `tsc --watch` 뿐 (서버 재시작 없음). 배포 = `node dist/index.js` · Lambda 어댑터 (`src/serverless/lambda-adapter.ts`)

### FastMCP 4.24.1 (2026-11-03) — https://github.com/punkpeye/fastmcp
- 등록 방식 (`server.addTool`), 파일 탐색 · 빌드 단계 없음. 자체 빌드 tsup 8 (esm + cjs + dts, `F/package.json` `tsup`). SDK v1.24
- `fastmcp dev <file>` = `npx @wong2/mcp-cli npx tsx [--watch] <file>`, `--tool` 지정 시 1회 호출이라 watch 무시 (`F/src/bin/devCommand.ts:48,98`)
- edge: `EdgeFastMCP.fetch(Request)` = Hono 기반 fetch handler (`F/src/edge/index.ts:139,188`)

### mcp-handler 2.3.0 (2026-10-07) — https://github.com/vercel/mcp-handler
- `createMcpHandler(server => ...)` → `(Request) => Promise<Response>`. SDK v2 (`@modelcontextprotocol/server` ^2) peer, 2026-07-28 + 2025 stateless 폴백 (README). 빌드 · 탐색 없음, 호스트 (Next 등) 가 번들
- 자체 빌드 tsup 8 (`src/index.ts` · `src/cli/index.ts`, esm + cjs, splitting, `H/tsup.config.ts`). CLI 는 route 템플릿 스캐폴드만

### Mastra — `mastra` 1.37.0 · `@mastra/deployer` 1.81.0 · `@mastra/mcp` 2.7.0
- `mastra build` = rollup 4 + rollup-plugin-esbuild + babel 분석 → `.mastra/output/index.mjs` (Hono 서버) + `package.json` 작성 후 output 안에서 `installDependencies` (외부 의존성 설치) (deployer dist 문자열 확인). `mastra start` = `node .mastra/output/index.mjs`, `--custom-args`
- dev = `rollup.watch` + 서버 프로세스 kill · 재시작

### oclif — `oclif` 6.0.15 · `@oclif/core` 5.1.11
- 자체 빌드 `shx rm -rf lib && tsc` (core · oclif 모두). dist 이름 `lib/`
- `oclif manifest` → `oclif.manifest.json` {version, commands: {id: {flags, args, description, relativePath, isESM, …}}}. 템플릿 `prepack: oclif manifest && oclif readme`, `postpack: shx rm -f oclif.manifest.json` (`O/templates/cli/shared/package.json.ejs:66-68`) → 저장소에는 없고 tarball 에만
- 로드: manifest 있으면 명령어 모듈은 실행 시에만 import (`relativePath` · `isESM` 있을 때, `C/src/config/plugin.ts:38,149`). 없으면 glob 스캔 후 전부 import. `manifest.version` ≠ `package.json` version = 경고 후 manifest 무시 (`plugin.ts:246-248`)
- 개발: `bin/dev.js` 가 tsx · ts-node 등록, tsconfig `rootDir → outDir` 매핑으로 `src/commands` 를 직접 로드. production (`NODE_ENV`) 은 컴파일된 `lib/` 만 (`C/src/config/ts-path.ts:21-118,298-322`)
- 탐색 전략 `commands.strategy`: `pattern` (디렉터리 glob) · `explicit` (명령어 객체 export 파일, 번들러 친화) · `single` (`C/src/interfaces/pjson.ts:6-20`)
- `oclif pack tarballs|macos|win|deb`: CLI + node 바이너리 동봉 tarball (gz · xz), `--targets linux-arm,win32-x64`, `oclif upload` · `promote` = S3 채널 (`O/src/commands/pack/tarballs.ts`, `O/src/tarballs/build.ts:242-255`)

### Rune 0.3.3 — `@rune-cli/rune`
- 자체 빌드 `vp pack` (vite-plus 1.4 pack = tsdown), dts `tsgo: true`, 엔트리 index · runtime · test · cli → `dist/*.mjs` (`R/packages/rune/vite.config.ts`). 런타임 의존성 oxc-parser · rolldown 1.0.0-rc.18 · std-env
- `rune build` (`R/packages/rune/src/cli/build-command.ts`): oxc 정적 추출 manifest → `dist/manifest.json` (sourceFilePath 를 `.mjs` 로 치환) · `dist/commands/**/*.mjs` (rolldown 다중 엔트리, `chunks/[name]-[hash].mjs`) · `dist/config.mjs` · `dist/cli.mjs` (shebang, 가상 엔트리가 manifest 읽어 `runManifestCommand`) · 비코드 asset 복사 (`rolldown-build.ts`)
- externals: bare import 는 외부, 단 `@rune-cli/rune` · `std-env` 는 cli.mjs 에 번들 (`rolldown-shared.ts:130`) → 빌드된 CLI 는 rune 패키지 불필요. 외부 패키지가 `dependencies` 에 없으면 경고 (`runtime-dependency-warnings.ts`). target `node22`, 프로젝트 tsconfig 사용
- dev `rune run`: 매칭된 명령어 1개만 rolldown 으로 `.rune/run/` 에 번들 후 실행, 매 실행 디렉터리 초기화 (`bundle-for-run.ts:16-56`). watch 없음

### Incur 0.7.x (패키징만)
- dist = src 1:1 미러 (`.js` · `.d.ts` · map) + `src/` 동봉. exports `{"src": "./src/index.ts", "types", "default": "./dist/index.js"}`, bin `incur` (dist) · `incur.src` (src) (`npm pack incur`)

## 빌드 도구 현황 (2026-11)
- tsup 9.0.0 (2026-10-14): README 첫 줄 "not actively maintained anymore. Please consider using tsdown" (egoist/tsup `198479b`)
- tsdown 0.23.4 (2026-10-29): rolldown ~1.2.15 · rolldown-plugin-dts · unconfig-core, Node `^22.18 || ^24.11 || >=26`. 사용처: `@modelcontextprotocol/server` (`tsdown ^0.18`) · gunshi · Rune (vite-plus 경유)
- rolldown-plugin-dts: TS 7 설치 시 tsgo 백엔드 자동 선택, TS 7.0 백엔드 = tsgo CLI 실행 · deprecated ("upgrade to TypeScript 7.1"), `isolatedDeclarations` 면 oxc (https://github.com/sxzz/rolldown-plugin-dts)
- rolldown 1.2.16 (2026-10-29), esbuild 0.28.2, unbuild 3.6.1 (2025-08 이후 릴리스 없음)
- 순수 tsc: TS 7.0.2 `rewriteRelativeImportExtensions` 로 `./a.ts` → `./a.js` 재작성 + `.d.ts` · map 출력 확인 (scratchpad 실측). oclif · mcp-framework · xmcp `@xmcp-dev/cli` 가 tsc

## 사용자 TS 로딩
- Node 타입 제거: v22.18 · v23.6 기본 활성, v24.12 · v25.2 stable. node_modules 아래 `.ts` 거부 ("To discourage package authors from publishing packages written in TypeScript", `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). tsconfig 미사용 (`paths` 불가, `#` subpath imports 권장), 확장자 필수, enum · namespace 값 · parameter property · decorator 불가, `.tsx` 불가, `--experimental-transform-types` v26 에서 제거 (https://nodejs.org/api/typescript.html)
- npm workspace 는 symlink realpath 로 해석 → `packages/mext/src` 는 node_modules 밖으로 취급되어 현재 동작. 레지스트리 설치 시만 실패
- jiti 2.7.0: Babel 변환, `tryNative`, fs 캐시 `node_modules/.cache/jiti`, `moduleCache:false` 로 재import. 사용처 Nuxt · ESLint · Tailwind · Nitro (https://github.com/unjs/jiti)
- tsx 4.23.15: esbuild 기반, `tsx/esm/api` `tsImport` (oclif · tsdown 선택 로더)
- bundle-require 5.1.0 (2024-12 이후 정지, tsup 용). unconfig 7.5.0 · c12 4.0.0-rc.4 (jiti 기반). unrun 0.3.1 (rolldown 기반)
- tsdown 설정 로더 `--config-loader auto|native|tsx|unrun`, auto = 네이티브 지원 시 native, 아니면 unrun (https://tsdown.dev/options/config-file)
- xmcp = rspack 으로 config 번들 후 eval, Rune = rolldown 으로 `config.mjs` 번들

## 개발 모드 감시
- `node --watch` stable v22.0: 엔트리 + import 된 모듈만 감시 → 새 파일 (아직 import 안 된 명령어) 감지 불가. `--watch-path` = macOS · Windows 만 (`ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`), `--watch-kill-signal` v22.18 (https://nodejs.org/api/cli.html)
- `fs.watch({recursive:true})`: Linux 지원 v19.1 (inotify), macOS FSEvents. 플랫폼 불일치 caveat (https://nodejs.org/api/fs.html)
- chokidar: v4 glob 제거 · 의존성 1개, v5 ESM-only Node 20, v6.0.0 (2026-10) 재작성 · macOS · Windows 기본 `fs.watch(recursive)` · Node 22.22+ (https://github.com/paulmillr/chokidar). xmcp 는 아직 chokidar 3
- 재로드 방식: 전부 프로세스 재시작 (xmcp · Mastra · FastMCP `tsx --watch`). 모듈 캐시 무효화 (`?v=n` import) 는 엔트리만 새로 읽고 하위 import 는 캐시 그대로, ESM 은 unload 불가라 누수 — 채택 사례 없음 (jiti `moduleCache:false` 만 예외)

## 채택할 것

1. mext 패키지 자체 빌드 = TS 7 `tsc -p tsconfig.build.json` (`rewriteRelativeImportExtensions` · `declaration` · `declarationMap` · `outDir: dist`). src 1:1 미러, 의존성 외부, 번들러 없음. 소스의 `.ts` 확장자 import · `erasableSyntaxOnly` 그대로 — tsc 실측 · oclif · Incur. tsdown 은 dts 가 TS 7.1 필요해 보류
2. exports `{".": {"src": "./src/index.ts", "types": "./dist/index.d.ts", "default": "./dist/index.js"}}`, bin `./dist/cli/bin.js`. workspace · 테스트는 `--conditions=src` 로 원본 실행, `files: ["dist"]`, `prepack: tsc` — Incur
3. 런타임 진입점 분리: `@obov/mext` (defineCommand · 타입), `@obov/mext/server` (SDK v2), 고객 CLI 용 `client` 엔트리는 zod · SDK import 금지 (현재 `cli/args.ts` 가 zod import) 를 테스트로 강제
4. `mext build` = rolldown (Rune 과 같은 도구). `rolldown` 은 `@obov/mext` 의 optional peer + 동적 import, 없으면 `npm i -D rolldown` 안내 — xmcp 의 런타임 / 개발 전용 분리 축소판. 운영 설치 (`--omit=dev`) 에 번들러 미포함
5. 빌드 순서: walkCommands → 각 명령어 import (실제 실행, Zod → JSON Schema) → manifest. 정적 AST 추출 안 함 (others.md 피할 것). 명령어 모듈 최상위 부수효과 금지를 §4 에 명시
6. 산출물 (adopter `dist/`, `mext.config.ts` 의 `build.outDir` 로 변경)

   ```text
   dist/
   ├── manifest.json          schemaVersion · mextVersion · commands (ID · 메타 · inputSchema · module)
   ├── server.mjs             운영 엔트리. HTTP 기본, --stdio. import map 포함
   ├── config.mjs             mext.config.ts 번들
   ├── commands/users/get.mjs 명령어별 엔트리 (rolldown 다중 엔트리)
   ├── chunks/*-[hash].mjs
   └── cli/                   고객 CLI (번들 형태). bin.mjs (shebang) · manifest.json (file 경로 제외 공개 subset) · package.json
   ```
   — Rune `dist/` · xmcp `dist/http.js`
7. externals: bare import 는 외부 (adopter `dependencies` 에서 해석), `dependencies` 에 없으면 빌드 경고. `@obov/mext` 런타임은 외부 유지 (서버) / 고객 CLI 는 mext client 까지 전부 번들해 의존성 0 — Rune (`BUNDLED_PACKAGE_NAMES`) · xmcp self-contained 는 고객 CLI 에만
8. lazy 로드: `server.mjs` 의 import map = ID 별 리터럴 `() => import("./commands/users/get.mjs")` (번들러 · Vercel nft 추적 가능). help · tools/list · UNKNOWN_COMMAND 는 manifest 만, 실행 시 해당 모듈만 import — xmcp · oclif
9. manifest 검증: `mextVersion` ≠ 설치된 `@obov/mext` = 시작 오류 (oclif 은 경고 후 스캔 폴백이지만 배포본엔 소스 없음). `schemaVersion` 불일치도 오류
10. 개발 모드 `mext run <id>`: walk (import 없음) → 매칭 파일만 import. 목록 help · `help --json` 때만 전체 import. suggested 는 ID 만 필요 — Rune `rune run`, oclif lazy
11. 개발 모드 로딩 = Node 네이티브 타입 제거 유지 (의존성 0, `node --test` 와 동일). `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` · 확장자 누락 `ERR_MODULE_NOT_FOUND` 를 LOAD_FAILED 힌트로 변환 (enum 금지 · `.ts` 확장자 · `#` subpath imports). rolldown 빌드는 상위 집합이라 dev 통과 = build 통과
12. 감시 (D3) = `mext mcp --watch`: 감독 프로세스가 `fs.watch(commandsDir, {recursive:true})` + `mext.config.ts` + `_index.md`, 100ms debounce, 자식 서버 SIGTERM → 재시작. chokidar 불필요 (Node ≥22.18 범위에서 Linux 포함 지원). stateless 라 재시작 안전, dispatcher 도구 1~2개라 tools/list 불변 → `listChanged:false` 유지 — xmcp 재시작 방식, 캐시 무효화 아님
13. stdio 감시: 감독 프로세스가 stdin · stdout 을 소유하고 자식만 재시작 (진행 중 요청 = 오류 응답). 1차 범위 밖이면 xmcp 처럼 stdio 는 감시 없음으로 명시
14. 운영 실행 = `node dist/server.mjs` (+ `--stdio`, `PORT` · `HOST` 환경변수). `mext start` 는 같은 파일을 실행하는 별칭 — xmcp `node dist/http.js`, Mastra `mastra start`. `module.enableCompileCache()` 를 bin · server 엔트리 첫 줄에
15. 고객 CLI 배포: `dist/cli/package.json` (name · bin = config, dependencies 없음) 생성 → `npm publish dist/cli`. 단일 실행 파일 (`oclif pack` 식 node 동봉 tarball · SEA) 은 후속
16. fetch handler export (`dist/server.mjs` 의 `export default { fetch }`) 를 함께 두어 Vercel · Hono · Cloudflare 어댑터 여지 확보 — mcp-handler · FastMCP edge · xmcp `--vercel`

## 피할 것

- 런타임 fs 스캔으로 dist 위치 추측 (mcp-framework `argv[1]` 5단계 탐색) → manifest 상대 경로 고정
- 배포본에서 manifest 버전 불일치 시 조용한 스캔 폴백 (oclif 개발용 동작)
- node_modules 까지 전부 번들 기본값 (xmcp): 네이티브 모듈 · 큰 SDK 깨짐. 고객 CLI 에만
- webpack 계열 (rspack) + 생성 폴더 · tsconfig `paths` 주입 (xmcp `.xmcp/` · `@xmcp/*`): 설정 표면 증가
- 매 실행 번들 (Rune `rune run`): 네이티브 타입 제거로 충분
- ESM 캐시 무효화 재import 로 hot reload: 하위 모듈 stale · 메모리 누수
- `node --watch` 단독: 새 명령어 파일 감지 불가, `--watch-path` Linux 미지원
- tsup (유지보수 중단) · unbuild (정체) · bundle-require (정체)
- prepack 에서만 manifest 생성 후 삭제 (oclif): 서버 배포는 npm pack 을 거치지 않음 → `mext build` 명시 단계로
- 정적 AST manifest 추출 (Rune): Zod 스키마 표현 불가 (others.md 재확인)
