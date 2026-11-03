# 기타 참고 프로젝트 분석 (mext 참고용)

조사일 2026-11-03. 저장소는 읽기만, 실행 없음. Ts.ED · @async/cli 는 문서 · npm 만 확인.

## 프로젝트별

### Rune — https://rune-cli.org/ · https://github.com/morinokami/rune
0.3.3 (2026-05-13), 마지막 커밋 2026-05-19, experimental. `src/commands` → CLI 트리. MCP 없음.
- 라우팅 (`docs/.../guides/routing.mdx:51-57`): `index.ts` = 디렉터리 경로 자체 명령어, `_` 접두 · `.test` · `.spec` 무시, 같은 레벨 `hello.ts` + `hello/` = 오류
- `_group.ts` = 그룹 메타 (description · aliases · examples), `index.ts` 와 공존 불가 (`reference/define-group.md:8,27`)
- 별칭 = kebab-case 추가 세그먼트, 루트 별칭 불가 (`define-command.md:223-228`). 동적 세그먼트 `[id]` 없음
- 빌드 manifest: oxc AST 정적 추출 → 인라인 리터럴만 허용 (`packages/rune/src/manifest/generate/extract-description.ts:187`). 런타임은 매칭 모듈만 로드
- 미지 명령어 Damerau-Levenshtein 추천 (`routing/resolve-command-route.ts:83`)
- `--help --json` = `schemaVersion:1` 구조 (`guides/help-customization.md:120-128`)
- 에이전트 감지 시 JSON 자동 전환, `RUNE_DISABLE_AUTO_JSON` 으로 해제 (`guides/json.md:70-82`)
- `--no-x` 는 boolean 기본값 true 일 때만, 이름 충돌 = 정의 시 오류 (`define-command.md:355-374`)

### Keryx — https://github.com/actionhero/keryx
0.48.2, 마지막 커밋 2026-10-20. Action 하나 → HTTP · WS · CLI · task · MCP.
- SDK v1.29, 최대 2025-11-25, stateful 세션 + Redis (`docs/guide/mcp.md:11-17,488-512`)
- MCP 노출 opt-in (`mcp.tool`), 익명 허용 `mcp.public`, 잘못된 토큰 = 401 (익명 강등 없음) (`mcp.md:41,442-470`)
- tool annotations 없음
- principal: `Connection` 에 MCP OAuth 토큰 → userId, 기존 middleware 를 transport 무관 재사용 (`packages/keryx/util/mcpServer.ts:191-214`). CLI = `"cli:"+OS 사용자명` (`util/cli.ts:286-287`)
- CLI 플래그 = Zod 최상위 shape, 값 전부 문자열 (`util/cli.ts:240-258`). 변환 불가 Zod 타입을 조용히 `z.string()` 으로 (`mcp.md:342-344`)
- `secret()` 필드 로그 마스킹, 액션별 timeout + AbortSignal (`actions.md:65-75,279-308`)
- 오류는 항상 JSON (`mcp.md:216-248`). ID 변환 `user:create` → `user-create`

### Cloudflare MCP — https://github.com/cloudflare/mcp
마지막 커밋 2026-11-01. API 2500개를 Code Mode 도구 4개 (`search` · `execute` · `docs` · `whoami`) 로 노출.
- `@modelcontextprotocol/server` 2.3.1 `createMcpHandler`, 2026-07-28 stateless, 요청마다 새 서버
- 레거시 요청 `isLegacyRequest` → stateless JSON 응답 (`src/mcp-handler.ts:78-117`)
- Host · Origin 검증 = SDK 헬퍼 (`mcp-handler.ts:6-13,119-124`)
- TS SDK 클라이언트 60초 타임아웃, progress 알림만 타이머 리셋 (`mcp-handler.ts:94-102`)
- annotations: `execute` = `destructiveHint:true` (`src/tools/execute.ts:456-461`), `search` 도 `readOnlyHint:false` (`src/tools/search.ts:87-92`)
- `listChanged:false` 명시 (`src/server.ts:85-88`). 도구 설명은 principal 과 무관하게 고정 (캐시 · 공유 때문, `src/forge-tools/policy.ts:9-12`)
- 결과 ~6k tokens 로 자르되 JSON 유효성 유지, `truncate:false` 로 해제
- scope 부족 = 403 `insufficient_scope` + 보유 scope 나열, Codex · ChatGPT 에는 tool result `_meta` 로도 (`src/scope-challenge.ts:7-40`)
- `whoami` 안정 ID 반환. `skills/` 를 MCP Skills 확장 (`io.modelcontextprotocol/skills`) 으로 서빙

### cmcp — https://github.com/assimelha/cmcp
0.1.0, 마지막 커밋 2026-02-26. Rust · rmcp 0.16 · stdio. 여러 MCP 서버를 `search` + `execute` (QuickJS) 로 묶음.
- catalog `{server,name,description,input_schema}` 에 annotations 없음 → 하위 안전성 정보 소실 (`src/catalog.rs`)
- JSON Schema → TS 선언 자동 생성해 설명에 사용. 결과 40k 문자 제한 + `max_length`

### Apify mcpc — https://github.com/apify/mcpc
0.7.0 (2026-10-27). MCP 범용 CLI 클라이언트.
- 2026-07-28 우선, 2025-11-25 이하 폴백. `server/discover` · tasks · skills 지원 (README:363-372,941-977)
- `grep` · `tools-get` · `tools-call`, `--json` 결과 = MCP 사양 형태. `--schema` 스냅샷 호환성 검사 (README:728-747). `help --skill` (README:772-780)

### mcp-compression-proxy — https://github.com/kdpa-llc/mcp-compression-proxy
1.3.3 (2026-10-04). 로컬 게이트웨이, SDK v1.30.
- lazy 모드 메타 도구 `search_tools` · `get_tool` (annotations 포함) · `call_tool`, 자주 쓰는 도구는 `pinnedTools` 로 직접 노출 (README:140-154)
- 로컬 모델 추천 자동 실행에서 고확신 오답 실측 (README:275,459)

### ProDisco — https://github.com/harche/ProDisco
0.1.14, 마지막 커밋 2026-02-27. `.d.ts` 색인 `searchTools` + sandbox 실행. SDK v1.24.

### Ts.ED CLI MCP — https://cli.tsed.dev/guide/cli/mcp.html
`@tsed/platform-mcp` 8.44.13 (2026-10-29), SDK v2. `defineTool` · `@Tool`, `mcpServerConnect("stdio"|"streamable-http")`. CLI 명령어와 MCP 도구를 따로 정의, auth 없음. v8.39 에서 루트 `tools` 키 조용히 무시.

### @async/cli — https://async.github.io/cli/
0.4.0 (2026-07-14). `.cli/<words>/` = 명령어, raw argv ESM 스크립트, 스키마 없음. `_x` · `.x` · `lib` · `help` 제외, 첫 줄 `// cli:` = 설명, `--list --json` = 실행 없는 목록, 로컬 overlay digest trust 승인.

## 채택할 것

1. `_` private, `.test` · `.spec` 무시, 같은 이름 파일 · 폴더 공존 금지 — Rune → spec §3
2. `index.ts` = 네임스페이스 자체 명령어, 그룹 메타와 역할 분리 — Rune → §3
3. 별칭 = kebab-case 세그먼트, 루트 금지, 응답 · help 는 정식 ID — Rune → §3 · §6
4. manifest 엔 메타만, 실행 시 매칭 모듈만 로드 — Rune → §3
5. `suggested` = Damerau-Levenshtein — Rune → §4
6. `--help --json` (`schemaVersion`) 을 MCP help 응답과 같은 구조로 — Rune → §5 · §6
7. 에이전트 감지 시 JSON 자동 전환 + 해제 환경변수 — Rune → §5
8. `--no-x` 는 기본값 true 일 때만, 충돌 = 빌드 오류 — Rune → §4
9. 단일 dispatcher 는 최악값 annotations (`destructiveHint:true`) 강제 — Cloudflare → §6 노출 방식
10. 빈도 높은 명령어만 개별 도구로 고정하는 혼합 모드 — compression-proxy → §6
11. `help users.get` 에 readOnly · destructive · requiresConfirmation · scopes — compression-proxy → §6
12. 도구 설명 · 스키마는 principal 과 무관하게 고정, `listChanged:false` — Cloudflare → §6
13. SDK `createMcpHandler` · `isLegacyRequest` · Host · Origin 검증 헬퍼 재사용, Host 검증 추가 — Cloudflare → §6
14. 긴 명령어는 주기적 progress 로 클라이언트 60초 타임아웃 회피 — Cloudflare → §6 · examples/04
15. PERMISSION_DENIED = 403 `insufficient_scope` (보유 scope) + tool result `_meta` — Cloudflare → §4 · §6
16. 결과 크기 상한 (JSON 유효성 유지, 호출별 해제) — Cloudflare · cmcp → §6
17. 명령어별 MCP 노출 on/off, 익명 허용 플래그, 잘못된 토큰 = 401 — Keryx → §4 · §6
18. secret 입력 로그 마스킹, 명령어별 timeout 을 `ctx.signal` 에 합성 — Keryx → §4
19. `whoami` 기본 명령어 — Cloudflare → §4 · examples/03
20. e2e 클라이언트로 mcpc — mcpc → §8
21. `skills/` 를 MCP Skills 확장으로 선택 서빙, CLI `help --skill` — Cloudflare · mcpc → §7
22. 실행 없는 `--list --json` — @async/cli → §5

## 피할 것

- Code Mode (Cloudflare · cmcp · ProDisco): 임의 코드 실행 + sandbox 필요 → spec §9 비목표와 충돌
- 메타 도구가 하위 annotations 를 버리는 구조 (cmcp)
- 읽기 · 쓰기를 한 도구에 섞어 모든 호출이 destructive 표시 → 확인 피로
- stateful 세션 · Redis 레지스트리, SDK v1 (Keryx)
- CLI principal = OS 사용자명만 (Keryx): CLI · MCP 권한 의미 불일치
- 변환 불가 Zod 타입의 조용한 string 대체 (Keryx) → 빌드 오류로
- 손실 있는 ID 변환 (Keryx)
- 리터럴만 허용하는 정적 분석 manifest (Rune)
- CLI · MCP 이중 정의, 잘못된 설정 조용히 무시 (Ts.ED)
- 모델 추천 기반 자동 실행 (compression-proxy)
